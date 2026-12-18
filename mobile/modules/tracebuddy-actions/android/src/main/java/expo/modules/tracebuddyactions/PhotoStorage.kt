package expo.modules.tracebuddyactions

import android.annotation.SuppressLint
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal class Picture(val bytes: ByteArray, val ext: String)

// The storage side of TraceBuddyActionsModule's Photos save, on its executor only (never the main thread): reading
// the picture privately, asking MediaStore and the media scanner, and the journal that proves an unfinished DCIM file
// is this app's own. The approval and its final gate stay in the module, under its lock.
internal object PhotoStorage {
  const val NAME_PREFIX = "TraceBuddy-"
  private const val JOURNAL_FOLDER = "TraceBuddyActions-journal"
  private const val MAX_BYTES = 48L * 1024 * 1024
  private const val MAX_DATA_CHARS = 66 * 1024 * 1024
  private const val SCAN_WAIT_SECONDS = 10L

  // Module executor only. The picture, in memory: a data: URI from view-shot, or a file in internal storage only.
  fun readSource(context: Context, source: String): Picture? {
    if (source.startsWith("data:image/")) {
      val comma = source.indexOf(',')
      if (comma < 0 || source.length > MAX_DATA_CHARS) return null
      val ext = when (source.substring(5, comma)) {
        "image/png;base64" -> "png"
        "image/jpeg;base64" -> "jpg"
        "image/webp;base64" -> "webp"
        else -> return null
      }
      val bytes = runCatching { Base64.decode(source.substring(comma + 1), Base64.DEFAULT) }.getOrNull() ?: return null
      return if (bytes.size.toLong() in 1L..MAX_BYTES) Picture(bytes, ext) else null
    }
    val uri = Uri.parse(source)
    if (uri.scheme != ContentResolver.SCHEME_FILE) return null
    val file = File(uri.path ?: return null).canonicalFile
    // Never app-specific external storage: on Android 9 and earlier other apps with storage permission can read it.
    val roots = listOfNotNull(context.filesDir, context.cacheDir).map { it.canonicalFile }
    if (roots.none { root -> file.path.startsWith(root.path + File.separator) }) return null
    val size = file.length()
    if (!file.isFile || size !in 1L..MAX_BYTES) return null
    // A file can disappear or change size between the check and the read. Never publish a partial picture.
    val bytes = ByteArray(size.toInt())
    DataInputStream(file.inputStream()).use { input ->
      input.readFully(bytes)
      if (input.read() != -1) return null
    }
    return Picture(bytes, extensionOf(file))
  }

  // Module executor only. Saved only once the media scanner says it indexed the file. No callback in time, a null
  // URI or a throw leave it uncertain: the complete file stays in DCIM, where the system scan finds it later.
  fun scanned(context: Context, file: File, mime: String?): Boolean {
    val done = CountDownLatch(1)
    var indexed: Uri? = null
    val started = runCatching {
      MediaScannerConnection.scanFile(context, arrayOf(file.path), mime?.let { arrayOf(it) }) { _, uri ->
        indexed = uri
        done.countDown()
      }
    }.isSuccess
    if (!started) return false
    val answered = runCatching { done.await(SCAN_WAIT_SECONDS, TimeUnit.SECONDS) }.getOrDefault(false)
    return answered && indexed != null
  }

  // Module executor only. Whether this app's MediaStore row is still pending; null if MediaStore can't say.
  @SuppressLint("InlinedApi")
  fun pendingState(resolver: ContentResolver, row: Uri): Boolean? = runCatching {
    val projection = arrayOf(MediaStore.MediaColumns.IS_PENDING)
    val cursor = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      resolver.query(row, projection, Bundle().apply { putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE) }, null)
    } else {
      @Suppress("DEPRECATION")
      val pending = MediaStore.setIncludePending(row)
      resolver.query(pending, projection, null, null, null)
    }
    cursor?.use { if (it.moveToFirst()) it.getInt(0) == 1 else null }
  }.getOrNull()

  private fun extensionOf(file: File): String {
    val ext = file.extension.lowercase()
    return if (ext in setOf("png", "jpg", "jpeg", "heic", "webp")) ext else "png"
  }

  // The journal folder, in internal storage that is never backed up.
  private fun journalFolder(context: Context) = File(context.noBackupFilesDir, JOURNAL_FOLDER)

  fun writeJournal(context: Context, name: String, length: Int): File? = runCatching {
    val folder = journalFolder(context)
    if (!folder.isDirectory && !folder.mkdirs()) throw IOException("No journal folder")
    File(folder, name).also { it.writeText(length.toString()) }
  }.getOrNull()

  // Journals whose rescan was already tried in this process. Each save first runs removeLeftovers; a scanner that never
  // answers would otherwise hold every later save for the full wait. Unfinished files are still retried every time.
  private val rescanned = HashSet<String>()

  // Module executor only. A journal names a DCIM file this module created and the length it was writing; the
  // decisions are recoverLegacyJournal's (LegacyPublication.kt). The journal stays until the scanner acknowledges the
  // complete file, so the next start rescans it; nothing is copied and no complete file is removed.
  @Suppress("DEPRECATION")
  private fun finishJournal(context: Context, journal: File) {
    if (Environment.getExternalStorageState() != Environment.MEDIA_MOUNTED) return
    val expected = runCatching { journal.readText().trim().toLong() }.getOrNull()
    val target = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM), journal.name)
    val file = object : RecoveredFile {
      override fun isFile() = target.isFile
      override fun length() = target.length()
      override fun delete() = target.delete()
    }
    val scan = { synchronized(rescanned) { rescanned.add(journal.name) } && scanned(context, target, null) }
    recoverLegacyJournal(expected, file, scan) { journal.delete() }
  }

  // Module executor only: removes what this app itself left unpublished (after a crash, or a failed delete): its own
  // pending MediaStore entries and its own journaled, unfinished DCIM files. Nothing it can't prove it owns.
  @SuppressLint("InlinedApi")
  fun removeLeftovers(context: Context) {
    runCatching {
      val resolver = context.contentResolver
      val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
      val selection = "${MediaStore.MediaColumns.DISPLAY_NAME} LIKE ? AND ${MediaStore.MediaColumns.OWNER_PACKAGE_NAME} = ?"
      val args = arrayOf("$NAME_PREFIX%", context.packageName)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val query = Bundle().apply {
          putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_ONLY)
          putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
          putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, args)
        }
        resolver.query(collection, arrayOf(MediaStore.MediaColumns._ID), query, null)?.use { cursor ->
          while (cursor.moveToNext()) resolver.delete(ContentUris.withAppendedId(collection, cursor.getLong(0)), null, null)
        }
      } else if (Build.VERSION.SDK_INT == Build.VERSION_CODES.Q) {
        @Suppress("DEPRECATION")
        val pending = MediaStore.setIncludePending(collection)
        resolver.query(pending, arrayOf(MediaStore.MediaColumns._ID), "${MediaStore.MediaColumns.IS_PENDING} = 1 AND $selection", args, null)?.use { cursor ->
          @Suppress("DEPRECATION")
          while (cursor.moveToNext()) resolver.delete(MediaStore.setIncludePending(ContentUris.withAppendedId(collection, cursor.getLong(0))), null, null)
        }
      }
    }
    runCatching {
      journalFolder(context).listFiles { file -> file.name.startsWith(NAME_PREFIX) }?.forEach { finishJournal(context, it) }
    }
  }
}
