@preconcurrency import AVFoundation
import Foundation
import UIKit

/// The photo of a paper drawing and its page preview, held in memory for one grown-up review at a time (#128). The
/// main thread owns it. The rules live in TraceBuddyPaperReviewCore and TraceBuddyPaperVault (which wipes every bitmap
/// a request, crop or preview drops); this connects UIKit's lifecycle, the camera permission and the review views,
/// and makes each page preview on a queue of its own so the main thread (Retake, Cancel, resigning active) never
/// waits for it. Nothing is ever written to disk: the review is shown from these bitmaps alone.
@MainActor
final class TraceBuddyPaperReviewStore {
  static let shared = TraceBuddyPaperReviewStore()

  private static let cropQueue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.paper.crop", qos: .userInitiated)
  private let core: TraceBuddyPaperReviewCore<TraceBuddyPaperPixels>
  private let views = NSHashTable<TraceBuddyPaperReviewView>.weakObjects()
  private var observers: [NSObjectProtocol] = []

  /// The module's event sender, for a request that ended without JavaScript asking.
  var onEnded: (@MainActor (String, TraceBuddyPaperEnd) -> Void)? {
    get { core.onEnded }
    set { core.onEnded = newValue }
  }

  private init() {
    core = TraceBuddyPaperReviewCore(appActive: UIApplication.shared.applicationState == .active) { job, done in
      Self.cropQueue.async {
        // The page waits in the ticket, which a cancel wipes, until the core takes it on the main thread.
        job.ticket.deliver(job.frame.page(job.quad, ticket: job.ticket))
        DispatchQueue.main.async {
          MainActor.assumeIsolated { done() }
        }
      }
    }
    let views = self.views
    core.refresh = {
      for view in views.allObjects { view.refresh() }
    }
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.core.resignedActive() }
      },
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.core.becameActive() }
      },
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.core.enteredBackground() }
      },
    ]
  }

  /// A new request, or nil while the app isn't active. Synthetic input exists only in development builds.
  func begin(_ source: TraceBuddyPaperSource) -> String? {
    if source == .synthetic && !Self.syntheticAllowed { return nil }
    return core.begin(source)
  }

  /// Cancel, retake, source change, Finish and failure all end here: the photo, preview, a crop being made and a
  /// still in the camera's hands are all zeroed.
  func end(_ id: String) { core.end(id) }

  func isCurrent(_ id: String) -> Bool { core.isCurrent(id) }

  /// False from willResignActive until didBecomeActive.
  var appActive: Bool { core.appActive }

  /// Where the camera keeps this request's still between its two callbacks, or nil when no photo may be taken.
  func expectStill(_ id: String, from source: TraceBuddyPaperSource) -> TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>? {
    core.expectStill(id, from: source)
  }

  /// The camera's still, taken out of its pending holder here: the photo, or nil (revoked meanwhile, too late; zeroed).
  func deposit(_ id: String, from source: TraceBuddyPaperSource, still: TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>) -> TraceBuddyPaperPixels? {
    core.deposit(id, from: source, still: still)
  }

  /// The development test page. False: too late, and the pixels are already zeroed.
  func deposit(_ id: String, from source: TraceBuddyPaperSource, pixels: TraceBuddyPaperPixels) -> Bool {
    core.deposit(id, from: source, frame: pixels)
  }

  nonisolated static var syntheticAllowed: Bool {
    #if DEBUG
    return true
    #else
    return false
    #endif
  }

  /// The development builds' test page in place of the camera.
  func loadSynthetic(_ id: String) -> (width: Int, height: Int)? {
    #if DEBUG
    guard core.mayCapture(id, from: .synthetic), let pixels = TraceBuddyPaperPixels.synthetic(),
          deposit(id, from: .synthetic, pixels: pixels) else { return nil }
    return (pixels.width, pixels.height)
    #else
    return nil
    #endif
  }

  func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    core.setCrop(id, revision: revision, quad: quad)
  }

  func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad, preview: String) -> Bool {
    core.confirm(id, revision: revision, quad: quad, preview: preview)
  }

  /// The camera permission for this request. Its own prompt is the only interruption the request survives.
  func requestAccess(_ id: String, answer: @escaping @MainActor (String) -> Void) {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      return answer(core.isCurrent(id) && core.appActive ? "granted" : "revoked")
    case .notDetermined:
      guard core.beginPrompt(id) else { return answer("revoked") }
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            guard TraceBuddyPaperReviewStore.shared.core.promptAnswered(id) else { return answer("revoked") }
            answer(granted ? "granted" : "denied")
          }
        }
      }
    default:
      answer(core.isCurrent(id) ? "denied" : "revoked")
    }
  }

  // MARK: What the views draw

  /// What one review view draws and reports now (TraceBuddyPaperVault.present).
  func present(_ view: TraceBuddyPaperReviewView, id: String, part: String, revision: Int, visible: Bool) -> TraceBuddyPaperPresentation<TraceBuddyPaperPixels> {
    core.present(ObjectIdentifier(view), id: id, part: part, revision: revision, visible: visible)
  }

  func register(_ view: TraceBuddyPaperReviewView) { views.add(view) }
}
