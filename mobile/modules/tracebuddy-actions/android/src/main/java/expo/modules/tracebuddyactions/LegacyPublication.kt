package expo.modules.tracebuddyactions

import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream

/** The DCIM file of an Android 9 and earlier save. Every call may throw (IOException, SecurityException). */
internal interface LegacyTarget {
  /** Creates the file atomically; false if that name already exists (then it isn't this module's). */
  fun create(): Boolean
  fun open(): OutputStream
  fun sync(stream: OutputStream)
  fun delete(): Boolean
  fun exists(): Boolean
}

internal class FileLegacyTarget(private val file: File) : LegacyTarget {
  override fun create() = file.createNewFile()
  override fun open(): OutputStream = FileOutputStream(file)
  override fun sync(stream: OutputStream) = (stream as FileOutputStream).fd.sync()
  override fun delete() = file.delete()
  override fun exists() = file.exists()
}

// Android 9 and earlier, on the module executor, in plain Kotlin so scripts/android-photo-gate runs it on a JVM.
// Nothing is in shared storage before the gate. Under the gate's lock: consume the approval, create the DCIM file,
// record that something may be visible (before anything is written, so a Cancel is never told "nothing happened"
// while a file exists), and write the first bytes. The rest is written outside the lock.
//
// The private journal (written before, kept by `discardJournal` only when this returns) names the file and its
// length, so an unfinished file is removed at the next start and a complete one kept. Outcomes:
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
    val removed = runCatching { target.delete() || !target.exists() }.getOrDefault(false)
    if (removed) {
      runCatching(discardJournal)
      return "failed"
    }
    return "uncertain"
  }
  // Every byte was written. Unconfirmed on disk: kept, and left to the journal at the next start.
  if (!durable) return "uncertain"
  runCatching(discardJournal)
  return if (runCatching(scanned).getOrDefault(false)) "saved" else "uncertain"
}
// End legacy publication

private enum class Handoff { NOT_CREATED, STARTED, BROKEN }
