// #141 rework at 2dfe316, findings 2 and 3: the legacy journal, recovery and the module's storage thread, with real
// files in a temporary folder, real executors and real POSIX permission changes standing in for a revoked Android
// storage permission (the same EACCES File sees). The helpers are the production ones the module calls.
package expo.modules.tracebuddyactions

import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** A DCIM folder and a private journal folder, removed afterwards whatever the permissions were left as. */
private class Storage : AutoCloseable {
  val root: File = Files.createTempDirectory("photo-recovery").toFile()
  val dcim = File(root, "DCIM").apply { mkdirs() }
  val journals = File(root, "journal")

  /** Storage access revoked: listing, reading and removing in that folder fail with EACCES, as on Android. */
  fun revoke(path: File = dcim) {
    Files.setPosixFilePermissions(path.toPath(), PosixFilePermissions.fromString("---------"))
    if (path.isDirectory && path.list() != null) throw AssertionError("access could not be revoked (running as root?)")
  }

  /** Access back. */
  fun restore(path: File = dcim) {
    Files.setPosixFilePermissions(path.toPath(), PosixFilePermissions.fromString(if (path.isDirectory || path == dcim) "rwx------" else "rw-------"))
  }

  fun file(name: String, bytes: Int) = File(dcim, name).also { it.writeBytes(ByteArray(bytes) { 7 }) }

  override fun close() {
    root.walkTopDown().forEach { runCatching { Files.setPosixFilePermissions(it.toPath(), PosixFilePermissions.fromString("rwx------")) } }
    root.deleteRecursively()
  }
}

/** The production FileLegacyTarget, with a hook as the rest of the picture (after the first chunk) is written. */
private class HookedTarget(file: File, private val beforeRest: () -> Unit) : LegacyTarget by FileLegacyTarget(file) {
  private val real = FileLegacyTarget(file)
  private var stream: OutputStream? = null
  override fun open(): OutputStream {
    val opened = real.open()
    stream = opened
    var writes = 0
    return object : OutputStream() {
      override fun write(b: Int) = opened.write(b)
      override fun write(b: ByteArray, off: Int, len: Int) {
        if (writes++ == 1) beforeRest()
        opened.write(b, off, len)
      }
      override fun flush() = opened.flush()
      override fun close() = opened.close()
    }
  }
  override fun sync(stream: OutputStream) = real.sync(this.stream!!)
}

private fun await(latch: CountDownLatch, millis: Long = 5000) = latch.await(millis, TimeUnit.MILLISECONDS)

