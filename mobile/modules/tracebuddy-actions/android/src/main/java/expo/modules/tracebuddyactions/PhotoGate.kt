package expo.modules.tracebuddyactions

import java.util.UUID

// The approval state and every lifecycle decision of TraceBuddyActionsModule, in plain Kotlin (no Android types), so
// scripts/android-photo-gate runs these exact rules on a JVM. The module turns Android callbacks into these calls and
// keeps only views, activities and files. One lock (this object) guards everything here; promises are settled and
// interruptions reported only after it is released.
//
// - Host: unknown until the React host reports a resume or a pause. An observed pause or stop always wins over a window
//   that still looks focused. Only an unknown host may be adopted, from a current activity whose window has focus.
// - Watch: one sheet window at a time, named by JavaScript with an increasing order. An older order never replaces a
//   newer one. A flow is approved only while its own watch is live: never watched, replaced, expired (the view left its
//   window) or interrupted means no approval.
// - The permission prompt this module showed may take the app away once: a pause and a focus loss, in either order and
//   repeated, are that one interruption. Any sign of return (a resume or a focus gain) ends it, and the next pause or
//   focus loss revokes, whether or not the answer has arrived.
internal class PhotoGate<P : Any>(
  /** Called after the lock is released. */
  private val resolve: (P, String) -> Unit,
  /** Called after the lock is released: JavaScript ends this flow. */
  private val interrupted: (String) -> Unit,
  private val newId: () -> String = { UUID.randomUUID().toString() },
) {
  enum class Stage { ISSUED, DECIDED, AWAITING_ACCESS, RETURNING, PUBLISHING }
  enum class Host { UNKNOWN, RESUMED, PAUSED }
  enum class Prompt { HERE, AWAY, RETURNED }

  inner class Approval(val id: String, val binding: PhotoBinding) {
    var stage = Stage.ISSUED
      internal set
    internal var access: P? = null
    var prompt = Prompt.HERE
      internal set
  }

  private class Watch(val flowId: String, val order: Long, var seen: Boolean, var live: Boolean)

  private val approvals = HashMap<String, Approval>()
  private val dispatched = HashSet<String>()
  private val ended = LinkedHashSet<String>()
  var host = Host.UNKNOWN
    private set
  private var focused = false
  private var watch: Watch? = null

  // Everything to settle or report once the lock is released.
  private inner class Effects {
    val settle = ArrayList<Pair<P, String>>()
    var report: String? = null
  }

  private fun <T> locked(block: Effects.() -> T): T {
    val effects = Effects()
    val result = synchronized(this) { effects.block() }
    effects.settle.forEach { (promise, answer) -> resolve(promise, answer) }
    effects.report?.let(interrupted)
    return result
  }

  // Lock held.
  private fun active() = host == Host.RESUMED && focused && watch?.live == true

  private fun prompting(approval: Approval) = approval.stage == Stage.AWAITING_ACCESS || approval.stage == Stage.RETURNING

  private fun Effects.remove(approval: Approval, answer: String = "revoked") {
    if (approvals[approval.id] === approval) approvals.remove(approval.id)
    approval.access?.let { settle.add(it to answer) }
    approval.access = null
  }

  private fun endFlow(flowId: String) {
    ended.add(flowId)
    while (ended.size > 64) ended.remove(ended.first())
  }

  // An interruption: a pause, a focus loss, a stop or the watched view leaving. Keeps only an approval waiting on its
  // own prompt that hasn't come back from it yet; the watched flow, unless kept that way, is ended and reported.
  private fun Effects.interrupt(keepPrompt: Boolean, report: Boolean) {
    var kept: String? = null
    for (approval in approvals.values.toList()) {
      if (keepPrompt && prompting(approval) && approval.prompt != Prompt.RETURNED) {
        approval.prompt = Prompt.AWAY
        kept = approval.binding.flowId
        continue
      }
      remove(approval)
    }
    val flowId = watch?.flowId ?: return
    if (!report || flowId == kept || flowId in ended) return
    endFlow(flowId)
    this.report = flowId
  }

  // A sign of return from the prompt; then any grant that waited is released once fully back.
  private fun Effects.returned() {
    for (approval in approvals.values) if (prompting(approval) && approval.prompt == Prompt.AWAY) approval.prompt = Prompt.RETURNED
    if (!active()) return
    for (approval in approvals.values) {
      if (approval.stage != Stage.RETURNING) continue
      approval.stage = Stage.DECIDED
      approval.access?.let { settle.add(it to "granted") }
      approval.access = null
    }
  }

  /** The React host resumed. `adopt`: a late module start guessing from a focused window; only an unknown host. */
  fun hostResumed(adopt: Boolean = false): Boolean = locked {
    if (adopt && host != Host.UNKNOWN) return@locked false
    host = Host.RESUMED
    returned()
    true
  }

  fun hostPaused(): Unit = locked {
    host = Host.PAUSED
    interrupt(keepPrompt = true, report = true)
  }

  fun hostStopped(): Unit = locked {
    host = Host.PAUSED
    interrupt(keepPrompt = false, report = true)
  }

  /**
   * Watch the sheet's window for this flow. `order` increases with each new flow in JavaScript, so a late call for an
   * older flow changes nothing. `sameView`: the module already watches this view for this order. False: not watched.
   */
  fun watch(flowId: String, order: Long, focusedNow: Boolean, sameView: Boolean): Boolean = locked {
    val current = watch
    if (current != null && order < current.order) return@locked false
    if (current != null && order == current.order) {
      if (flowId != current.flowId || !current.live || flowId in ended) return@locked false
      if (sameView) {
        if (focusedNow) current.seen = true
        return@locked true
      }
      // Another view for the same flow: focus changes on the old one may have been missed.
      current.live = false
      focused = false
      interrupt(keepPrompt = false, report = true)
      return@locked false
    }
    if (flowId in ended) return@locked false
    watch = Watch(flowId, order, seen = focusedNow, live = true)
    focused = focusedNow
    true
  }

  /** The watched window gained or lost focus. Calls from an older watch are ignored. */
  fun focusChanged(order: Long, hasFocus: Boolean): Unit = locked {
    val current = watch
    if (current == null || current.order != order || !current.live) return@locked
    if (hasFocus) {
      current.seen = true
      focused = true
      returned()
    } else {
      focused = false
      // Its first presentation isn't an interruption: only a loss after it had focus ends the flow.
      interrupt(keepPrompt = true, report = current.seen)
    }
  }

  /** The watched view left its window: focus can no longer be watched, so nothing of this flow may go on. */
  fun watchExpired(order: Long): Unit = locked {
    val current = watch
    if (current == null || current.order != order || !current.live) return@locked
    current.live = false
    focused = false
    interrupt(keepPrompt = false, report = true)
  }

  /**
   * After the right answer, for the decision window. `onWatchedView`: the tag names the view this flow's live watch is
   * on, and `viewFocused`: its window has focus now. `activityIsHost`: the current activity is the known host.
   * `activityFocused`: the current activity's window has focus (only to adopt an unknown host). Returns the approval id
   * and whether the host was adopted.
   */
  fun open(binding: PhotoBinding, onWatchedView: Boolean, viewFocused: Boolean, activityIsHost: Boolean, activityFocused: Boolean): Pair<String, Boolean>? = locked {
    interrupt(keepPrompt = false, report = false)
    val current = watch ?: return@locked null
    if (current.flowId != binding.flowId || !current.live || binding.flowId in ended) return@locked null
    if (!onWatchedView || !viewFocused) return@locked null
    val adopted = when (host) {
      Host.PAUSED -> return@locked null
      Host.UNKNOWN -> if (activityFocused) true else return@locked null
      Host.RESUMED -> if (activityIsHost) false else return@locked null
    }
    host = Host.RESUMED
    focused = true
    current.seen = true
    dispatched.clear()
    val approval = Approval(newId(), binding)
    approvals[approval.id] = approval
    approval.id to adopted
  }

  // Lock held. A call naming this approval with another binding invalidates it, whatever its stage.
  private fun Effects.valid(id: String, raw: Map<String, Any?>, stage: Stage): Approval? {
    val approval = approvals[id] ?: return null
    if (PhotoBinding.from(raw) != approval.binding) {
      remove(approval)
      return null
    }
    return if (approval.stage == stage) approval else null
  }

  /** The explicit decision. While paused or unfocused it counts for nothing and spends the approval. */
  fun decide(id: String, raw: Map<String, Any?>): Boolean = locked {
    val approval = valid(id, raw, Stage.ISSUED) ?: return@locked false
    if (!active()) {
      remove(approval)
      return@locked false
    }
    approval.stage = Stage.DECIDED
    true
  }

  /** Before access is checked: a decided approval, while active. */
  fun beginAccess(id: String, raw: Map<String, Any?>): Approval? = locked {
    val approval = valid(id, raw, Stage.DECIDED) ?: return@locked null
    if (active()) approval else { remove(approval); null }
  }

  /** The module's own prompt is about to show for this approval. False: it was revoked meanwhile. */
  fun awaitAccess(approval: Approval, promise: P): Boolean = locked {
    if (approvals[approval.id] !== approval || approval.stage != Stage.DECIDED) return@locked false
    approval.stage = Stage.AWAITING_ACCESS
    approval.prompt = Prompt.HERE
    approval.access = promise
    true
  }

  /** The prompt never showed: whoever still holds the promise answers it once, and the approval is gone. */
  fun accessFailed(approval: Approval, promise: P): Unit = locked {
    if (approvals[approval.id] === approval && approval.access === promise) remove(approval)
  }

  /** The prompt answered. A grant waits until the host is resumed and the window focused again. */
  fun accessAnswered(approval: Approval, granted: Boolean): Unit = locked {
    val access = approval.access
    if (approvals[approval.id] !== approval || approval.stage != Stage.AWAITING_ACCESS || access == null) return@locked
    when {
      !granted -> remove(approval, "denied")
      active() -> {
        approval.stage = Stage.DECIDED
        approval.access = null
        settle.add(access to "granted")
      }
      else -> approval.stage = Stage.RETURNING
    }
  }

  /** Checked before any private export is staged. */
  fun check(id: String, raw: Map<String, Any?>): Boolean = locked { valid(id, raw, Stage.DECIDED) != null && active() }

  /** Save accepted: the approval is now publishing. */
  fun beginSave(id: String, raw: Map<String, Any?>): Approval? = locked {
    valid(id, raw, Stage.DECIDED)?.also { it.stage = Stage.PUBLISHING }
  }

  fun stillPublishing(approval: Approval): Boolean = locked { approvals[approval.id] === approval && approval.stage == Stage.PUBLISHING }

  /** Ends the approval (if still held) and returns `result`. */
  fun drop(approval: Approval, result: String): String = locked {
    if (approvals[approval.id] === approval) remove(approval)
    result
  }

  /**
   * The final gate. Under the lock revoke also takes: if the approval is still publishing and the app active, it is
   * consumed and `publish` runs before the lock is released. `publish` calls `exposed()` the moment anything may be in
   * shared storage, so a Cancel from then on is told "dispatched". Null: closed, nothing ran.
   */
  fun <T> atGate(approval: Approval, publish: (exposed: () -> Unit) -> T): T? = synchronized(this) {
    if (approvals[approval.id] !== approval || approval.stage != Stage.PUBLISHING || !active()) return@synchronized null
    approvals.remove(approval.id)
    publish { dispatched.add(approval.id) }
  }

  /** After the gate: something of this approval may be visible after all. */
  fun exposed(approval: Approval) = synchronized(this) { dispatched.add(approval.id) }

  /** Synchronous Cancel: "revoked" (nothing reached shared storage), "dispatched" (something may have), or "unknown". */
  fun revoke(id: String): String = locked {
    val approval = approvals[id]
    when {
      approval != null -> { remove(approval); "revoked" }
      id in dispatched -> "dispatched"
      else -> "unknown"
    }
  }

  /** Every approval, including one waiting on its prompt. */
  fun revokeAll(): Unit = locked { interrupt(keepPrompt = false, report = false) }

  fun stage(id: String): Stage? = synchronized(this) { approvals[id]?.stage }
}

internal data class PhotoBinding(
  val itemId: String,
  val revision: String,
  val destination: String,
  val action: String,
  val generation: Long,
  val flowId: String,
) {
  companion object {
    fun from(raw: Map<String, Any?>): PhotoBinding? {
      val itemId = raw["itemId"] as? String ?: return null
      val revision = raw["revision"] as? String ?: return null
      val destination = raw["destination"] as? String ?: return null
      val action = raw["action"] as? String ?: return null
      val generation = (raw["generation"] as? Number)?.toDouble() ?: return null
      val flowId = raw["flowId"] as? String ?: return null
      if (itemId.isEmpty() || revision.isEmpty() || flowId.isEmpty()) return null
      if (!(destination == "photos" && action == "save-picture")) return null
      if (generation % 1.0 != 0.0) return null
      return PhotoBinding(itemId, revision, destination, action, generation.toLong(), flowId)
    }
  }
}
