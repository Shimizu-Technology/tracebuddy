@preconcurrency import AVFoundation
import UIKit

/// Why the AR view can't have the camera right now.
enum TraceBuddyARCameraProblem {
  /// Camera permission was never asked: AR doesn't prompt. The camera screen asks for an intentional choice.
  case notAsked
  /// Camera permission is off.
  case denied
  /// The previous camera couldn't stop.
  case busy
  /// The switch from the camera screen was interrupted before AR started (TraceBuddyARAdmission).
  case expired

  var session: String { self == .notAsked ? "idle" : "failed" }
  var reason: String { self == .notAsked ? "none" : "unknown" }
  var message: String? {
    switch self {
    case .notAsked: return nil
    case .denied: return "Turn on Camera for TraceBuddy in Settings."
    case .busy: return "The camera is still busy. Go back and try again."
    case .expired: return "The switch was interrupted. Go back and try again."
    }
  }
}

/// What the AR view does when its camera grant changes. Placement and tracking stay in the view.
@MainActor
protocol TraceBuddyARCameraHost: AnyObject {
  var arSessionRunning: Bool { get }
  /// The grant arrived and permission allows it: run the session, resuming tracking if it was only paused.
  func arCameraStart(resume: Bool)
  /// Pause and detach the session. `announce` reports the interruption if it was running.
  func arCameraStop(announce: Bool)
  /// The app is going inactive: pause. A placement never survives it (the view voids it on restart).
  func arCameraPauseForBackground()
  func arCameraUnavailable(_ problem: TraceBuddyARCameraProblem)
}

/// The private AR view's grant from TraceBuddyCameraCoordinator. The AR session runs only while the view is
/// active, in a window and the app is active, and only under a grant this object still asked for. Every start
/// rechecks permission, and the first start of a switch from the camera screen admits its handoff intent
/// (TraceBuddyARAdmission); a release pauses and detaches the session before acknowledging.
@MainActor
final class TraceBuddyARCameraGrant: NSObject, TraceBuddyCameraClient, @unchecked Sendable {
  weak var host: TraceBuddyARCameraHost?
  /// Strong from a grant until its release is done, so a view that leaves still pauses its session before
  /// the coordinator hears that it stopped.
  private var grantedHost: TraceBuddyARCameraHost?
  private let coordinator = TraceBuddyCameraCoordinator.shared
  private var appActive = UIApplication.shared.applicationState == .active
  /// The view's `active` prop and window.
  private var viewWants = false
  private var requested: Int?
  private var granted: Int?
  private var resumeWithoutReset = false
  /// Why the view stopped asking; cleared when the view, the app or `active` changes.
  private var latch: String?
  private var admission = TraceBuddyARAdmission()

  var isGranted: Bool { granted != nil }

  override init() {
    super.init()
    TraceBuddyAppActivity.install()
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  /// The view's window or `active` prop changed. A new `active` value clears any latch; a window change clears
  /// only a preemption. Turning inactive or leaving the window stops the session.
  func viewChanged(active: Bool, appeared: Bool, activeChanged: Bool) {
    viewWants = active && appeared
    if activeChanged { latch = nil } else if latch == "preempted" { latch = nil }
    if activeChanged ? !active : !appeared {
      resumeWithoutReset = false
      host?.arCameraStop(announce: false)
    }
    reconcile()
  }

  /// The view's `handoffIntent` prop: a switch's intent, or 0 for an explicit route.
  func handoffChanged(_ intent: Int) {
    admission.setIntent(intent)
    reconcile()
  }

  private var wantsCamera: Bool { viewWants && appActive && latch == nil && admission.mayRequest }

  func reconcile() {
    if wantsCamera, requested == nil {
      requested = coordinator.request(self)
    } else if !wantsCamera, let generation = requested {
      requested = nil
      if granted == generation { host?.arCameraStop(announce: false) }
      granted = nil
      coordinator.relinquish(generation)
    }
  }

  @objc private func appWillResignActive() {
    appActive = false
    if host?.arSessionRunning == true { resumeWithoutReset = true }
    host?.arCameraPauseForBackground()
    reconcile()
  }

  @objc private func appDidBecomeActive() {
    appActive = true
    if latch == "preempted" || latch == "denied" { latch = nil }
    reconcile()
  }

  func cameraGranted(_ generation: Int) {
    guard requested == generation, wantsCamera else { return }
    // ARKit would ask for the camera itself: only an intentional, already allowed camera choice starts it.
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      break
    case .notDetermined:
      latch = "denied"
      host?.arCameraUnavailable(.notAsked)
      reconcile()
      return
    default:
      latch = "denied"
      host?.arCameraUnavailable(.denied)
      reconcile()
      return
    }
    // The switch that opened this screen must still stand, right here at the start: an interruption after
    // navigating ends it, and no later grant, foreground or window change revives it.
    guard admission.admit(TraceBuddyHandoffAuthority.shared) else {
      host?.arCameraUnavailable(.expired)
      reconcile()
      return
    }
    granted = generation
    grantedHost = host
    let resume = resumeWithoutReset
    resumeWithoutReset = false
    host?.arCameraStart(resume: resume)
  }

  func cameraReleaseRequested(_ generation: Int, done: @escaping @MainActor (Bool) -> Void) {
    // Another camera asked while this view still wanted it: don't take it straight back.
    if requested == generation {
      requested = nil
      latch = "preempted"
    }
    if granted == generation { granted = nil }
    // Pause and detach the session; frames still queued are dropped because the session no longer runs.
    (grantedHost ?? host)?.arCameraStop(announce: true)
    grantedHost = nil
    done(true)
  }

  func cameraBlocked() {
    guard let requested, coordinator.isWaiting(requested) else { return }
    host?.arCameraUnavailable(.busy)
  }
}
