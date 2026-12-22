package expo.modules.tracebuddyactions

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Environment
import android.provider.MediaStore
import android.print.PrintAttributes
import android.print.PrintManager
import android.util.Base64
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import android.webkit.MimeTypeMap
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.core.content.FileProvider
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
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.UUID

// Grown-up approved actions that leave TraceBuddy, on Android. Today: one picture saved to Photos (DCIM, where
// expo-media-library put it before). The same rules as the iOS module (ios/TraceBuddyActionsModule.swift). Every
// approval and lifecycle decision is PhotoGate's (plain Kotlin, run on a JVM by scripts/android-photo-gate); this
// class turns Android callbacks into its calls and owns the views, activities and files.
//
// - Approvals live only in memory, behind the gate's lock. Each approval is bound to one item, revision, destination,
//   action, generation and flow; a call naming it with any other binding invalidates it.
// - revoke is synchronous: recorded under the lock before it returns to JavaScript. It reports "revoked" (nothing
//   reached shared storage) or "dispatched" (something may have).
// - Private until the handoff: the picture comes in memory (a data: URI from view-shot) or from a file in the app's
//   internal storage, never from app-specific external storage, which other apps with storage permission can read on
//   Android 9 and earlier. Decoding and writing run on this module's executor, never on the main thread.
// - Android 10+: the bytes go into a pending MediaStore entry, which only this app can see. The final gate, under the
//   lock, checks the approval, the live host and the decision window's focus, then clears IS_PENDING. An update that
//   throws or reports nothing is checked with MediaStore, and an entry that may be visible is never deleted.
// - Android 9 and earlier: see LegacyPublication.kt. Nothing is in shared storage before the gate; from the file's
//   creation a Cancel hears "dispatched", and only a file this module removed again is reported as a failure.
// - Only the live React host counts: OnActivityEntersForeground / Background, and onActivityStopped for that same
//   activity. An older activity's late stop is ignored. An observed pause wins over a window that looks focused.
//   Created after the host resumed (a late module start, a JavaScript reload), the host is unknown until adopted from
//   the current activity's own lifecycle state, never from its window's focus (a dialog may hold that throughout).
// - The sheet's own window is watched from the question on (watch), with an order JavaScript increases per flow. No
//   approval without that live watch. Losing focus after having it, the view leaving its window, or a pause ends the
//   flow (onSurfaceInterrupted). Only this module's permission prompt for that flow is exempt, for one interruption.
class TraceBuddyActionsModule : Module() {
  private val gate = PhotoGate<Promise>(
    resolve = { promise, answer -> promise.resolve(answer) },
    interrupted = { flowId, reason -> sendEvent("onSurfaceInterrupted", mapOf("flowId" to flowId, "reason" to reason)) },
  )

  // Main thread only.
  private var host: WeakReference<Activity>? = null
  private var surface: View? = null
  private var surfaceOrder = -1L
  private var focusListener: ViewTreeObserver.OnWindowFocusChangeListener? = null
  private var attachListener: View.OnAttachStateChangeListener? = null
  // The one wait for a Save button's window to have focus (focus return after the sheet closed), and its promise.
  private var focusWait: ButtonFocusWait? = null

  private val main = Handler(Looper.getMainLooper())
  private val io = PhotoWorker("TraceBuddyActions")
  private var application: Application? = null
  private var sharing: Promise? = null // Main thread only, until the chooser returns.
  private val shareRequestCode = 8525

