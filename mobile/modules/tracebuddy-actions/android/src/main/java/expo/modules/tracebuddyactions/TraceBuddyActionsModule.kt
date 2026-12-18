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
import android.os.Handler
import android.os.Looper
import android.os.Environment
import android.provider.MediaStore
import android.view.View
import android.view.ViewTreeObserver
import android.view.inspector.WindowInspector
import android.webkit.MimeTypeMap
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

// Grown-up approved actions that leave TraceBuddy, on Android. Today: one picture saved to Photos (DCIM, where
// expo-media-library put it before). The same rules as the iOS module (ios/TraceBuddyActionsModule.swift):
//
// - Approvals live only in memory, behind one lock. Each approval is bound to one item, revision, destination,
//   action, generation and flow; a call naming it with any other binding invalidates it.
// - revoke is synchronous: recorded under the lock before it returns to JavaScript. It reports "revoked" (nothing
//   will be published) or "dispatched" (the picture is already visible in Photos).
// - The picture is copied on this module's own executor into a private copy first: a pending MediaStore entry that no
//   other app or gallery shows (Android 10+), or a file in this app's own storage, never media-scanned (Android 9
//   and earlier). No file copy happens under the lock or on the main thread.
// - The final gate is one decision under the lock: check the approval, the live host and the decision window's
//   focus, make the copy visible (clear IS_PENDING, or one atomic rename into DCIM), and record the outcome. A revoke,
//   pause or focus loss either lands before it (nothing is visible, and the copy is deleted) or waits for that one
//   system call and then learns the real outcome. A failed publication is never reported as dispatched or saved.
// - Only the live React host counts: OnActivityEntersForeground / Background, and onActivityStopped for that same
//   activity. An older activity's late stop is ignored. Nothing is assumed resumed until the host says so.
// - The decision window's focus is watched too, so the notification shade or another app's dialog revokes as on iOS.
//   Pausing or losing focus keeps only an approval waiting on the permission prompt this module showed; a grant that
//   answers before the host is resumed and focused waits for both. Stopping the host revokes everything.
// - Only files inside the app's own storage can be published. Owned leftovers (this app's pending entries and its
//   own staged files) are removed at start and again before each publish, so a failed delete is retried.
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
  private var resumed = false
  private var surfaceFocused = false

  // Main thread only.
  private var host: WeakReference<Activity>? = null
  private var surface: View? = null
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
      main.post { watch(null) }
      io.shutdown()
    }

    Function("isAvailable") { true }

    // Issued after the right answer, for the decision window showing it. Only one flow can hold an approval.
    AsyncFunction("open") { raw: Map<String, Any?>, surfaceTag: Int? ->
      val binding = Binding.from(raw) ?: return@AsyncFunction null
      revokeAll(keepAwaitingAccess = false)
      // The decision window must be the focused one now; its focus is then watched until the next open.
      val window = focusedSurface(surfaceTag) ?: return@AsyncFunction null
      watch(window)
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

    // Copies and publishes on the module executor; nothing here touches files on the main thread.
    AsyncFunction("save") { id: String, raw: Map<String, Any?>, fileUri: String, promise: Promise ->
      val approval = synchronized(lock) { valid(id, raw, Stage.DECIDED)?.also { it.stage = Stage.PUBLISHING } }
        ?: return@AsyncFunction promise.resolve("revoked")
      val ctx = context ?: return@AsyncFunction promise.resolve(drop(approval, "failed"))
      io.execute { promise.resolve(publish(ctx, approval, fileUri)) }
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
        if (keepAwaitingAccess && approval.stage == Stage.AWAITING_ACCESS) continue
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

  // Main thread. The decision window gained or lost focus (the notification shade, another app's dialog, the prompt).
  private fun surfaceFocusChanged(hasFocus: Boolean) {
    if (!hasFocus) {
      synchronized(lock) { surfaceFocused = false }
      revokeAll(keepAwaitingAccess = true)
      return
    }
    val granted = synchronized(lock) {
      surfaceFocused = true
      promoteReturning()
    }
    granted.forEach { it.resolve("granted") }
  }

  // Call with the lock held. A grant that waited for the host and its window to be back.
  private fun promoteReturning(): List<Promise> {
    if (!active()) return emptyList()
    val ready = ArrayList<Promise>()
    for (approval in approvals.values) {
      if (approval.stage != Stage.RETURNING) continue
      approval.stage = Stage.DECIDED
      approval.accessPromise?.let { ready.add(it) }
      approval.accessPromise = null
    }
    return ready
  }

  // Main thread. The window showing the decision: the one the JavaScript sheet names, or else the focused one.
  private fun focusedSurface(tag: Int?): View? {
    val tagged = tag?.let { runCatching { appContext.findView<View>(it) }.getOrNull()?.rootView }
    if (tagged != null && tagged.hasWindowFocus()) return tagged
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return WindowInspector.getGlobalWindowViews().firstOrNull { it.hasWindowFocus() }
    return null
  }

  // Main thread. Watches one decision window's focus at a time.
  private fun watch(window: View?) {
    if (surface === window) return
    surface?.viewTreeObserver?.let { if (it.isAlive) it.removeOnWindowFocusChangeListener(focusListener) }
    surface = window
    window?.viewTreeObserver?.addOnWindowFocusChangeListener(focusListener)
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
  private fun publish(context: Context, approval: Approval, fileUri: String): String {
    // Retry removing owned leftovers first. The executor is serial, so none of them belongs to a running publish.
    removeLeftovers(context)
    val source = ownedSource(context, fileUri) ?: return drop(approval, "failed")
    // A Cancel recorded while this waited in the queue stops it before any private copy exists.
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
    var unpublished: Uri? = null
    try {
      val row = resolver.insert(collection, values) ?: return drop(approval, "failed")
      unpublished = row
      val output = resolver.openOutputStream(row, "w") ?: throw IOException("No output stream")
      output.use { out -> FileInputStream(source).use { input -> input.copyTo(out) } }
      // Final gate (MediaStore)
      val outcome = synchronized(lock) {
        if (!gateOpen(approval)) return@synchronized "revoked"
        approvals.remove(approval.id)
        val visible = runCatching {
          resolver.update(row, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null) == 1
        }.getOrDefault(false)
        if (visible) dispatched.add(approval.id)
        if (visible) "saved" else "failed"
      }
      // End final gate (MediaStore)
      if (outcome == "saved") unpublished = null
      return outcome
    } finally {
      // A delete that fails here is retried before the next publish and at the next start.
      unpublished?.let { runCatching { resolver.delete(it, null, null) } }
    }
  }

  @Suppress("DEPRECATION")
  private fun publishLegacy(context: Context, approval: Approval, source: File, name: String, mime: String): String {
    val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
    if (!folder.isDirectory && !folder.mkdirs()) return drop(approval, "failed")
    // App-specific storage on the same volume as DCIM, so publication is one atomic rename.
    val staging = stagingFolder(context) ?: return drop(approval, "failed")
    val staged = File(staging, name)
    val target = File(folder, name)
    var leftover: File? = staged
    try {
      FileInputStream(source).use { input -> staged.outputStream().use { input.copyTo(it) } }
      // Final gate (legacy)
      val outcome = synchronized(lock) {
        if (!gateOpen(approval)) return@synchronized "revoked"
        approvals.remove(approval.id)
        val visible = staged.renameTo(target)
        if (visible) dispatched.add(approval.id)
        if (visible) "saved" else "failed"
      }
      // End final gate (legacy)
      if (outcome != "saved") return outcome
      leftover = null
      MediaScannerConnection.scanFile(context, arrayOf(target.path), arrayOf(mime), null)
      return "saved"
    } finally {
      // A delete that fails here is retried before the next publish and at the next start.
      leftover?.delete()
    }
  }

  // This app's own staging folder (Android 9 and earlier), never media-scanned. Null if storage isn't mounted.
  private fun stagingFolder(context: Context): File? {
    val staging = context.getExternalFilesDir(STAGING_FOLDER) ?: return null
    if (!staging.isDirectory && !staging.mkdirs()) return null
    runCatching { File(staging, ".nomedia").createNewFile() }
    return staging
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

  // Module executor only: removes what this app itself left unpublished (after a crash, or a failed delete): its own
  // pending MediaStore entries and its own staged files. It never touches shared files it can't prove it owns.
  @SuppressLint("InlinedApi")
  private fun removeLeftovers(context: Context) {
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
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        stagingFolder(context)?.listFiles { file -> file.name.startsWith(NAME_PREFIX) }?.forEach { it.delete() }
      }
    }
  }

  private companion object {
    const val NAME_PREFIX = "TraceBuddy-"
    const val STAGING_FOLDER = "TraceBuddyActions"
  }
}
