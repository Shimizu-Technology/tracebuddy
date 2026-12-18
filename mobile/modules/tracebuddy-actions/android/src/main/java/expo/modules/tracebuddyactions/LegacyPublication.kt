package expo.modules.tracebuddyactions

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** The DCIM file of an Android 9 and earlier save. Every call may throw (IOException, SecurityException). */
internal interface LegacyTarget {
  /** Creates the file atomically; false if that name already exists (then it isn't this module's). */
  fun create(): Boolean
  fun open(): OutputStream
  fun sync(stream: OutputStream)
  fun delete(): Boolean
  /** True only if its folder could be listed without it. Unreadable storage (a revoked permission) proves nothing. */
  fun absent(): Boolean
}

internal class FileLegacyTarget(private val file: File) : LegacyTarget {
  override fun create() = file.createNewFile()
  override fun open(): OutputStream = FileOutputStream(file)
  override fun sync(stream: OutputStream) = (stream as FileOutputStream).fd.sync()
  override fun delete() = file.delete()
  override fun absent() = provenAbsent(file)
}

// File.exists(), isFile() and length() answer false or 0 for a file they can't reach (EACCES once storage permission
// is revoked, an I/O error), so none of them proves anything here. Absence needs a listing of the folder without the
// name; a length needs the file opened.
private fun provenAbsent(file: File) = file.parentFile?.list()?.let { file.name !in it } ?: false

// Android 9 and earlier, on the module executor, in plain Kotlin so scripts/android-photo-gate runs it on a JVM.
// Nothing is in shared storage before the gate. Under the gate's lock: consume the approval, create the DCIM file,
// record that something may be visible (before anything is written, so a Cancel is never told "nothing happened"
// while a file exists), and write the first bytes. The rest is written outside the lock.
//
// The private journal (written before) names the file and its length, so an unfinished file is removed at the next
// start and a complete one kept and indexed. It is discarded only when nothing of this save remains, or once the media
// scanner acknowledged the complete file; until then (a missed, null or throwing scan) the next start rescans it.
// Outcomes:
// - "revoked": the gate was closed; nothing was created.
// - "failed": nothing of this save remains in shared storage (never created, or this module's own unfinished file
//   was removed).
// - "uncertain": a copy, complete or partial, may be in DCIM (a removal failed, or the write wasn't confirmed). The
//   journal stays so the next start finishes the job: a short file is removed, a complete one kept and indexed.
// - "saved": complete, durable and indexed by the media scanner.
// A complete picture is never removed.
internal fun <P : Any> publishLegacy(
  gate: PhotoGate<P>,
  approval: PhotoGate<P>.Approval,
  pixels: ByteArray,
  target: LegacyTarget,
  firstChunk: Int,
  discardJournal: () -> Unit,
  scanned: () -> Boolean,
): String {
  val first = minOf(pixels.size, firstChunk)
  var stream: OutputStream? = null
  // Final gate (legacy)
  val handoff = gate.atGate(approval) { exposed ->
    // A name that already exists isn't this module's: never written to, never removed.
    if (!runCatching { target.create() }.getOrDefault(false)) return@atGate Handoff.NOT_CREATED
    // The file exists in shared storage from here on.
    exposed()
    try {
      val opened = target.open()
      stream = opened
      opened.write(pixels, 0, first)
      opened.flush()
      Handoff.STARTED
    } catch (error: Exception) {
      Handoff.BROKEN
    }
  }
  // End final gate (legacy)
  if (handoff == null || handoff == Handoff.NOT_CREATED) {
    runCatching(discardJournal)
    return if (handoff == null) "revoked" else "failed"
  }
  val written = handoff == Handoff.STARTED && runCatching { stream!!.write(pixels, first, pixels.size - first) }.isSuccess
  val durable = written && runCatching { target.sync(stream!!) }.isSuccess
  // Closing can't take back bytes already written; a close error changes nothing about what is in the file.
  runCatching { stream?.close() }
  if (!written) {
    // This module created the file moments ago and it never completed: remove it, and only then report a failure.
    // Removed only when the delete says so or a listing proves it gone; unreadable storage keeps it uncertain.
    val removed = runCatching { target.delete() }.getOrDefault(false) || runCatching { target.absent() }.getOrDefault(false)
    if (removed) {
      runCatching(discardJournal)
      return "failed"
    }
    return "uncertain"
  }
  // Every byte was written. Unconfirmed on disk: kept, and left to the journal at the next start.
  if (!durable) return "uncertain"
  // Not indexed (no answer in time, a null URI, a throw): the complete file stays, and so does the journal.
  if (!runCatching(scanned).getOrDefault(false)) return "uncertain"
  runCatching(discardJournal)
  return "saved"
}
// End legacy publication