  private val lifecycle = object : Application.ActivityLifecycleCallbacks {
    override fun onActivityStopped(activity: Activity) {
      if (activity === host?.get()) gate.hostStopped()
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
      context?.let { ctx -> io.submit { removeLeftovers(ctx) } }
      // Created after the host already resumed: adopt the current activity if its lifecycle is RESUMED, unless the
      // host was seen pausing or resuming meanwhile (then that observation stands). Its window's focus doesn't count:
      // a dialog (the 1.x keepsake after a JavaScript reload) can hold focus the whole time.
      main.post {
        val activity = appContext.currentActivity ?: return@post
        if (resumed(activity) && gate.hostResumed(adopt = true)) host = WeakReference(activity)
      }
    }

    OnActivityEntersForeground {
      appContext.currentActivity?.let {
        host = WeakReference(it)
        gate.hostResumed()
      }
    }

    OnActivityEntersBackground {
      gate.hostPaused()
    }

    OnDestroy {
      application?.unregisterActivityLifecycleCallbacks(lifecycle)
      application = null
      gate.cancelTransfers()
      main.post {
        unwatch()
        endFocusWait(false)
      }
      io.shutdown()
    }

    Function("isAvailable") { true }

    Function("transferEpoch") { gate.transferEpoch() }
    Function("cancelTransfers") { gate.cancelTransfers() }

    AsyncFunction("shareFile") { epoch: Int, source: String, mime: String, title: String, promise: Promise ->
      val activity = appContext.throwingActivity
      check(sharing == null) { "A share sheet is already open" }
      val file = localTransferFile(source)
      val uri = FileProvider.getUriForFile(activity, activity.packageName + ".SharingFileProvider", file)
      val intent = Intent(Intent.ACTION_SEND).apply {
        setTypeAndNormalize(mime)
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(intent, title)
      val started = gate.dispatchTransfer(epoch) {
        activity.startActivityForResult(chooser, shareRequestCode)
        sharing = promise
      }
      if (!started) promise.resolve(false)
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, (requestCode) ->
      if (requestCode == shareRequestCode) {
        sharing?.resolve(true)
        sharing = null
      }
    }

    // The spooler can read after PrintManager.print returns. Give it the PDF bytes so it owns its copy.
    AsyncFunction("printFile") { epoch: Int, source: String, promise: Promise ->
      val file = localTransferFile(source)
      val pdf = file.readBytes()
      main.post {
        try {
          val manager = appContext.throwingActivity.getSystemService(Context.PRINT_SERVICE) as PrintManager
          val attributes = PrintAttributes.Builder()
            .setMediaSize(PrintAttributes.MediaSize.UNKNOWN_PORTRAIT)
            .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
            .build()
          val started = gate.dispatchTransfer(epoch) { manager.print(file.name, WorksheetPrintDocument(file.name, pdf), attributes) }
          promise.resolve(started)
        } catch (error: Exception) {
          promise.reject("ERR_PRINT_FILE", error.message, error)
        }
      }
    }

    // The flow's sheet is showing: watch that view's own window. True: watched and ready (its window has had focus and
    // still has). False: not mounted or not focused yet (JavaScript asks again, and keeps the question unanswerable),
    // an older flow's late call, or a flow already ended; no answer for it can be approved.
    AsyncFunction("watch") { flowId: String, surfaceTag: Int?, order: Double ->
      val view = surfaceTag?.let { runCatching { appContext.findView<View>(it) }.getOrNull() } ?: return@AsyncFunction false
      val number = order.toLong()
      val same = surface === view && surfaceOrder == number
      gate.watch(flowId, number, view.hasWindowFocus(), same) { watchView(view, number) }
    }.runOnQueue(Queues.MAIN)

    // After the sheet closed: true once the Save button's own window has focus (at once if it has now). Android has no
    // Modal dismissal callback, so this, not a frame, says focus can go back there; a shade still down keeps it
    // waiting. A newer call answers an older one false. Changes nothing about any approval.
    AsyncFunction("whenFocused") { tag: Int, promise: Promise ->
      endFocusWait(false)
      val view = runCatching { appContext.findView<View>(tag) }.getOrNull()
      if (view == null || !view.isAttachedToWindow) return@AsyncFunction promise.resolve(false)
      if (view.hasWindowFocus()) return@AsyncFunction promise.resolve(true)
      focusWait = ButtonFocusWait(view, promise).also { it.start() }
    }.runOnQueue(Queues.MAIN)

    // Issued after the right answer, for the decision window showing it. Only one flow can hold an approval.
    AsyncFunction("open") { raw: Map<String, Any?>, surfaceTag: Int? ->
      val binding = PhotoBinding.from(raw) ?: return@AsyncFunction null
      val tagged = surfaceTag?.let { runCatching { appContext.findView<View>(it) }.getOrNull() }
      val activity = appContext.currentActivity
      val known = host?.get()
      val opened = gate.open(
        binding,
        onWatchedView = tagged != null && tagged === surface && tagged.isAttachedToWindow,
        viewFocused = tagged?.hasWindowFocus() == true,
        activityIsHost = activity != null && activity === known,
        activityResumed = resumed(activity),
        viewInActivity = tagged != null && activity != null && belongsTo(tagged, activity),
      ) ?: return@AsyncFunction null
      if (opened.second) host = WeakReference(activity)
      opened.first
    }.runOnQueue(Queues.MAIN)

    // The explicit decision. It succeeds once.
    AsyncFunction("decide") { id: String, raw: Map<String, Any?> -> gate.decide(id, raw) }

    // Earlier access never stands in for the decision: this needs a decided approval first. From Android 10 adding
    // the app's own picture needs no permission; below it, only legacy write, asked here after the decision.
    AsyncFunction("requestAccess") { id: String, raw: Map<String, Any?>, promise: Promise ->
      val ctx = context
      val approval = gate.beginAccess(id, raw) ?: return@AsyncFunction promise.resolve("revoked")
      if (ctx == null) return@AsyncFunction promise.resolve(gate.drop(approval, "denied"))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q || hasLegacyWrite(ctx)) return@AsyncFunction promise.resolve("granted")
      val permissions = appContext.permissions ?: return@AsyncFunction promise.resolve(gate.drop(approval, "denied"))
      // Only this prompt may pause the host or take focus without revoking the approval.
      if (!gate.awaitAccess(approval, promise)) return@AsyncFunction promise.resolve("revoked")
      try {
        permissions.askForPermissions({ result ->
          gate.accessAnswered(approval, result[Manifest.permission.WRITE_EXTERNAL_STORAGE]?.status == PermissionsStatus.GRANTED)
        }, Manifest.permission.WRITE_EXTERNAL_STORAGE)
      } catch (error: Exception) {
        // The prompt never showed (no activity, or another request in progress). Whoever still holds the promise
        // answers it, once; the approval is gone, so a late answer revives nothing.
        gate.accessFailed(approval, promise)
      }
    }.runOnQueue(Queues.MAIN)

    // Checked before any private export is staged.
    AsyncFunction("check") { id: String, raw: Map<String, Any?> -> gate.check(id, raw) }

    // Decodes, writes and publishes on the module executor; nothing here touches files on the main thread.
    AsyncFunction("save") { id: String, raw: Map<String, Any?>, source: String, promise: Promise ->
      val approval = gate.beginSave(id, raw) ?: return@AsyncFunction promise.resolve("revoked")
      val ctx = context ?: return@AsyncFunction promise.resolve(gate.drop(approval, "failed"))
      // Not scheduled: the module shut down between accepting Save and scheduling the read.
      if (!io.submit { promise.resolve(publish(ctx, approval, source)) }) promise.resolve(gate.drop(approval, "revoked"))
    }

    AsyncFunction("sanitizeImage") { sourceUri: String, destinationUri: String, maxSide: Int, quality: Double, promise: Promise ->
      val ctx = context ?: return@AsyncFunction promise.resolve(null)
      val submitted = io.submit {
        val result = runCatching {
          val raw = PhotoSanitizer.readLocalUriBytes(ctx, sourceUri) ?: return@runCatching null
          val clean = PhotoSanitizer.sanitize(raw, maxSide, quality) ?: return@runCatching null
          val targetUri = if (destinationUri.endsWith(".auto", ignoreCase = true)) {
            destinationUri.dropLast(5) + "." + clean.ext
          } else {
            destinationUri
          }
          if (!PhotoSanitizer.writeVerified(ctx, clean, targetUri)) return@runCatching null
          mapOf("uri" to targetUri, "width" to clean.width, "height" to clean.height, "ext" to clean.ext)
        }.getOrNull()
        promise.resolve(result)
      }
      if (!submitted) promise.resolve(null)
    }

    AsyncFunction("sanitizeImageToBase64") { sourceUri: String, maxSide: Int, quality: Double, promise: Promise ->
      val ctx = context ?: return@AsyncFunction promise.resolve(null)
      val submitted = io.submit {
        val result = runCatching {
          val raw = PhotoSanitizer.readLocalUriBytes(ctx, sourceUri) ?: return@runCatching null
          val clean = PhotoSanitizer.sanitize(raw, maxSide, quality) ?: return@runCatching null
          mapOf(
            "base64" to Base64.encodeToString(clean.bytes, Base64.NO_WRAP),
            "width" to clean.width,
            "height" to clean.height,
            "ext" to clean.ext,
          )
        }.getOrNull()
        promise.resolve(result)
      }
      if (!submitted) promise.resolve(null)
    }

    AsyncFunction("isCleanImageFile") { sourceUri: String, promise: Promise ->
      val ctx = context ?: return@AsyncFunction promise.resolve(false)
      val submitted = io.submit {
        val clean = runCatching {
          val raw = PhotoSanitizer.readLocalUriBytes(ctx, sourceUri)
          raw != null && PhotoSanitizerMath.isCleanJpegOrPng(raw)
        }.getOrDefault(false)
        promise.resolve(clean)
      }
      if (!submitted) promise.resolve(false)
    }

    AsyncFunction("replaceImageAtomically") { tempUri: String, destinationUri: String, promise: Promise ->
      val ctx = context ?: return@AsyncFunction promise.resolve(false)
      val submitted = io.submit {
        val replaced = runCatching {
          PhotoSanitizer.replaceVerifiedFile(ctx, tempUri, destinationUri)
        }.getOrDefault(false)
        promise.resolve(replaced)
      }
      if (!submitted) promise.resolve(false)
    }

    // Synchronous on the JavaScript thread: recorded before it returns. If the final gate is making the copy
    // visible right now, this waits for that one system call and then reports what actually happened.
    Function("revoke") { id: String -> gate.revoke(id) }
  }

