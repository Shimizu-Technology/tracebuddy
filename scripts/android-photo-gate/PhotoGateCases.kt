// #141: the Android Photos gate's own Kotlin (PhotoGate.kt, LegacyPublication.kt), compiled with this file and run on
// a JVM. Each case fixes one event order of Android callbacks, JavaScript calls and file faults, with simulated
// activities, windows, permission answers and streams. No Android SDK, device or Photos library is involved.
//
//   scripts/android-photo-gate/check.sh
package expo.modules.tracebuddyactions

import java.io.IOException
import java.io.OutputStream

private val results = ArrayList<String>()
private val failures = ArrayList<String>()

internal fun scenario(name: String, run: () -> Unit) {
  try {
    run()
    results.add(name)
  } catch (error: Throwable) {
    failures.add("$name: ${error.message ?: error}")
  }
}

internal fun check(condition: Boolean, message: String) {
  if (!condition) throw AssertionError(message)
}

internal fun <T> same(actual: T, expected: T, message: String) {
  if (actual != expected) throw AssertionError("$message: expected $expected, got $actual")
}

internal class Answer(val name: String)

/** The module's side: a gate, the settled promises and the interruptions sent to JavaScript. */
internal class Harness(flowId: String = "flow-1") {
  val settled = ArrayList<Pair<String, String>>()
  val reported = ArrayList<String>()
  val reasons = ArrayList<String>()
  private var ids = 0
  val gate = PhotoGate<Answer>({ promise, answer -> settled.add(promise.name to answer) }, { flow, reason -> reported.add(flow); reasons.add(reason) }, { "approval-${++ids}" })
  var order = 0L
  val raw = binding(flowId)

  fun binding(flowId: String) = mapOf<String, Any?>(
    "itemId" to "drawing-a", "revision" to "r1", "destination" to "photos", "action" to "save-picture",
    "generation" to 1.0, "flowId" to flowId,
  )

  /** The sheet for this flow mounts and the module watches its window (already focused unless said otherwise). */
  fun watch(flowId: String = raw["flowId"] as String, focused: Boolean = true) = gate.watch(flowId, ++order, focused, sameView = false)

  /**
   * The right answer reaches open: the tag names the watched, focused view of the known host. `activityResumed`: the
   * current activity's lifecycle is RESUMED; `viewInActivity`: the watched view's window belongs to that activity.
   */
  fun open(raw: Map<String, Any?> = this.raw, onWatchedView: Boolean = true, viewFocused: Boolean = true,
    activityIsHost: Boolean = true, activityResumed: Boolean = true, viewInActivity: Boolean = true) =
    gate.open(PhotoBinding.from(raw)!!, onWatchedView, viewFocused, activityIsHost, activityResumed, viewInActivity)?.first

  /** Host resumed, sheet watched, right answer, decided: ready to ask for access. */
  fun decided(): String {
    gate.hostResumed()
    check(watch(), "watched")
    val id = open() ?: throw AssertionError("open refused")
    check(gate.decide(id, raw), "decided")
    return id
  }

  val promise = Answer("access")

  /** The legacy prompt is showing for this approval. */
  fun prompting(id: String): PhotoGate<Answer>.Approval {
    val approval = gate.beginAccess(id, raw) ?: throw AssertionError("no access step")
    check(gate.awaitAccess(approval, promise), "awaiting the prompt")
    return approval
  }

