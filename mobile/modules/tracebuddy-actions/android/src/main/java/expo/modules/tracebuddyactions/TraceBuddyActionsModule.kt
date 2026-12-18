package expo.modules.tracebuddyactions

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

// Grown-up approved actions that leave TraceBuddy, on Android. Today: one picture saved to Photos (DCIM, where
// expo-media-library put it before). The same rules as the iOS module (ios/TraceBuddyActionsModule.swift):
//
// - Approvals live only in memory, behind one lock held only for in-memory checks. No file or MediaStore work
//   happens under it, and the main thread never waits on the worker or the other way round.
// - Each approval is bound to one item, revision, destination, action, generation and flow.
// - revoke is synchronous: recorded under the lock before it returns to JavaScript. It reports "revoked" (nothing
//   will be published) or "dispatched" (the gate had already published).
// - The picture is written on this module's own executor into a pending MediaStore entry that no other app or
//   gallery shows. The final gate consumes the approval under the lock, only while the activity is resumed, and the
//   entry is then made visible; a revoked or failed save deletes it. Below Android 10 the same happens with a hidden
//   file renamed into DCIM.
// - A pause revokes everything except an approval waiting on the permission prompt this module showed (Android
//   pauses the activity for it). If the prompt answers before the activity resumes, the grant waits for the resume.
//   A stop (leaving the app) revokes everything.
// - Only files inside the app's own storage can be published. Leftover pending entries are removed at start.
class TraceBuddyActionsModule : Module() {
  private enum class Stage { ISSUED, DECIDED, AWAITING_ACCESS, RETURNING, PUBLISHING }

  private class Approval(val id: String, val binding: Binding) {
    var stage = Stage.ISSUED
    var accessPromise: Promise? = null
  }

  private data class Binding(
    val itemId: String,
    val revision: String,
    val destination: String,
    val action: String,
    val generation: Long,
    val flowId: String,
  ) {
    companion object {
      fun from(raw: Map<String, Any?>): Binding? {
        val itemId = raw["itemId"] as? String ?: return null
        val revision = raw["revision"] as? String ?: return null
        val destination = raw["destination"] as? String ?: return null
        val action = raw["action"] as? String ?: return null
        val generation = (raw["generation"] as? Number)?.toDouble() ?: return null
        val flowId = raw["flowId"] as? String ?: return null
        if (itemId.isEmpty() || revision.isEmpty() || flowId.isEmpty()) return null
        if (!(destination == "photos" && action == "save-picture")) return null
        if (generation % 1.0 != 0.0) return null
        return Binding(itemId, revision, destination, action, generation.toLong(), flowId)
      }
    }
  }

  private val lock = Any()
  // Guarded by lock.
  private val approvals = HashMap<String, Approval>()
  private val dispatched = HashSet<String>()
  private var resumed = true