  private fun localTransferFile(source: String): File {
    val uri = Uri.parse(source)
    require(uri.scheme == "file") { "Expected a local transfer file" }
    val file = File(requireNotNull(uri.path)).canonicalFile
    val cache = requireNotNull(context).cacheDir.canonicalFile
    require(file.path.startsWith(cache.path + File.separator) && file.isFile) { "Transfer file is outside the app cache" }
    return file
  }

  // Main thread. Watches one sheet view's window for one flow at a time; its callbacks carry their order, so an
  // older watch's late events change nothing. A view not yet attached registers on its floating observer, which
  // Android merges into the window's when it attaches. Leaving the window ends the watch for good.
  private fun watchView(view: View, order: Long) {
    unwatch()
    val focus = ViewTreeObserver.OnWindowFocusChangeListener { hasFocus -> gate.focusChanged(order, hasFocus) }
    val attach = object : View.OnAttachStateChangeListener {
      // No focus change arrives for a window that already had focus when the view attached: read it now.
      override fun onViewAttachedToWindow(v: View) = gate.viewAttached(order, v.hasWindowFocus())
      override fun onViewDetachedFromWindow(v: View) = gate.watchExpired(order)
    }
    view.viewTreeObserver.addOnWindowFocusChangeListener(focus)
    view.addOnAttachStateChangeListener(attach)
    surface = view
    surfaceOrder = order
    focusListener = focus
    attachListener = attach
  }