internal fun recoveryCases() {
  scenario("reload: the replacement module's recovery waits for the old module's write; the complete picture stays, one copy") {
    Storage().use { s ->
      val l = Legacy(FakeTarget())
      val name = "TraceBuddy-reload.png"
      val journal = writeJournal(s.journals, name, 100) ?: throw AssertionError("journal")
      val file = File(s.dcim, name)
      val midWrite = CountDownLatch(1)
      val release = CountDownLatch(1)
      val target = HookedTarget(file) { midWrite.countDown(); release.await(5, TimeUnit.SECONDS) }
      val old = PhotoWorker("old module")
      var outcome: String? = null
      val published = CountDownLatch(1)
      check(old.submit {
        outcome = publishLegacy(l.h.gate, l.approval, ByteArray(100) { 7 }, target, 10, { journal.delete() }, { false })
        published.countDown()
      }, "scheduled")
      check(await(midWrite), "the old module is writing the rest")
      same(l.h.gate.revoke(l.id), "dispatched", "a Cancel now is answered at once, without waiting for storage")
      // OnDestroy: every approval revoked, the executor shut down; the running write goes on regardless.
      l.h.gate.revokeAll()
      old.shutdown()
      val replacement = PhotoWorker("new module")
      val recovered = CountDownLatch(1)
      var scans = 0
      val submitted = System.nanoTime()
      check(replacement.submit { recoverJournal(journal, s.dcim) { scans++; true }; recovered.countDown() }, "recovery scheduled")
      check(System.nanoTime() - submitted < 200_000_000, "scheduling never blocks the caller")
      val ranEarly = await(recovered, 300)
      check(file.exists() && journal.exists(), "the in-flight file and its journal are untouched (file ${file.exists()}, journal ${journal.exists()})")
      check(!ranEarly, "recovery waits while the old module's write is in flight")
      release.countDown()
      check(await(published) && await(recovered), "both finish")
      same(outcome, "uncertain", "the old write finished; its scan wasn't acknowledged")
      same(file.length(), 100L, "the complete picture stays")
      same(scans, 1, "the replacement rescanned it once")
      same(journal.exists(), false, "journal done once acknowledged")
      same(s.dcim.list()?.size, 1, "no copy")
      replacement.shutdown()
    }
  }

  scenario("workers: one module's storage task never overlaps another's, even after the first was shut down") {
    val first = PhotoWorker("first")
    val second = PhotoWorker("second")
    val running = CountDownLatch(1)
    val release = CountDownLatch(1)
    val order = ArrayList<String>()
    check(first.submit { running.countDown(); release.await(5, TimeUnit.SECONDS); synchronized(order) { order.add("first done") } }, "first")
    check(await(running), "first running")
    first.shutdown()
    val done = CountDownLatch(1)
    check(second.submit { synchronized(order) { order.add("second") }; done.countDown() }, "second")
    check(!await(done, 300), "the second waits")
    release.countDown()
    check(await(done), "then runs")
    same(order, listOf("first done", "second"), "serialized")
    same(first.submit { }, false, "a shut-down worker schedules nothing")
    second.shutdown()
  }

  scenario("revoked storage at recovery: an unreadable DCIM proves nothing; journal and file stay until access returns") {
    for (size in listOf(100, 40)) {
      Storage().use { s ->
        val name = "TraceBuddy-revoked-$size.png"
        val journal = writeJournal(s.journals, name, 100)!!
        val file = s.file(name, size)
        var scans = 0
        s.revoke()
        recoverJournal(journal, s.dcim) { scans++; true }
        same(journal.exists(), true, "$size bytes: journal kept while storage is unreadable")
        same(scans, 0, "$size bytes: nothing to scan")
        s.restore()
        same(file.length(), size.toLong(), "$size bytes: untouched")
        recoverJournal(journal, s.dcim) { scans++; true }
        same(journal.exists(), false, "$size bytes: handled once access returned")
        same(file.exists(), size == 100, "$size bytes: a complete picture stays, an unfinished one goes")
        same(scans, if (size == 100) 1 else 0, "$size bytes: only the complete one rescanned")
      }
    }
  }

  scenario("an unreadable file or journal keeps the journal: no removal, no discard on an ambiguous read") {
    Storage().use { s ->
      val name = "TraceBuddy-unreadable.png"
      val journal = writeJournal(s.journals, name, 100)!!
      val file = s.file(name, 40)
      s.revoke(file)
      recoverJournal(journal, s.dcim) { true }
      same(journal.exists(), true, "a file that can't be read: journal kept")
      s.restore(file)
      same(file.length(), 40L, "not removed while unreadable")
      s.revoke(journal)
      var partialScans = 0
      recoverJournal(journal, s.dcim) { partialScans++; true }
      s.restore(journal)
      same(partialScans, 0, "an unreadable length cannot authorize indexing a partial file")
      recoverJournal(journal, s.dcim) { error("short file") }
      same(file.exists(), false, "once verified short, clean up without indexing")
      val complete = s.file("TraceBuddy-complete.png", 100)
      val other = writeJournal(s.journals, complete.name, 100)!!
      s.revoke(other)
      var scans = 0
      recoverJournal(other, s.dcim) { scans++; true }
      s.restore(other)
      same(scans, 0, "wait for the length before asking the media scanner")
      same(other.exists(), true, "an unreadable journal stays")
      same(complete.length(), 100L, "and never removes art")
      recoverJournal(other, s.dcim) { scans++; true }
      same(other.exists(), false, "readable again: done")
    }
  }

  scenario("direct path: the write fails as storage is revoked; the removal can't be confirmed, so uncertain and journal kept") {
    Storage().use { s ->
      val l = Legacy(FakeTarget())
      val name = "TraceBuddy-direct.png"
      val journal = writeJournal(s.journals, name, 100)!!
      val file = File(s.dcim, name)
      val target = HookedTarget(file) { s.revoke(); throw IOException("EACCES") }
      same(publishLegacy(l.h.gate, l.approval, ByteArray(100) { 7 }, target, 10, { journal.delete() }, { true }), "uncertain", "may be in Photos")
      same(journal.exists(), true, "journal kept for the next start")
      same(l.h.gate.revoke(l.id), "dispatched", "a later Cancel hears it too")
      s.restore()
      same(file.length(), 10L, "the unfinished file is still there")
      recoverJournal(journal, s.dcim) { error("never scanned") }
      same(file.exists(), false, "removed once access returned")
      same(journal.exists(), false, "then the journal goes")
    }
  }

  scenario("FileRecoveredFile: absent only from a listing, a length only from the opened file, otherwise unknown") {
    Storage().use { s ->
      val file = s.file("TraceBuddy-probe.png", 40)
      val probe = FileRecoveredFile(file)
      same((probe.probe() as? Found.Present)?.length, 40L, "present, exact")
      s.revoke(file)
      same(probe.probe(), Found.Unknown, "an unreadable file: unknown, not zero")
      s.restore(file)
      s.revoke()
      same(probe.probe(), Found.Unknown, "an unreadable folder: unknown, not absent")
      same(FileLegacyTarget(file).absent(), false, "nor absent for the direct path")
      s.restore()
      same(FileRecoveredFile(File(s.dcim, "TraceBuddy-none.png")).probe(), Found.Absent, "listed without it: absent")
      var deleted = false
      var journal = true
      recoverLegacyJournal(100L, object : RecoveredFile {
        override fun probe() = Found.Unknown
        override fun delete(): Boolean { deleted = true; return true }
      }, { error("never scanned") }, { journal = false })
      check(!deleted && journal, "unknown decides nothing")
    }
  }

  scenario("controls: a failed write in readable storage is removed and reported failed; a missing file ends its journal") {
    Storage().use { s ->
      val l = Legacy(FakeTarget())
      val name = "TraceBuddy-control.png"
      val journal = writeJournal(s.journals, name, 100)!!
      val file = File(s.dcim, name)
      val target = HookedTarget(file) { throw IOException("disk") }
      same(publishLegacy(l.h.gate, l.approval, ByteArray(100) { 7 }, target, 10, { journal.delete() }, { true }), "failed", "removed")
      same(file.exists(), false, "gone")
      same(journal.exists(), false, "journal done")
      val orphan = writeJournal(s.journals, "TraceBuddy-never-created.png", 100)!!
      recoverJournal(orphan, s.dcim) { error("never scanned") }
      same(orphan.exists(), false, "nothing was created: journal done")
    }
  }
}