  private val io: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "TraceBuddyActions") }
  private var application: Application? = null

  private val lifecycle = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityPaused(activity: Activity) = paused(keepAwaitingAccess = true)
    override fun onActivityStopped(activity: Activity) = paused(keepAwaitingAccess = false)
    override fun onActivityResumed(activity: Activity) = becameResumed()
    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
  }

  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("TraceBuddyActions")

    OnCreate {
      val app = context as? Application
      app?.registerActivityLifecycleCallbacks(lifecycle)
      application = app
      context?.let { ctx -> io.execute { removeLeftovers(ctx) } }
    }

    OnDestroy {
      application?.unregisterActivityLifecycleCallbacks(lifecycle)
      application = null
      revokeAll(keepAwaitingAccess = false)
      io.shutdown()
    }

    Function("isAvailable") { true }

    // Issued after the right answer. Only one flow can hold an approval at a time.
    AsyncFunction("open") { raw: Map<String, Any?> ->
      val binding = Binding.from(raw) ?: return@AsyncFunction null
      revokeAll(keepAwaitingAccess = false)
      val approval = Approval(UUID.randomUUID().toString(), binding)
      synchronized(lock) {
        dispatched.clear()
        approvals[approval.id] = approval
      }
      approval.id
    }

    // The explicit decision. It succeeds once.
    AsyncFunction("decide") { id: String, raw: Map<String, Any?> ->
      synchronized(lock) {
        val approval = valid(id, raw, Stage.ISSUED) ?: return@synchronized false
        approval.stage = Stage.DECIDED
        true
      }
    }

    // Earlier access never stands in for the decision: this needs a decided approval first. From Android 10 adding
    // the app's own picture needs no permission; below it, only legacy write, asked here after the decision.
    AsyncFunction("requestAccess") { id: String, raw: Map<String, Any?>, promise: Promise ->
      val ctx = context
      val approval = synchronized(lock) { if (resumed) valid(id, raw, Stage.DECIDED) else null }
        ?: return@AsyncFunction promise.resolve("revoked")
      if (ctx == null) return@AsyncFunction promise.resolve(drop(approval, "denied"))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q || hasLegacyWrite(ctx)) return@AsyncFunction promise.resolve("granted")
      val permissions = appContext.permissions ?: return@AsyncFunction promise.resolve(drop(approval, "denied"))
      val waiting = synchronized(lock) {
        if (approvals[id] !== approval || approval.stage != Stage.DECIDED) return@synchronized false
        // Only this prompt may pause the activity without revoking the approval.
        approval.stage = Stage.AWAITING_ACCESS
        approval.accessPromise = promise
        true
      }
      if (!waiting) return@AsyncFunction promise.resolve("revoked")
      permissions.askForPermissions({ result ->
        accessAnswered(approval, result[Manifest.permission.WRITE_EXTERNAL_STORAGE]?.status == PermissionsStatus.GRANTED)
      }, Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }.runOnQueue(Queues.MAIN)

    // Checked before any private export is staged.
    AsyncFunction("check") { id: String, raw: Map<String, Any?> ->
      synchronized(lock) { resumed && valid(id, raw, Stage.DECIDED) != null }
    }

    // Copies and publishes on the module executor; nothing here touches files on the main thread.
    AsyncFunction("save") { id: String, raw: Map<String, Any?>, fileUri: String, promise: Promise ->
      val approval = synchronized(lock) { valid(id, raw, Stage.DECIDED)?.also { it.stage = Stage.PUBLISHING } }
        ?: return@AsyncFunction promise.resolve("revoked")
      val ctx = context ?: return@AsyncFunction promise.resolve(drop(approval, "failed"))
      io.execute { promise.resolve(publish(ctx, approval, fileUri)) }
    }

    // Synchronous on the JavaScript thread: recorded before it returns, serialized with the final gate.
    Function("revoke") { id: String ->
      var access: Promise? = null
      val result = synchronized(lock) {
        val approval = approvals.remove(id)
        if (approval != null) {
          access = approval.accessPromise
          approval.accessPromise = null
          "revoked"
        } else if (dispatched.contains(id)) "dispatched" else "unknown"
      }
      access?.resolve("revoked")
      result
    }
  }

  // Call with the lock held.
  private fun valid(id: String, raw: Map<String, Any?>, stage: Stage): Approval? {
    val approval = approvals[id] ?: return null
    if (approval.stage != stage) return null
    return if (Binding.from(raw) == approval.binding) approval else null
  }

  private fun drop(approval: Approval, result: String): String {
    synchronized(lock) { if (approvals[approval.id] === approval) approvals.remove(approval.id) }
    return result
  }

  private fun revokeAll(keepAwaitingAccess: Boolean) {
    val pending = ArrayList<Promise>()
    synchronized(lock) {
      val iterator = approvals.entries.iterator()
      while (iterator.hasNext()) {
        val approval = iterator.next().value
        if (keepAwaitingAccess && approval.stage == Stage.AWAITING_ACCESS) continue
        iterator.remove()
        approval.accessPromise?.let { pending.add(it) }
        approval.accessPromise = null
      }
    }
    pending.forEach { it.resolve("revoked") }
  }

  // Main thread. No save publishes until the activity is resumed again.
  private fun paused(keepAwaitingAccess: Boolean) {
    synchronized(lock) { resumed = false }
    revokeAll(keepAwaitingAccess)
  }

  private fun becameResumed() {
    val granted = ArrayList<Promise>()
    synchronized(lock) {
      resumed = true
      for (approval in approvals.values) {
        if (approval.stage != Stage.RETURNING) continue
        approval.stage = Stage.DECIDED
        approval.accessPromise?.let { granted.add(it) }
        approval.accessPromise = null
      }
    }
    granted.forEach { it.resolve("granted") }
  }

  // The permission prompt answered: a grant waits until the activity is resumed again.
  private fun accessAnswered(approval: Approval, granted: Boolean) {
    var promise: Promise? = null
    var answer: String? = null
    synchronized(lock) {
      val access = approval.accessPromise
      if (approvals[approval.id] !== approval || approval.stage != Stage.AWAITING_ACCESS || access == null) return@synchronized
      when {
        !granted -> {
          approvals.remove(approval.id)
          approval.accessPromise = null
          promise = access
          answer = "denied"
        }
        resumed -> {
          approval.stage = Stage.DECIDED
          approval.accessPromise = null
          promise = access
          answer = "granted"
        }
        else -> approval.stage = Stage.RETURNING
      }
    }
    answer?.let { promise?.resolve(it) }
  }

  private fun stillPublishing(approval: Approval) = synchronized(lock) {
    approvals[approval.id] === approval && approval.stage == Stage.PUBLISHING
  }

  // The final gate's consume: whoever takes the lock first wins, the gate (dispatched) or revoke (revoked).
  private fun consume(approval: Approval): Boolean = synchronized(lock) {
    if (approvals[approval.id] === approval && approval.stage == Stage.PUBLISHING && resumed) {
      approvals.remove(approval.id)
      dispatched.add(approval.id)
      true
    } else false
  }

  // Module executor only.
  private fun publish(context: Context, approval: Approval, fileUri: String): String {
    val source = ownedSource(context, fileUri) ?: return drop(approval, "failed")
    // A Cancel recorded while this waited in the queue stops it before any staged entry exists.
    if (!stillPublishing(approval)) return "revoked"
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasLegacyWrite(context)) return drop(approval, "denied")
    val ext = extensionOf(source)
    val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "image/png"
    val name = "$NAME_PREFIX${UUID.randomUUID()}.$ext"
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) publishToMediaStore(context, approval, source, name, mime)
      else publishLegacy(context, approval, source, name, mime)
    } catch (error: Exception) {
      drop(approval, "failed")
    }
  }

  @SuppressLint("InlinedApi") // Called only from Android 10 (Q).
  private fun publishToMediaStore(context: Context, approval: Approval, source: File, name: String, mime: String): String {
    val resolver = context.contentResolver
    val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, name)
      put(MediaStore.MediaColumns.MIME_TYPE, mime)
      put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DCIM)
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    var row: Uri? = null
    try {
      row = resolver.insert(collection, values) ?: return drop(approval, "failed")
      val output = resolver.openOutputStream(row, "w") ?: throw IOException("No output stream")
      output.use { out -> FileInputStream(source).use { input -> input.copyTo(out) } }
      // Final gate (MediaStore)
      if (!consume(approval)) return "revoked"
      if (resolver.update(row, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null) != 1) return "failed"
      // End final gate (MediaStore)
      row = null
      return "saved"
    } finally {
      row?.let { runCatching { resolver.delete(it, null, null) } }
    }
  }

  @Suppress("DEPRECATION")
  private fun publishLegacy(context: Context, approval: Approval, source: File, name: String, mime: String): String {
    val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
    if (!folder.isDirectory && !folder.mkdirs()) return drop(approval, "failed")
    val pending = File(folder, ".$name$PENDING_SUFFIX")
    val target = File(folder, name)
    var staged: File? = pending
    try {
      FileInputStream(source).use { input -> pending.outputStream().use { input.copyTo(it) } }
      // Final gate (legacy)
      if (!consume(approval)) return "revoked"
      if (!pending.renameTo(target)) return "failed"
      // End final gate (legacy)
      staged = null
      MediaScannerConnection.scanFile(context, arrayOf(target.path), arrayOf(mime), null)
      return "saved"
    } finally {
      staged?.delete()
    }
  }

  /** The file, if it is inside the app's own storage (documents, cache or external cache). */
  private fun ownedSource(context: Context, fileUri: String): File? {
    val uri = Uri.parse(fileUri)
    if (uri.scheme != ContentResolver.SCHEME_FILE) return null
    val file = File(uri.path ?: return null).canonicalFile
    val roots = listOfNotNull(context.filesDir, context.cacheDir, context.externalCacheDir).map { it.canonicalFile }
    if (roots.none { root -> file.path.startsWith(root.path + File.separator) }) return null
    return if (file.isFile) file else null
  }

  private fun extensionOf(file: File): String {
    val ext = file.extension.lowercase()
    return if (ext in setOf("png", "jpg", "jpeg", "heic", "webp")) ext else "png"
  }

  private fun hasLegacyWrite(context: Context) =
    context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED

  // Module executor only: removes this app's own entries that a crash left pending.
  @Suppress("DEPRECATION")
  @SuppressLint("InlinedApi")
  private fun removeLeftovers(context: Context) {
    runCatching {
      val resolver = context.contentResolver
      val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
      val selection = "${MediaStore.MediaColumns.DISPLAY_NAME} LIKE ? AND ${MediaStore.MediaColumns.OWNER_PACKAGE_NAME} = ?"
      val args = arrayOf("$NAME_PREFIX%", context.packageName)
      when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> {
          val query = Bundle().apply {
            putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_ONLY)
            putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
            putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, args)
          }
          resolver.query(collection, arrayOf(MediaStore.MediaColumns._ID), query, null)?.use { cursor ->
            while (cursor.moveToNext()) resolver.delete(ContentUris.withAppendedId(collection, cursor.getLong(0)), null, null)
          }
        }
        Build.VERSION.SDK_INT == Build.VERSION_CODES.Q -> {
          val pending = MediaStore.setIncludePending(collection)
          resolver.query(pending, arrayOf(MediaStore.MediaColumns._ID), "${MediaStore.MediaColumns.IS_PENDING} = 1 AND $selection", args, null)?.use { cursor ->
            while (cursor.moveToNext()) resolver.delete(MediaStore.setIncludePending(ContentUris.withAppendedId(collection, cursor.getLong(0))), null, null)
          }
        }
        hasLegacyWrite(context) -> {
          Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
            .listFiles { file -> file.name.startsWith(".$NAME_PREFIX") && file.name.endsWith(PENDING_SUFFIX) }
            ?.forEach { it.delete() }
        }
      }
    }
  }

  private companion object {
    const val NAME_PREFIX = "TraceBuddy-"
    const val PENDING_SUFFIX = ".pending"
  }
}
