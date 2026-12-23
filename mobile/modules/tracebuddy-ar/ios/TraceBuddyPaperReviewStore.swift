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
  private static let cutoutQueue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.paper.cutout", qos: .userInitiated)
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
        job.ticket.deliver(job.frame.page(job.quad, maxSide: 900, ticket: job.ticket, opaque: true))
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
  func end(_ id: String) {
    core.end(id)
  }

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

  func loadExisting(_ id: String, uri: String?, view: UIView?) -> (width: Int, height: Int)? {
    guard core.mayCapture(id, from: .existing) else { return nil }
    let pixels: TraceBuddyPaperPixels?
    if let view, view.window != nil, view.bounds.width > 0, view.bounds.height > 0 {
      let side = 1200
      pixels = TraceBuddyPaperPixels.drawn(width: side, height: side) { context in
        context.translateBy(x: 0, y: CGFloat(side))
        context.scaleBy(x: CGFloat(side) / view.bounds.width, y: -CGFloat(side) / view.bounds.height)
        view.layer.render(in: context)
      }
    } else if let uri, let url = URL(string: uri) {
      pixels = TraceBuddyPaperPixels.existingPhoto(url)
    } else {
      pixels = nil
    }
    guard let pixels, deposit(id, from: .existing, pixels: pixels) else { return nil }
    return (pixels.width, pixels.height)
  }

  func inspectShadow(_ id: String, revision: Int, version: String, done: @escaping @Sendable (Bool?) -> Void) {
    guard let page = core.pageForInspection(id, revision: revision, version: version) else { return done(nil) }
    Self.cutoutQueue.async { done(page.hasPaperShadow()) }
  }

  func selectResult(_ id: String, revision: Int, cropVersion: String, result: Int, sensitivity: Int?) -> Bool {
    if let sensitivity, !(0...2).contains(sensitivity) { return false }
    guard core.selectResult(id, revision: revision, cropVersion: cropVersion, result: result, moving: sensitivity != nil) else { return false }
    if let sensitivity, let job = core.cutoutJob() {
      Self.cutoutQueue.async {
        let extraction = job.page.cutout(sensitivity: sensitivity, ticket: job.ticket, recovery: job.recovery)
        let issue: TraceBuddyCutoutIssue
        let origin: CGPoint
        switch extraction {
        case .ready(let picture):
          job.ticket.deliver(picture.pixels)
          issue = .empty
          origin = CGPoint(x: picture.left, y: picture.top)
        case .unavailable(let reason):
          job.ticket.deliver(nil)
          issue = reason
          origin = .zero
        }
        DispatchQueue.main.async {
          MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.core.extracted(job, issue: issue, origin: origin) }
        }
      }
    }
    return true
  }

  func editCutout(_ id: String, revision: Int, previous: Int, result: Int, values: [Int]) -> Bool {
    guard values.count == TraceBuddyCutoutTouchUp.editCount else { return false }
    let edits = values.compactMap(TraceBuddyCutoutTouchUp.Edit.init(rawValue:))
    guard edits.count == values.count,
          let job = core.editCutout(id, revision: revision, previous: previous, result: result) else { return false }
    if edits.allSatisfy({ $0 == .automatic }) {
      core.edited(job, issue: .empty, origin: job.origin, useBase: true)
      return true
    }
    Self.cutoutQueue.async {
      let issue: TraceBuddyCutoutIssue
      let origin: CGPoint
      switch TraceBuddyCutoutTouchUp.render(job, edits: edits) {
      case .ready(let picture):
        job.ticket.deliver(picture.pixels)
        origin = CGPoint(x: picture.left, y: picture.top)
        issue = .empty
      case .unavailable(let reason):
        job.ticket.deliver(nil)
        origin = .zero
        issue = reason
      }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          TraceBuddyPaperReviewStore.shared.core.edited(job, issue: issue, origin: origin, useBase: false)
        }
      }
    }
    return true
  }

  func resultPixels(_ id: String, revision: Int, version: String, moving: Bool) -> TraceBuddyPaperPixels? {
    core.resultPixels(id, revision: revision, version: version, moving: moving)
  }

  func approvePostcard(_ reference: TraceBuddyPostcardFile.Reference, revision: Int, version: String) -> Bool {
    core.approvePostcard(reference, revision: revision, version: version)
  }

  func canPublishPostcard(_ reference: TraceBuddyPostcardFile.Reference) -> Bool {
    UIApplication.shared.applicationState == .active && core.canPublishPostcard(reference)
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
  func present(_ view: TraceBuddyPaperReviewView, id: String, part: String, revision: Int, result: Int, visible: Bool) -> TraceBuddyPaperPresentation<TraceBuddyPaperPixels> {
    core.present(ObjectIdentifier(view), id: id, part: part, revision: revision, result: result, visible: visible)
  }

  func register(_ view: TraceBuddyPaperReviewView) { views.add(view) }
}