  private fun unwatch() {
    val view = surface
    focusListener?.let { listener -> view?.viewTreeObserver?.let { if (it.isAlive) it.removeOnWindowFocusChangeListener(listener) } }
    attachListener?.let { view?.removeOnAttachStateChangeListener(it) }
    surface = null
    surfaceOrder = -1L
    focusListener = null
    attachListener = null
  }

  // Main thread. After detach, view.viewTreeObserver can refer to a different tree.
  private inner class ButtonFocusWait(val view: View, val promise: Promise) :
    ViewTreeObserver.OnWindowFocusChangeListener, View.OnAttachStateChangeListener {
    val observer = view.viewTreeObserver

    fun start() {
      view.addOnAttachStateChangeListener(this)
      observer.addOnWindowFocusChangeListener(this)
    }

    override fun onWindowFocusChanged(focused: Boolean) {
      if (focused && focusWait === this) endFocusWait(view.isAttachedToWindow && view.hasWindowFocus())
    }

    override fun onViewDetachedFromWindow(v: View) {
      if (focusWait === this) endFocusWait(false)
    }

    override fun onViewAttachedToWindow(v: View) = Unit
  }

  private fun endFocusWait(focused: Boolean) {
    val wait = focusWait ?: return
    focusWait = null
    wait.view.removeOnAttachStateChangeListener(wait)
    if (wait.observer.isAlive) wait.observer.removeOnWindowFocusChangeListener(wait)
    wait.promise.resolve(focused)
  }

