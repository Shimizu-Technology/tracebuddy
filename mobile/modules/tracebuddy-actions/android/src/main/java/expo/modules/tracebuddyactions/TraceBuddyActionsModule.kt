package expo.modules.tracebuddyactions

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Environment
import android.provider.MediaStore
import android.view.View
import android.view.ViewTreeObserver
import android.webkit.MimeTypeMap
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.tracebuddyactions.PhotoStorage.NAME_PREFIX
import expo.modules.tracebuddyactions.PhotoStorage.pendingState
import expo.modules.tracebuddyactions.PhotoStorage.readSource
import expo.modules.tracebuddyactions.PhotoStorage.removeLeftovers
import expo.modules.tracebuddyactions.PhotoStorage.scanned
import expo.modules.tracebuddyactions.PhotoStorage.writeJournal
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

// Grown-up approved actions that leave TraceBuddy, on Android. Today: one picture saved to Photos (DCIM, where
// expo-media-library put it before). The same rules as the iOS module (ios/TraceBuddyActionsModule.swift):
//
// - Approvals live only in memory, behind one lock. Each approval is bound to one item, revision, destination,
//   action, generation and flow; a call naming it with any other binding invalidates it.
// - revoke is synchronous: recorded under the lock before it returns to JavaScript. It reports "revoked" (nothing
//   reached shared storage) or "dispatched" (pixels were already handed to it).
// - Private until the handoff: the picture comes in memory (a data: URI from view-shot) or from a file in the app's
//   internal storage, never from app-specific external storage, which other apps with storage permission can read on
//   Android 9 and earlier. Decoding and writing run on this module's executor, never on the main thread.
// - Android 10+: the bytes go into a pending MediaStore entry, which only this app can see. The final gate, under the
//   lock, checks the approval, the live host and the decision window's focus, then clears IS_PENDING. An update that
//   throws or reports nothing is checked with MediaStore, and an entry that may be visible is never deleted.
// - Android 9 and earlier: nothing is written to shared storage before the gate. Under the lock the gate checks, then
//   creates the DCIM file and writes its first bytes: that is the handoff. The rest is written outside the lock. A
//   private journal (internal storage) names the file first, so a write cut short by a crash is removed at the next
//   start and a complete one is kept. Saved is reported only once the media scanner has indexed the file; otherwise
//   the result is uncertain, never a failure inviting a duplicate.
// - Only the live React host counts: OnActivityEntersForeground / Background, and onActivityStopped for that same
//   activity. An older activity's late stop is ignored. Nothing is assumed resumed until the host says so.
// - The sheet's own window is watched from the question on (watch). Once it has had focus, losing it (the
//   notification shade, another app's dialog) revokes and tells JavaScript to end that flow. Its first presentation
//   is not an interruption. The permission prompt this module showed for that flow is exempt for one interruption
//   only: once the host is resumed and focused again, the next one revokes, even if the answer is still on its way.
//   Stopping the host revokes everything.
class TraceBuddyActionsModule : Module() {
  private enum class Stage { ISSUED, DECIDED, AWAITING_ACCESS, RETURNING, PUBLISHING }

  private class Approval(val id: String, val binding: Binding) {
    var stage = Stage.ISSUED
    var accessPromise: Promise? = null
    // The prompt took the host away once (kept through that), and the host has since come back from it.
    var promptAway = false
    var promptReturned = false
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
  private var resumed = false
  private var surfaceFocused = false
  // A flow whose sheet window lost focus after it had it: never approved.
  private var interruptedFlow: String? = null

  // Main thread only.
  private var host: WeakReference<Activity>? = null
  private var surface: View? = null
  private var watchedFlow: String? = null
  private var watchedSeen = false
  private val focusListener = ViewTreeObserver.OnWindowFocusChangeListener { hasFocus -> surfaceFocusChanged(hasFocus) }