  fun blur() = gate.focusChanged(order, false)
  fun focus() = gate.focusChanged(order, true)
  fun access() = settled.filter { it.first == "access" }.map { it.second }
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 1: an observed pause wins over a focused view; an interrupted flow never comes back.

private fun lifecycleCases() {
  scenario("a known host resumes, then pauses; a queued right answer before the sheet loses focus opens nothing") {
    val h = Harness()
    h.gate.hostResumed()
    h.watch()
    h.gate.hostPaused()
    same(h.open(), null, "open after the observed pause")
    same(h.reported, listOf("flow-1"), "JavaScript is told to end the flow")
    h.gate.hostResumed()
    same(h.open(), null, "the interrupted flow does not revive on return")
  }
  scenario("control: resumed and focused, the same right answer opens once") {
    val h = Harness()
    h.gate.hostResumed()
    h.watch()
    check(h.open() != null, "open")
    same(h.reported, emptyList<String>(), "no interruption")
  }
  scenario("the delayed OnCreate adoption never overrides an observed pause") {
    val h = Harness()
    h.gate.hostResumed()
    h.gate.hostPaused()
    same(h.gate.hostResumed(adopt = true), false, "adoption refused once the host is known")
    same(h.gate.host, PhotoGate.Host.PAUSED, "still paused")
    h.watch()
    same(h.open(), null, "no open while paused")
  }
  scenario("an unknown host is adopted only from a resumed current activity that owns the watched view") {
    val h = Harness()
    h.watch()
    same(h.open(activityResumed = false), null, "activity not resumed")
    same(h.open(viewInActivity = false), null, "the sheet's window belongs to another activity")
    val h2 = Harness()
    h2.watch()
    val opened = h2.gate.open(PhotoBinding.from(h2.raw)!!, true, true, activityIsHost = false, activityResumed = true, viewInActivity = true)
    check(opened != null && opened.second, "adopted")
    same(h2.gate.host, PhotoGate.Host.RESUMED, "host resumed")
    same(h2.gate.hostResumed(adopt = true), false, "a later delayed adoption changes nothing")
  }
  scenario("another activity than the known host can't open") {
    val h = Harness()
    h.gate.hostResumed()
    h.watch()
    same(h.open(activityIsHost = false), null, "not the host")
  }
  scenario("stopping the host revokes everything, including a waiting prompt") {
    val h = Harness()
    val id = h.decided()
    h.prompting(id)
    h.gate.hostStopped()
    same(h.access(), listOf("revoked"), "the prompt's promise")
    same(h.gate.revoke(id), "unknown", "nothing left")
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 2: the prompt's one interruption.

private fun promptCases() {
  scenario("pause, focus loss, resume without focus, pause again, grant, resume, focus: revoked for good") {
    val h = Harness()
    val id = h.decided()
    val approval = h.prompting(id)
    h.gate.hostPaused()
    h.blur()
    h.gate.hostResumed()
    h.gate.hostPaused()
    h.gate.accessAnswered(approval, true)
    h.gate.hostResumed()
    h.focus()
    same(h.access(), listOf("revoked"), "the second pause revoked it")
    same(h.gate.stage(id), null, "never decided")
    same(h.gate.check(id, h.raw), false, "nothing to stage")
    same(h.reported, listOf("flow-1"), "the flow is ended")
  }
  scenario("mirror: two focus losses with a focus gain between and no host resume revoke") {
    val h = Harness()
    val id = h.decided()
    val approval = h.prompting(id)
    h.blur()
    h.focus()
    h.blur()
    h.gate.accessAnswered(approval, true)
    h.gate.hostResumed()
    h.focus()
    same(h.access(), listOf("revoked"), "revoked on the second loss")
    same(h.gate.stage(id), null, "gone")
  }
  scenario("duplicate notifications within the one interruption keep the prompt usable") {
    for (answerFirst in listOf(true, false)) {
      val h = Harness()
      val id = h.decided()
      val approval = h.prompting(id)
      h.gate.hostPaused()
      h.gate.hostPaused()
      h.blur()
      h.blur()
      if (answerFirst) h.gate.accessAnswered(approval, true)
      h.gate.hostResumed()
      h.gate.hostResumed()
      h.focus()
      if (!answerFirst) h.gate.accessAnswered(approval, true)
      same(h.access(), listOf("granted"), "answer ${if (answerFirst) "before" else "after"} the return")
      same(h.gate.check(id, h.raw), true, "decided and active")
      same(h.reported, emptyList<String>(), "not reported")
    }
  }
  scenario("the ordinary prompt in every order of its signals grants once") {
    for (pauseFirst in listOf(true, false)) for (resumeFirst in listOf(true, false)) for (answerAt in 0..2) {
      val h = Harness()
      val id = h.decided()
      val approval = h.prompting(id)
      if (pauseFirst) { h.gate.hostPaused(); h.blur() } else { h.blur(); h.gate.hostPaused() }
      if (answerAt == 0) h.gate.accessAnswered(approval, true)
      if (resumeFirst) h.gate.hostResumed() else h.focus()
      if (answerAt == 1) h.gate.accessAnswered(approval, true)
      if (resumeFirst) h.focus() else h.gate.hostResumed()
      if (answerAt == 2) h.gate.accessAnswered(approval, true)
      val label = "pause first $pauseFirst, resume first $resumeFirst, answer at $answerAt"
      same(h.access(), listOf("granted"), label)
      same(h.gate.check(id, h.raw), true, label)
    }
  }
  scenario("after the return, a focus loss before the grant revokes even though the host stays resumed") {
    val h = Harness()
    val id = h.decided()
    val approval = h.prompting(id)
    h.gate.hostPaused()
    h.blur()
    h.gate.hostResumed()
    h.focus()
    h.blur()
    h.gate.accessAnswered(approval, true)
    same(h.access(), listOf("revoked"), "revoked")
  }
  scenario("a denial answers denied once; a pause before any prompt revokes") {
    val h = Harness()
    val id = h.decided()
    val approval = h.prompting(id)
    h.gate.hostPaused()
    h.gate.accessAnswered(approval, false)
    h.gate.accessAnswered(approval, true)
    same(h.access(), listOf("denied"), "one answer")
    val h2 = Harness()
    val id2 = h2.decided()
    h2.gate.hostPaused()
    same(h2.gate.beginAccess(id2, h2.raw), null, "a decided approval without a prompt is revoked by a pause")
  }
  scenario("the prompt service throwing answers revoked once") {
    val h = Harness()
    val id = h.decided()
    val approval = h.prompting(id)
    h.gate.accessFailed(approval, Answer("someone else's"))
    same(h.access(), emptyList<String>(), "another promise takes nothing")
    h.gate.accessFailed(approval, h.promise)
    h.gate.accessAnswered(approval, true)
    same(h.access(), listOf("revoked"), "once")
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Watch attachment: no approval for a sheet that isn't being watched.

private fun watchCases() {
  scenario("an unfocused first watch installs the listener before the same view retries") {
    val h = Harness()
    h.gate.hostResumed()
    var registrations = 0
    fun poll(focused: Boolean): Boolean {
      val same = registrations > 0
      return h.gate.watch("flow-1", 1L, focused, same) { registrations++ }
    }
    same(poll(false), false, "mount before focus")
    same(registrations, 1, "watch the view while awaiting focus")
    same(poll(false), false, "wait without replacing the watch")
    h.gate.focusChanged(1L, true)
    same(poll(true), true, "the original sheet can now answer")
    same(registrations, 1, "only one listener")
    same(h.reported, emptyList<String>(), "no replacement interruption")
    check(h.open() != null, "approval opens")
  }
  scenario("never watched, or watched for another flow: no approval") {
    val h = Harness()
    h.gate.hostResumed()
    same(h.open(), null, "no watch at all")
    h.watch("flow-0")
    same(h.open(), null, "a watch for another flow")
  }
  scenario("ordinary delayed mount: watched unfocused first (not ready), then focused (ready), opens") {
    val h = Harness()
    h.gate.hostResumed()
    same(h.watch(focused = false), false, "registered, but the question isn't actionable before focus")
    h.blur()
    same(h.reported, emptyList<String>(), "a loss before it ever had focus isn't an interruption")
    h.focus()
    same(h.gate.watch("flow-1", h.order, false, sameView = true), true, "the retry hears it is ready once focus was seen")
    check(h.open() != null, "open once focused")
  }
  scenario("the tag must name the watched view, and its window must have focus now") {
    val h = Harness()
    h.gate.hostResumed()
    h.watch()
    same(h.open(onWatchedView = false), null, "another view")
    same(h.open(viewFocused = false), null, "unfocused")
  }
  scenario("a late watch for an older flow changes nothing for the newer question") {
    val h = Harness(flowId = "flow-2")
    h.gate.hostResumed()
    val older = ++h.order
    val newer = ++h.order
    check(h.gate.watch("flow-2", newer, true, sameView = false), "newer watched")
    same(h.gate.watch("flow-1", older, true, sameView = false), false, "older call refused")
    h.gate.focusChanged(older, false)
    same(h.reported, emptyList<String>(), "the older watch's focus events are ignored")
    check(h.open() != null, "the newer question still opens")
  }
  scenario("an expired watch (the view left its window) ends the flow and refuses everything after") {
    val h = Harness()
    val id = h.decided()
    h.gate.watchExpired(h.order)
    same(h.reported, listOf("flow-1"), "reported")
    same(h.gate.beginAccess(id, h.raw), null, "revoked")
    same(h.watch(), false, "the ended flow can't be watched again")
    same(h.open(), null, "nor opened")
  }
  scenario("the same flow on a different view is treated as a lost watch") {
    val h = Harness()
    h.gate.hostResumed()
    h.watch()
    same(h.gate.watch("flow-1", h.order, true, sameView = false), false, "refused")
    same(h.reported, listOf("flow-1"), "ended")
    same(h.open(), null, "no approval")
  }
  scenario("focus lost after it was seen ends the flow; cancellation by revoke still reports revoked") {
    val h = Harness()
    val id = h.decided()
    same(h.gate.revoke(id), "revoked", "Cancel wins")
    h.blur()
    same(h.reported, listOf("flow-1"), "reported")
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 3 and the added SecurityException case: the legacy first write.

internal class FakeTarget(
  val acceptBytes: Int = Int.MAX_VALUE,
  val writeError: () -> Exception = { IOException("disk") },
  val openError: Exception? = null,
  val syncError: Exception? = null,
  val closeError: Exception? = null,
  val deleteError: Exception? = null,
  val deleteFails: Boolean = false,
  val exists: Boolean = false,
) : LegacyTarget {
  var created = false
  var bytes = 0
  var deleted = false
  var onDelete: () -> Unit = {}
  override fun create(): Boolean { created = true; return true }
  override fun open(): OutputStream {
    openError?.let { throw it }
    return object : OutputStream() {
      override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
      override fun write(b: ByteArray, off: Int, len: Int) {
        val room = acceptBytes - bytes
        if (len > room) { bytes += maxOf(room, 0); throw writeError() }
        bytes += len
      }
      override fun close() { closeError?.let { throw it } }
    }
  }
  override fun sync(stream: OutputStream) { syncError?.let { throw it } }
  override fun delete(): Boolean {
    onDelete()
    deleteError?.let { throw it }
    if (deleteFails) return false
    deleted = true
    return true
  }
  override fun absent() = deleted || !(exists || created)
}

internal class Legacy(val target: FakeTarget, val pixels: Int = 100, val firstChunk: Int = 10, val scan: Boolean = true) {
  val h = Harness()
  val id = h.decided()
  val approval = h.gate.beginSave(id, h.raw) ?: throw AssertionError("publishing")
  var journal = true
  var revokedDuring: String? = null
  init { target.onDelete = { revokedDuring = h.gate.revoke(id) } }
  fun run() = publishLegacy(h.gate, approval, ByteArray(pixels), target, firstChunk, { journal = false }, { scan })
}

private fun legacyCases() {
  scenario("the first write takes four bytes then throws: a Cancel during cleanup hears dispatched; removed means failed") {
    val l = Legacy(FakeTarget(acceptBytes = 4))
    same(l.run(), "failed", "removed, so a failure")
    same(l.revokedDuring, "dispatched", "a Cancel before the removal is never told nothing happened")
    check(l.target.deleted, "removed")
    same(l.journal, false, "journal done")
  }
  scenario("the first write fails and the removal fails: uncertain, journal kept") {
    val l = Legacy(FakeTarget(acceptBytes = 4, deleteFails = true))
    same(l.run(), "uncertain", "bytes may remain")
    same(l.journal, true, "the next start removes it")
    same(l.h.gate.revoke(l.id), "dispatched", "after the result too")
  }
  scenario("SecurityException on the first write, on open, and during cleanup") {
    val l = Legacy(FakeTarget(acceptBytes = 4, writeError = { SecurityException("revoked storage") }))
    same(l.run(), "failed", "write: removed")
    same(l.revokedDuring, "dispatched", "write: Cancel during cleanup")
    val o = Legacy(FakeTarget(openError = SecurityException("no access")))
    same(o.run(), "failed", "open: the empty file is removed")
    same(o.revokedDuring, "dispatched", "open: the file existed")
    val d = Legacy(FakeTarget(acceptBytes = 4, deleteError = SecurityException("no delete")))
    same(d.run(), "uncertain", "cleanup throws: may remain")
    same(d.journal, true, "journal kept")
  }
  scenario("the rest fails after the handoff: removed means failed, otherwise uncertain") {
    val l = Legacy(FakeTarget(acceptBytes = 50))
    same(l.run(), "failed", "removed")
    val k = Legacy(FakeTarget(acceptBytes = 50, writeError = { SecurityException("gone") }, deleteFails = true))
    same(k.run(), "uncertain", "kept")
    same(k.journal, true, "journal kept")
  }
  scenario("a complete picture is never removed: close or sync errors leave it, and say so") {
    val c = Legacy(FakeTarget(closeError = IOException("close")))
    same(c.run(), "saved", "close error after a complete, synced write")
    check(!c.target.deleted, "kept")
    val s = Legacy(FakeTarget(syncError = IOException("sync")))
    same(s.run(), "uncertain", "unconfirmed on disk")
    check(!s.target.deleted, "kept")
    same(s.journal, true, "the next start keeps and indexes it")
  }
  scenario("controls: Cancel before the gate creates nothing; a clean save is saved; a missed scan is uncertain") {
    val r = Legacy(FakeTarget())
    same(r.h.gate.revoke(r.id), "revoked", "Cancel first")
    same(r.run(), "revoked", "gate closed")
    check(!r.target.created, "nothing created")
    same(r.journal, false, "journal discarded")
    val ok = Legacy(FakeTarget())
    same(ok.run(), "saved", "saved")
    same(ok.target.bytes, 100, "every byte")
    same(ok.journal, false, "journal done")
    val late = Legacy(FakeTarget(), scan = false)
    same(late.run(), "uncertain", "not indexed")
  }
  scenario("an existing name is never written or removed") {
    val l = Legacy(FakeTarget())
    val target = object : LegacyTarget by l.target { override fun create() = false }
    same(publishLegacy(l.h.gate, l.approval, ByteArray(10), target, 4, { l.journal = false }, { true }), "failed", "not ours")
    same(l.target.bytes, 0, "untouched")
  }
  scenario("a pause before the gate closes it") {
    val l = Legacy(FakeTarget())
    l.h.gate.hostPaused()
    same(l.run(), "revoked", "closed")
    check(!l.target.created, "nothing created")
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Review-141 "Five review cases at 9803a39" and the added standards evidence.

private fun reviewCases() {
  scenario("case 1: created after resume, before the activity's window had focus; the dialog owns focus at open: adopted by lifecycle") {
    // Expo creates the module after the host resumed, so neither OnActivityEntersForeground nor a focused window is
    // seen. The sheet's dialog takes focus first; the activity's own window never has it while the sheet shows.
    val h = Harness()
    same(h.gate.host, PhotoGate.Host.UNKNOWN, "nothing observed")
    check(h.watch(), "the dialog's window is watched and focused")
    val opened = h.gate.open(PhotoBinding.from(h.raw)!!, onWatchedView = true, viewFocused = true, activityIsHost = false,
      activityResumed = true, viewInActivity = true)
    check(opened != null && opened.second, "adopted from the RESUMED lifecycle and the exact owned view")
    same(h.gate.host, PhotoGate.Host.RESUMED, "host now known")
  }
  scenario("JS reload under the 1.x keepsake Modal: the activity never regains window focus, yet open adopts; a pause still wins") {
    val h = Harness()
    // OnCreate's delayed adoption: the activity's lifecycle says RESUMED (its window focus is irrelevant).
    same(h.gate.hostResumed(adopt = true), true, "adopted at start from the lifecycle")
    check(h.watch(), "watched")
    check(h.open(activityIsHost = true) != null, "opens without the activity's window focus")
    val p = Harness()
    p.gate.hostPaused()
    same(p.gate.hostResumed(adopt = true), false, "a known pause is never overridden at start")
    p.watch()
    same(p.open(activityIsHost = false, activityResumed = true, viewInActivity = true), null, "nor at open")
    same(p.gate.host, PhotoGate.Host.PAUSED, "still paused")
  }
  scenario("watch registered before attachment to an already-focused dialog: the first shade is an interruption") {
    val h = Harness()
    h.gate.hostResumed()
    // Not attached yet: no window, so no focus. Android sends no focus change when it attaches to a focused window.
    same(h.watch(focused = false), false, "not ready")
    h.gate.viewAttached(h.order, hasFocus = true)
    // The shade comes down before JavaScript's next watch call.
    h.blur()
    same(h.reported, listOf("flow-1"), "the first shade ends the flow")
    same(h.reasons, listOf("focus"), "as a focus loss")
    same(h.gate.watch("flow-1", h.order, true, sameView = true), false, "the ended flow never becomes ready")
    same(h.open(), null, "no approval")
  }
  scenario("case 2: the shade before the watch attaches leaves the question unready until focus returns, then counts") {
    val h = Harness()
    h.gate.hostResumed()
    same(h.watch(focused = false), false, "shade down while the watch attaches: not actionable")
    same(h.gate.watch("flow-1", h.order, false, sameView = true), false, "retries stay unready while the shade is down")
    h.focus()
    same(h.gate.watch("flow-1", h.order, true, sameView = true), true, "ready once the sheet has focus")
    h.blur()
    same(h.reported, listOf("flow-1"), "a shade after that ends it")
  }
  scenario("interruption reasons: focus, pause, stop, expiry and replacement are told apart") {
    val f = Harness(); f.gate.hostResumed(); f.watch(); f.blur()
    val p = Harness(); p.gate.hostResumed(); p.watch(); p.gate.hostPaused()
    val s = Harness(); s.gate.hostResumed(); s.watch(); s.gate.hostStopped()
    val e = Harness(); e.gate.hostResumed(); e.watch(); e.gate.watchExpired(e.order)
    val r = Harness(); r.gate.hostResumed(); r.watch(); r.gate.watch("flow-1", r.order, true, sameView = false)
    same(listOf(f, p, s, e, r).map { it.reasons }, listOf(listOf("focus"), listOf("paused"), listOf("stopped"), listOf("expired"), listOf("replaced")), "reasons")
  }
  scenario("case 2 at close: the flow ended in JavaScript (Cancel), the shade before dismissal is still reported once") {
    val h = Harness()
    val id = h.decided()
    same(h.gate.revoke(id), "revoked", "Cancel")
    h.blur()
    same(h.reasons, listOf("focus"), "reported for the focus return")
    h.gate.watchExpired(h.order)
    same(h.reasons, listOf("focus"), "once")
  }
  scenario("case 5: the journal stays until the scanner acknowledges, through a missed, null or throwing scan") {
    for (scan in listOf<() -> Boolean>({ false }, { throw IllegalStateException("scanner gone") })) {
      val l = Legacy(FakeTarget())
      same(publishLegacy(l.h.gate, l.approval, ByteArray(100), l.target, 10, { l.journal = false }, scan), "uncertain", "not indexed")
      same(l.journal, true, "journal kept for the next start")
      check(!l.target.deleted, "the complete picture stays")
    }
    val ok = Legacy(FakeTarget())
    same(ok.run(), "saved", "acknowledged")
    same(ok.journal, false, "journal dropped only after the acknowledgement")
  }
  scenario("case 5: recovery keeps the journal until a rescan is acknowledged, never copies, never removes complete art") {
    class Found(val present: Boolean, val size: Long, val deletes: Boolean = true) : RecoveredFile {
      var deleted = false
      var scans = 0
      override fun probe() = if (present && !deleted) expo.modules.tracebuddyactions.Found.Present(size) else expo.modules.tracebuddyactions.Found.Absent
      override fun delete(): Boolean { if (deletes) deleted = true; return deletes }
    }
    for (scan in listOf<() -> Boolean>({ false }, { throw IllegalStateException("stop") })) {
      val complete = Found(true, 100)
      var journal = true
      recoverLegacyJournal(100L, complete, { complete.scans++; scan() }, { journal = false })
      same(journal, true, "kept after an unacknowledged rescan")
      check(!complete.deleted, "complete art stays")
      same(complete.scans, 1, "one rescan, no copy")
    }
    val complete = Found(true, 100)
    var journal = true
    recoverLegacyJournal(100L, complete, { true }, { journal = false })
    same(journal, false, "dropped once indexed")
    val unreadable = Found(true, 7)
    journal = true
    recoverLegacyJournal(null, unreadable, { false }, { journal = false })
    check(!unreadable.deleted, "an unreadable journal never removes art")
    same(journal, true, "and stays")
    val partial = Found(true, 40)
    journal = true
    recoverLegacyJournal(100L, partial, { error("never scanned") }, { journal = false })
    check(partial.deleted, "an unfinished file is removed")
    same(journal, false, "then the journal goes")
    val stuck = Found(true, 40, deletes = false)
    journal = true
    recoverLegacyJournal(100L, stuck, { error("never scanned") }, { journal = false })
    same(journal, true, "a failed removal keeps the journal")
    val gone = Found(false, 0)
    journal = true
    recoverLegacyJournal(100L, gone, { error("never scanned") }, { journal = false })
    same(journal, false, "nothing left to do")
  }
}

fun main() {
  scenario("Clear all revokes native Photos publication and a queued share or print on the same gate") {
    val h = Harness()
    val approval = h.gate.beginSave(h.decided(), h.raw) ?: error("No Photos approval")
    val beforeClear = h.gate.transferEpoch()
    h.gate.cancelTransfers()
    same(h.gate.atGate(approval) { error("Canceled Photos publication reached the system") }, null, "late Photos")
    check(!h.gate.dispatchTransfer(beforeClear) { error("Canceled transfer reached the system") }, "old share/print epoch")
    var delivered = 0
    check(h.gate.dispatchTransfer(h.gate.transferEpoch()) { delivered += 1 }, "a fresh transfer can start")
    h.gate.cancelTransfers()
    same(delivered, 1, "a handoff that already crossed the gate stays delivered")
  }
  reviewCases()
  lifecycleCases()
  promptCases()
  watchCases()
  legacyCases()
  recoveryCases()
  photoSanitizerCases()
  for (name in results) println("  ok  $name")
  for (failure in failures) println("  FAIL  $failure")
  println("Android Photos gate (JVM): ${results.size} passed, ${failures.size} failed")
  if (failures.isNotEmpty()) kotlin.system.exitProcess(1)
}