  // Module executor only.
  private fun publish(context: Context, approval: PhotoGate<Promise>.Approval, source: String): String {
    return try {
      // Retry removing owned leftovers first. The executor is serial, so none of them belongs to a running publish.
      removeLeftovers(context)
      // A Cancel recorded while this waited in the queue stops it before anything is decoded or written.
      if (!gate.stillPublishing(approval)) return "revoked"
      val picture = readSource(context, source) ?: return gate.drop(approval, "failed")
      if (!gate.stillPublishing(approval)) return "revoked"
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !hasLegacyWrite(context)) return gate.drop(approval, "denied")
      val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(picture.ext) ?: "image/png"
      val name = "$NAME_PREFIX${UUID.randomUUID()}.${picture.ext}"
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) publishToMediaStore(context, approval, picture, name, mime)
      else publishLegacyPicture(context, approval, picture, name, mime)
    } catch (error: Exception) {
      // Thrown before the gate: nothing reached shared storage. (Past the gate, each path returns its own outcome.)
      gate.drop(approval, "failed")
    }
  }

  @SuppressLint("InlinedApi") // Called only from Android 10 (Q).
  private fun publishToMediaStore(context: Context, approval: PhotoGate<Promise>.Approval, picture: Picture, name: String, mime: String): String {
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
      val row = resolver.insert(collection, values) ?: return gate.drop(approval, "failed")
      unpublished = row
      val output = resolver.openOutputStream(row, "w") ?: throw IOException("No output stream")
      output.use { it.write(picture.bytes) }
      // Final gate (MediaStore)
      val outcome = gate.atGate(approval) { exposed ->
        val updated = runCatching {
          resolver.update(row, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        }.getOrNull()
        // Anything but a clear "1 row" (0, or a throw after the change applied) is checked with MediaStore.
        val pending = if (updated == 1) false else pendingState(resolver, row)
        when (pending) {
          false -> { exposed(); "saved" }
          true -> "failed"
          // Can't tell: it may be visible, so it counts as handed over and is never deleted.
          null -> { exposed(); "uncertain" }
        }
      } ?: "revoked"
      // End final gate (MediaStore)
      if (outcome == "saved" || outcome == "uncertain") unpublished = null
      return outcome
    } finally {
      // Only a row MediaStore confirms is still pending is deleted. One it can't confirm, or a failed delete, is left
      // for removeLeftovers, which also deletes only this app's pending rows.
      unpublished?.let { runCatching { if (pendingState(resolver, it) == true) resolver.delete(it, null, null) } }
    }
  }

  // Android 9 and earlier: the decisions are LegacyPublication.kt's; this supplies the DCIM file and the journal.
  @Suppress("DEPRECATION")
  private fun publishLegacyPicture(context: Context, approval: PhotoGate<Promise>.Approval, picture: Picture, name: String, mime: String): String {
    val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
    if (!folder.isDirectory && !folder.mkdirs()) return gate.drop(approval, "failed")
    val target = File(folder, name)
    // In internal storage, before the DCIM file can exist: its name and full length, so a write cut short by a crash
    // is provably this app's own unfinished file.
    val journal = writeJournal(context, name, picture.bytes.size) ?: return gate.drop(approval, "failed")
    return publishLegacy(gate, approval, picture.bytes, FileLegacyTarget(target), FIRST_CHUNK, { journal.delete() }, { scanned(context, target, mime) })
  }

  // Main thread. The activity's own lifecycle: proof of a resume this module started too late to observe.
  private fun resumed(activity: Activity?) =
    (activity as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == true

  // Main thread. The view's window is the activity's own or one of its dialogs: an application window added through
  // the activity's window manager carries the activity's token.
  private fun belongsTo(view: View, activity: Activity): Boolean {
    if (!view.isAttachedToWindow) return false
    val token = activity.window?.attributes?.token ?: return false
    val root = view.rootView.layoutParams as? WindowManager.LayoutParams ?: return false
    return root.token === token
  }

  private fun hasLegacyWrite(context: Context) =
    context.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED

  private companion object {
    const val FIRST_CHUNK = 64 * 1024
  }
}
