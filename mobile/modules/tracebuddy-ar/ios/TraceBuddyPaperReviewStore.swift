@preconcurrency import AVFoundation
import Foundation
import UIKit

/// The photo of a paper drawing and its page preview, held in memory for one grown-up review at a time (#128). The
/// main thread owns it. The rules, and the wiping of every bitmap a request, crop or preview drops, live in
/// TraceBuddyPaperVault; this adds the app's lifecycle, tells the review views to redraw and tells JavaScript which
/// request ended by itself. Nothing is ever written to disk: the review is shown from these bitmaps alone.
@MainActor
final class TraceBuddyPaperReviewStore {
  static let shared = TraceBuddyPaperReviewStore()

  private var vault = TraceBuddyPaperVault<TraceBuddyPaperPixels>(appActive: UIApplication.shared.applicationState == .active)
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
    let (id, ended) = vault.begin(id: UUID().uuidString, source: source)
    if let ended { finishEnding(ended, reason: .replaced, notify: true) }
    return id
  }

  /// Cancel, retake, source change, Finish and failure all end here: the photo and preview are zeroed.
  func end(_ id: String) {
    if vault.end(id) { finishEnding(id, reason: .canceled, notify: false) }
  }

  func isCurrent(_ id: String) -> Bool { vault.isCurrent(id) }

  /// False from willResignActive until didBecomeActive.
  var appActive: Bool { vault.appActive }

  func mayCapture(_ id: String, from source: TraceBuddyPaperSource) -> Bool { vault.mayCapture(id, from: source) }

  /// The still for this request. False: too late, and the pixels are already zeroed.
  func deposit(_ id: String, from source: TraceBuddyPaperSource, pixels: TraceBuddyPaperPixels) -> Bool {
    guard vault.deposit(id, from: source, frame: pixels) else { return false }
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
    guard vault.mayCapture(id, from: .synthetic), let pixels = TraceBuddyPaperPixels.synthetic(),
          deposit(id, from: .synthetic, pixels: pixels) else { return nil }
    return (pixels.width, pixels.height)
    #else
    return nil
    #endif
  }

  func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard vault.setCrop(id, revision: revision, quad: quad) else { return false }
    refreshViews()
    return true
  }

  func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad, preview: String) -> Bool {
    vault.confirm(id, revision: revision, quad: quad, version: preview)
  }

  /// The camera permission for this request. Its own prompt is the only interruption the request survives.
  func requestAccess(_ id: String, answer: @escaping @MainActor (String) -> Void) {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      return answer(vault.isCurrent(id) && vault.appActive ? "granted" : "revoked")
    case .notDetermined:
      guard vault.beginPrompt(id) else { return answer("revoked") }
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async {
          MainActor.assumeIsolated {
            let store = TraceBuddyPaperReviewStore.shared
            guard store.vault.promptAnswered(id) else { return answer("revoked") }
            answer(granted ? "granted" : "denied")
          }
        }
      }
    default:
      answer(vault.isCurrent(id) ? "denied" : "revoked")
    }
  }

  // MARK: What the views draw

  func frame(_ id: String) -> TraceBuddyPaperPixels? { vault.frame(id) }

  /// The page-only preview of exactly this crop revision and its version ID, or nil (another revision, no request).
  func page(_ id: String, revision: Int) -> (pixels: TraceBuddyPaperPixels, version: String)? {
    vault.preview(id, revision: revision, version: { UUID().uuidString }, make: { frame, quad in frame.page(quad) })
  }

  /// A view drew `part` of this preview version on screen: the confirmation waits for all of them.
  func displayed(_ id: String, revision: Int, version: String, part: TraceBuddyPaperPart) {
    vault.displayed(id, revision: revision, version: version, part: part)
  }

  func hidden(_ id: String, part: TraceBuddyPaperPart) { vault.hidden(id, part: part) }

  func register(_ view: TraceBuddyPaperReviewView) { views.add(view) }

  // MARK: Ending

  /// The vault has already zeroed the request's bitmaps. The views let go of them now.
  private func finishEnding(_ id: String, reason: TraceBuddyPaperEnd, notify: Bool) {
    refreshViews()
    if notify { onEnded?(id, reason) }
  }

  private func refreshViews() {
    for view in views.allObjects { view.refresh() }
  }

  private func resignedActive() {
    // Hide every preview before the app switcher takes its snapshot, even during the camera prompt.
    let ended = vault.resignedActive()
    refreshViews()
    if let ended { onEnded?(ended, .interrupted) }
  }

  private func becameActive() {
    vault.becameActive()
    refreshViews()
  }

  private func enteredBackground() {
    let ended = vault.enteredBackground()
    refreshViews()
    if let ended { onEnded?(ended, .background) }
  }
}