  private val main = Handler(Looper.getMainLooper())
  private val io: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "TraceBuddyActions") }
  private var application: Application? = null

  private val lifecycle = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityStopped(activity: Activity) {
      if (activity === host?.get()) interrupted(keepAwaitingAccess = false)
    }
    // Pause and resume come from the React host itself (OnActivityEntersBackground / Foreground).
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
  }

  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("TraceBuddyActions")

    Events("onSurfaceInterrupted")

    OnCreate {
      val app = context as? Application
      app?.registerActivityLifecycleCallbacks(lifecycle)
      application = app
      context?.let { ctx -> io.execute { removeLeftovers(ctx) } }
      // Created after the host already resumed: a host window that has focus is resumed. Otherwise wait for it.
      main.post { appContext.currentActivity?.let { if (it.hasWindowFocus()) hostResumed(it) } }
    }

    OnActivityEntersForeground {
      appContext.currentActivity?.let { hostResumed(it) }
    }

    OnActivityEntersBackground {
      interrupted(keepAwaitingAccess = true)
    }

    OnDestroy {
      application?.unregisterActivityLifecycleCallbacks(lifecycle)
      application = null
      revokeAll(keepAwaitingAccess = false)
      main.post { unwatch() }
      io.shutdown()
    }

    Function("isAvailable") { true }

    // The flow's sheet is showing: watch that view's own window. Focus loss counts only after it was focused once.
    AsyncFunction("watch") { flowId: String, surfaceTag: Int? ->
      val view = surfaceTag?.let { runCatching { appContext.findView<View>(it) }.getOrNull() } ?: return@AsyncFunction false
      watchView(view, flowId, view.hasWindowFocus())
      true
    }.runOnQueue(Queues.MAIN)

    // Issued after the right answer, for the decision window showing it. Only one flow can hold an approval.
    AsyncFunction("open") { raw: Map<String, Any?>, surfaceTag: Int? ->
      val binding = Binding.from(raw) ?: return@AsyncFunction null
      revokeAll(keepAwaitingAccess = false)
      // The decision window must be the focused one now, and this flow never interrupted; it stays watched.
      val window = focusedSurface(surfaceTag) ?: return@AsyncFunction null
      if (synchronized(lock) { interruptedFlow == binding.flowId }) return@AsyncFunction null
      // The live host: created while the sheet had focus, this module may not have one yet; take the current
      // activity then, so its stop revokes. Any other activity than the known host is refused.
      val activity = appContext.currentActivity ?: return@AsyncFunction null
      val known = host?.get()
      if (known == null) host = WeakReference(activity) else if (known !== activity) return@AsyncFunction null
      watchView(window, binding.flowId, true)
      val approval = Approval(UUID.randomUUID().toString(), binding)
      synchronized(lock) {
        dispatched.clear()
        // A focused window of this app means its host is resumed, even if this module was created after the resume.
        resumed = true
        surfaceFocused = true
        approvals[approval.id] = approval
      }
      approval.id
    }.runOnQueue(Queues.MAIN)

    // The explicit decision. It succeeds once.
    AsyncFunction("decide") { id: String, raw: Map<String, Any?> ->
      synchronized(lock) {
        val approval = valid(id, raw, Stage.ISSUED) ?: return@synchronized false
        // A decision while paused or unfocused counts for nothing, and the approval is spent.
        if (!active()) {
          approvals.remove(id)
          return@synchronized false
        }
        approval.stage = Stage.DECIDED
        true
      }
    }

    // Earlier access never stands in for the decision: this needs a decided approval first. From Android 10 adding
    // the app's own picture needs no permission; below it, only legacy write, asked here after the decision.
    AsyncFunction("requestAccess") { id: String, raw: Map<String, Any?>, promise: Promise ->
      val ctx = context
      val approval = synchronized(lock) {
        valid(id, raw, Stage.DECIDED)?.let { if (active()) it else { approvals.remove(id); null } }
      } ?: return@AsyncFunction promise.resolve("revoked")
      if (ctx == null) return@AsyncFunction promise.resolve(drop(approval, "denied"))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q || hasLegacyWrite(ctx)) return@AsyncFunction promise.resolve("granted")
      val permissions = appContext.permissions ?: return@AsyncFunction promise.resolve(drop(approval, "denied"))
      val waiting = synchronized(lock) {
        if (approvals[id] !== approval || approval.stage != Stage.DECIDED) return@synchronized false
        // Only this prompt may pause the host or take focus without revoking the approval.
        approval.stage = Stage.AWAITING_ACCESS
        approval.accessPromise = promise
        true
      }
      if (!waiting) return@AsyncFunction promise.resolve("revoked")
      try {
        permissions.askForPermissions({ result ->
          accessAnswered(approval, result[Manifest.permission.WRITE_EXTERNAL_STORAGE]?.status == PermissionsStatus.GRANTED)
        }, Manifest.permission.WRITE_EXTERNAL_STORAGE)
      } catch (error: Exception) {
        // The prompt never showed (no activity, or another request in progress). Whoever still holds the promise
        // answers it, once; the approval is gone, so a late answer revives nothing.
        val pending = synchronized(lock) {
          if (approvals[id] === approval && approval.accessPromise === promise) {
            approvals.remove(id)
            approval.accessPromise = null
            promise
          } else null
        }
        pending?.resolve("revoked")
      }
    }.runOnQueue(Queues.MAIN)

    // Checked before any private export is staged.
    AsyncFunction("check") { id: String, raw: Map<String, Any?> ->
      synchronized(lock) { valid(id, raw, Stage.DECIDED) != null && active() }
    }

    // Decodes, writes and publishes on the module executor; nothing here touches files on the main thread.
    AsyncFunction("save") { id: String, raw: Map<String, Any?>, source: String, promise: Promise ->
      val approval = synchronized(lock) { valid(id, raw, Stage.DECIDED)?.also { it.stage = Stage.PUBLISHING } }
        ?: return@AsyncFunction promise.resolve("revoked")
      val ctx = context ?: return@AsyncFunction promise.resolve(drop(approval, "failed"))
      try {
        io.execute { promise.resolve(publish(ctx, approval, source)) }
      } catch (_: RejectedExecutionException) {
        // The module shut down between accepting Save and scheduling the read.
        promise.resolve(drop(approval, "revoked"))
      }
    }

    // Synchronous on the JavaScript thread: recorded before it returns. If the final gate is making the copy
    // visible right now, this waits for that one system call and then reports what actually happened.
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

  // Call with the lock held. A call naming this approval with another binding invalidates it, whatever its stage.
  private fun valid(id: String, raw: Map<String, Any?>, stage: Stage): Approval? {
    val approval = approvals[id] ?: return null
    if (Binding.from(raw) != approval.binding) {
      approvals.remove(id)
      // Resolving only posts to JavaScript; it never calls back into this module.
      approval.accessPromise?.resolve("revoked")
      approval.accessPromise = null
      return null
    }
    return if (approval.stage == stage) approval else null
  }

  // Call with the lock held: the live host is resumed and the decision window has focus.
  private fun active() = resumed && surfaceFocused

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
        // The prompt's one interruption (a pause and a focus loss together) is exempt; after the return, none is.
        if (keepAwaitingAccess && approval.stage == Stage.AWAITING_ACCESS && !approval.promptReturned) {
          approval.promptAway = true
          continue
        }
        iterator.remove()
        approval.accessPromise?.let { pending.add(it) }
        approval.accessPromise = null
      }
    }
    pending.forEach { it.resolve("revoked") }
  }

  // Main thread. Pause or stop of the live host: no save publishes until it is resumed (and focused) again.
  private fun interrupted(keepAwaitingAccess: Boolean) {
    synchronized(lock) { resumed = false }
    revokeAll(keepAwaitingAccess)
  }

  // Main thread. The React host resumed: it becomes the live host, and an older activity's late stop is ignored.
  private fun hostResumed(activity: Activity) {
    host = WeakReference(activity)
    val granted = synchronized(lock) {
      resumed = true
      promoteReturning()
    }
    granted.forEach { it.resolve("granted") }
  }

  // Main thread. The watched sheet window gained or lost focus (the notification shade, another app's dialog, the
  // prompt, or the sheet closing).
  private fun surfaceFocusChanged(hasFocus: Boolean) {
    if (!hasFocus) {
      val flow = watchedFlow
      val prompt = synchronized(lock) {
        surfaceFocused = false
        approvals.values.any { it.stage == Stage.AWAITING_ACCESS && !it.promptReturned && it.binding.flowId == flow }
      }
      revokeAll(keepAwaitingAccess = true)
      if (flow == null) return
      if (watchedSeen && !prompt) {
        synchronized(lock) { interruptedFlow = flow }
        sendEvent("onSurfaceInterrupted", mapOf("flowId" to flow))
      }
      return
    }
    watchedSeen = true
    val granted = synchronized(lock) {
      surfaceFocused = true
      promoteReturning()
    }
    granted.forEach { it.resolve("granted") }
  }

  // Call with the lock held. Back from the prompt: the host is resumed and its window focused. A grant that waited is
  // released, and a prompt still unanswered has used its one interruption.
  private fun promoteReturning(): List<Promise> {
    if (!active()) return emptyList()
    val ready = ArrayList<Promise>()
    for (approval in approvals.values) {
      if (approval.stage == Stage.AWAITING_ACCESS && approval.promptAway) approval.promptReturned = true
      if (approval.stage != Stage.RETURNING) continue
      approval.stage = Stage.DECIDED
      approval.accessPromise?.let { ready.add(it) }
      approval.accessPromise = null
    }
    return ready
  }

  // Main thread. The sheet's own view, named by JavaScript, if its window has focus. A missing or lost tag gives
  // nothing: no other window stands in for it.
  private fun focusedSurface(tag: Int?): View? {
    val tagged = tag?.let { runCatching { appContext.findView<View>(it) }.getOrNull() } ?: return null
    return if (tagged.hasWindowFocus()) tagged else null
  }

  // Main thread. Watches one sheet view's window for one flow at a time. A view not yet attached registers on its
  // floating observer, which Android merges into the window's when it attaches.
  private fun watchView(view: View, flowId: String, seen: Boolean) {
    if (surface !== view) {
      unwatch()
      surface = view
      view.viewTreeObserver.addOnWindowFocusChangeListener(focusListener)
    }
    if (watchedFlow != flowId) {
      watchedFlow = flowId
      watchedSeen = seen
    } else if (seen) watchedSeen = true
    synchronized(lock) {
      surfaceFocused = view.hasWindowFocus()
      if (interruptedFlow != flowId) interruptedFlow = null
    }
  }

  private fun unwatch() {
    surface?.viewTreeObserver?.let { if (it.isAlive) it.removeOnWindowFocusChangeListener(focusListener) }
    surface = null
    watchedFlow = null
    watchedSeen = false
  }

  // The permission prompt answered: a grant waits until the host is resumed and the window focused again.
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
        active() -> {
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

  // Call with the lock held: the final gate's check.
  private fun gateOpen(approval: Approval) =
    approvals[approval.id] === approval && approval.stage == Stage.PUBLISHING && active()

  // Module executor only.
  private fun publish(context: Context, approval: Approval, source: String): String {
    return try {
      // Retry removing owned leftovers first. The executor is serial, so none of them belongs to a running publish.
      removeLeftovers(context)
      // A Cancel recorded while this waited in the queue stops it before anything is decoded or written.
      if (!stillPublishing(approval)) return "revoked"
      val picture = readSource(context, source) ?: return drop(approval, "failed")
      if (!stillPublishing(approval)) return "revoked"
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasLegacyWrite(context)) return drop(approval, "denied")
      val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(picture.ext) ?: "image/png"
      val name = "$NAME_PREFIX${UUID.randomUUID()}.${picture.ext}"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) publishToMediaStore(context, approval, picture, name, mime)
      else publishLegacy(context, approval, picture, name, mime)
    } catch (error: Exception) {
      // Thrown before the gate: nothing reached shared storage. (Past the gate, each path returns its own outcome.)
      drop(approval, "failed")
    }
  }

  @SuppressLint("InlinedApi") // Called only from Android 10 (Q).
  private fun publishToMediaStore(context: Context, approval: Approval, picture: Picture, name: String, mime: String): String {
    val resolver = context.contentResolver
    val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, name)
      put(MediaStore.MediaColumns.MIME_TYPE, mime)
      put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DCIM)
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    var unpublished: Uri? = null
    try {
      val row = resolver.insert(collection, values) ?: return drop(approval, "failed")
      unpublished = row
      val output = resolver.openOutputStream(row, "w") ?: throw IOException("No output stream")
      output.use { it.write(picture.bytes) }
      // Final gate (MediaStore)
      val outcome = synchronized(lock) {
        if (!gateOpen(approval)) return@synchronized "revoked"
        approvals.remove(approval.id)
        val updated = runCatching {
          resolver.update(row, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        }.getOrNull()
        // Anything but a clear "1 row" (0, or a throw after the change applied) is checked with MediaStore.
        val pending = if (updated == 1) false else pendingState(resolver, row)
        when (pending) {
          false -> { dispatched.add(approval.id); "saved" }
          true -> "failed"
          // Can't tell: it may be visible, so it counts as handed over and is never deleted.
          null -> { dispatched.add(approval.id); "uncertain" }
        }
      }
      // End final gate (MediaStore)
      if (outcome == "saved" || outcome == "uncertain") unpublished = null
      return outcome
    } finally {
      // Only a row MediaStore confirms is still pending is deleted. One it can't confirm, or a failed delete, is left
      // for removeLeftovers, which also deletes only this app's pending rows.
      unpublished?.let { runCatching { if (pendingState(resolver, it) == true) resolver.delete(it, null, null) } }
    }
  }

  @Suppress("DEPRECATION")
  private fun publishLegacy(context: Context, approval: Approval, picture: Picture, name: String, mime: String): String {
    val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
    if (!folder.isDirectory && !folder.mkdirs()) return drop(approval, "failed")
    val target = File(folder, name)
    val pixels = picture.bytes
    val first = minOf(pixels.size, FIRST_CHUNK)
    // In internal storage, before the DCIM file can exist: its name and full length, so a write cut short by a crash
    // is provably this app's own unfinished file.
    val journal = writeJournal(context, name, pixels.size) ?: return drop(approval, "failed")
    var out: FileOutputStream? = null
    // Final gate (legacy)
    val gate = synchronized(lock) {
      if (!gateOpen(approval)) return@synchronized "revoked"
      approvals.remove(approval.id)
      // A name that already exists isn't this module's: never written to, never removed.
      if (!runCatching { target.createNewFile() }.getOrDefault(false)) return@synchronized "failed"
      try {
        val stream = FileOutputStream(target)
        out = stream
        stream.write(pixels, 0, first)
        stream.flush()
        // The first pixels are in shared storage: the handoff. A Cancel from here on is told "dispatched".
        dispatched.add(approval.id)
        "dispatched"
      } catch (error: IOException) {
        "unwritten"
      }
    }
    // End final gate (legacy)
    if (gate == "revoked" || gate == "failed") {
      journal.delete()
      return gate
    }
    val complete = gate == "dispatched" && runCatching {
      out!!.use { stream ->
        stream.write(pixels, first, pixels.size - first)
        stream.fd.sync()
      }
    }.isSuccess
    if (!complete) {
      runCatching { out?.close() }
      // This module created the file moments ago and it was never indexed: remove the unfinished picture.
      if (target.delete() || !target.exists()) {
        journal.delete()
        return "failed"
      }
      // The journal stays, so the next start removes it. Until then a partial file may be visible.
      synchronized(lock) { dispatched.add(approval.id) }
      return "uncertain"
    }
    // Complete: from here on it is the family's photo, never removed by this module.
    journal.delete()
    return if (scanned(context, target, mime)) "saved" else "uncertain"
  }
  // End legacy publication

  private fun hasLegacyWrite(context: Context) =
    context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED

  private companion object {
    const val FIRST_CHUNK = 64 * 1024
  }
}
