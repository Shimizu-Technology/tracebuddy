@preconcurrency import AVFoundation
import Foundation
import UIKit

/// The photo of a paper drawing and its page previews, held in memory for one grown-up review at a time (#128).
/// The main thread owns it. The request rules live in TraceBuddyPaperRequestLedger; this erases the pixels of
/// whatever a request drops, tells the review views to let go of them, and tells JavaScript which request ended
/// by itself. Nothing is ever written to disk: the review is shown from these bitmaps alone.
@MainActor
final class TraceBuddyPaperReviewStore {
  static let shared = TraceBuddyPaperReviewStore()

  private var ledger = TraceBuddyPaperRequestLedger<TraceBuddyPaperPixels>(appActive: UIApplication.shared.applicationState == .active)
  /// The page drawn flat from the current crop revision, made when a view first asks for it.
  private var page: (id: String, revision: Int, pixels: TraceBuddyPaperPixels)?
  private let views = NSHashTable<TraceBuddyPaperReviewView>.weakObjects()
  private var observers: [NSObjectProtocol] = []
  /// The module's event sender, for a request that ended without JavaScript asking.
  var onEnded: ((String, TraceBuddyPaperEnd) -> Void)?

  private init() {
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.resignedActive() }
      },
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.becameActive() }
      },
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.enteredBackground() }
      },
    ]
  }

  /// A new request, or nil while the app isn't active. Synthetic input exists only in development builds.
  func begin(_ source: TraceBuddyPaperSource) -> String? {
    if source == .synthetic && !Self.syntheticAllowed { return nil }
    let (id, ended) = ledger.begin(id: UUID().uuidString, source: source)
    erase(ended, reason: .replaced, notify: true)
    return id
  }

  func end(_ id: String) {
    erase(ledger.end(id), reason: .canceled, notify: false)
  }

  func isCurrent(_ id: String) -> Bool { ledger.isCurrent(id) }

  /// False from willResignActive until didBecomeActive.
  var appActive: Bool { ledger.appActive }

  func mayCapture(_ id: String, from source: TraceBuddyPaperSource) -> Bool { ledger.mayCapture(id, from: source) }

  /// The still for this request. False: too late, and the pixels are already zeroed.
  func deposit(_ id: String, from source: TraceBuddyPaperSource, pixels: TraceBuddyPaperPixels) -> Bool {
    guard ledger.deposit(id, from: source, frame: pixels) else {
      pixels.wipe()
      return false
    }
    refreshViews()
    return true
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
    guard ledger.mayCapture(id, from: .synthetic), let pixels = TraceBuddyPaperPixels.synthetic(),
          deposit(id, from: .synthetic, pixels: pixels) else { return nil }
    return (pixels.width, pixels.height)
    #else
    return nil
    #endif
  }

  func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard ledger.setCrop(id, revision: revision, quad: quad) else { return false }
    dropPage()
    refreshViews()
    return true
  }

  func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    ledger.confirm(id, revision: revision, quad: quad)
  }

  /// The camera permission for this request. Its own prompt is the only interruption the request survives.
  func requestAccess(_ id: String, answer: @escaping @MainActor (String) -> Void) {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      return answer(ledger.isCurrent(id) && ledger.appActive ? "granted" : "revoked")
    case .notDetermined:
      guard ledger.beginPrompt(id) else { return answer("revoked") }
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            let store = TraceBuddyPaperReviewStore.shared
            guard store.ledger.promptAnswered(id) else { return answer("revoked") }
            answer(granted ? "granted" : "denied")
          }
        }
      }
    default:
      answer(ledger.isCurrent(id) ? "denied" : "revoked")
    }
  }

  // MARK: What the views draw

  func frame(_ id: String) -> TraceBuddyPaperPixels? { ledger.appActive ? ledger.frame(id) : nil }

  /// The page-only preview of exactly this crop revision, or nil (another revision, or no such request).
  func page(_ id: String, revision: Int) -> TraceBuddyPaperPixels? {
    guard ledger.appActive, let quad = ledger.quad(id, revision: revision), let frame = ledger.frame(id) else { return nil }
    if let page, page.id == id, page.revision == revision { return page.pixels }
    dropPage()
    guard let pixels = frame.page(quad) else { return nil }
    page = (id, revision, pixels)
    return pixels
  }

  func register(_ view: TraceBuddyPaperReviewView) { views.add(view) }

  // MARK: Ending

  private func dropPage() {
    page?.pixels.wipe()
    page = nil
  }

  private func erase(_ request: TraceBuddyPaperRequest<TraceBuddyPaperPixels>?, reason: TraceBuddyPaperEnd, notify: Bool) {
    guard let request else { return }
    // The views let go first (the ledger no longer names the request), then the bytes are zeroed.
    refreshViews()
    request.frame?.wipe()
    dropPage()
    if notify { onEnded?(request.id, reason) }
  }

  private func refreshViews() {
    for view in views.allObjects { view.refresh() }
  }

  private func resignedActive() {
    // Hide every preview before the app switcher takes its snapshot, even during the camera prompt.
    let ended = ledger.resignedActive()
    erase(ended, reason: .interrupted, notify: true)
    refreshViews()
  }

  private func becameActive() {
    ledger.becameActive()
    refreshViews()
  }

  private func enteredBackground() {
    erase(ledger.enteredBackground(), reason: .background, notify: true)
  }
}