/** What recovery can prove about the DCIM file a journal names. */
internal sealed class Found {
  /** Its folder was listed without it. */
  object Absent : Found()
  /** Opened, with this exact length. */
  class Present(val length: Long) : Found()
  /** Neither (storage unreadable, permission revoked, an I/O error): nothing may be decided. */
  object Unknown : Found()
}

/** The DCIM file a journal names, as recovery sees it. */
internal interface RecoveredFile {
  fun probe(): Found
  fun delete(): Boolean
}

/**
 * At the next start, one journal: `expected` is the length it recorded (null if it couldn't be read). Only a file
 * proven shorter (opened, its exact length) is this module's unfinished one and removed; anything else may be the
 * family's picture, so it is kept and rescanned. The journal goes only once handled: proven gone, removed, or the
 * complete file acknowledged by the scanner. An unreadable journal or file, or storage that can't be listed, decides
 * nothing and keeps the journal for the next start. Never writes a copy and never removes a complete file. Runs only
 * on a PhotoWorker, so never beside a publication still writing that file.
 */
internal fun recoverLegacyJournal(expected: Long?, file: RecoveredFile, scan: () -> Boolean, discardJournal: () -> Unit) {
  val found = runCatching { file.probe() }.getOrDefault(Found.Unknown)
  val handled = when {
    found is Found.Absent -> true
    found !is Found.Present -> false
    expected != null && found.length < expected ->
      runCatching { file.delete() }.getOrDefault(false) || runCatching { file.probe() }.getOrDefault(Found.Unknown) is Found.Absent
    // Complete, or a journal that couldn't be read: index what is there; only a known length lets the journal go.
    else -> runCatching(scan).getOrDefault(false) && expected != null
  }
  if (handled) runCatching(discardJournal)
}

internal class FileRecoveredFile(private val file: File) : RecoveredFile {
  override fun probe(): Found {
    if (provenAbsent(file)) return Found.Absent
    return runCatching { FileInputStream(file).use { Found.Present(it.channel.size()) } }.getOrDefault(Found.Unknown)
  }
  override fun delete() = file.delete()
}

/** In private storage, before the DCIM file can exist: its name and full length. Null if it couldn't be written. */
internal fun writeJournal(folder: File, name: String, length: Int): File? = runCatching {
  if (!folder.isDirectory && !folder.mkdirs()) throw IOException("No journal folder")
  File(folder, name).also { it.writeText(length.toString()) }
}.getOrNull()

/** At the next start, one journal for a file in `dcim`; `scan` asks the media scanner about it. */
internal fun recoverJournal(journal: File, dcim: File, scan: (File) -> Boolean) {
  val expected = runCatching { journal.readText().trim().toLong() }.getOrNull()
  val target = File(dcim, journal.name)
  recoverLegacyJournal(expected, FileRecoveredFile(target), { scan(target) }) { journal.delete() }
}

/**
 * The module's own thread for storage work, never the main thread. Every task of every worker in the process holds
 * one lock: a JavaScript reload destroys the module (shutdown lets its running publish go on) and creates another,
 * whose recovery and pending-row cleanup must not judge a file or row that publish is still writing. submit never
 * waits for the lock; only the worker's thread does. Revoking an approval never takes it (PhotoGate's lock only).
 */
internal class PhotoWorker(name: String) {
  private val executor = Executors.newSingleThreadExecutor { Thread(it, name) }

  /** False if this worker was shut down (the module was destroyed). */
  fun submit(task: () -> Unit): Boolean = try {
    executor.execute { storage.withLock(task) }
    true
  } catch (_: RejectedExecutionException) {
    false
  }

  fun shutdown() = executor.shutdown()

  private companion object {
    val storage = ReentrantLock()
  }
}

private enum class Handoff { NOT_CREATED, STARTED, BROKEN }
