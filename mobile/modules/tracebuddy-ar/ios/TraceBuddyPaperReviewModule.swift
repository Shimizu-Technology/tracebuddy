import ExpoModulesCore
import UIKit

/// The grown-up paper review's requests and its review view (#128). Every value returned or sent from here is built by
/// TraceBuddyPaperBridge: a request ID, numbers, a state word or a yes or no. The photo itself is taken by the
/// ordinary camera view (TraceBuddyCameraView.capturePaper) straight into TraceBuddyPaperReviewStore.
public final class TraceBuddyPaperReviewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TraceBuddyPaperReview")

    Events("onPaperReviewEnded")

    OnCreate {
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          TraceBuddyPaperReviewStore.shared.onEnded = { id, reason in
            self?.sendEvent("onPaperReviewEnded", TraceBuddyPaperBridge.ended(id: id, reason: reason))
          }
        }
      }
    }

    Function("isAvailable") { true }

    // Development builds can review a drawn test page in memory instead of a photo (the Simulator has no camera).
    Function("syntheticAllowed") { TraceBuddyPaperReviewStore.syntheticAllowed }

    AsyncFunction("begin") { (source: String) -> String? in
      guard let source = TraceBuddyPaperSource(rawValue: source) else { return nil }
      return MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.begin(source) }
    }.runOnQueue(.main)

    AsyncFunction("end") { (id: String) in
      MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.end(id) }
    }.runOnQueue(.main)

    AsyncFunction("requestAccess") { (id: String, promise: Promise) in
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.requestAccess(id) { answer in promise.resolve(answer) }
      }
    }.runOnQueue(.main)

    AsyncFunction("loadSynthetic") { (id: String) -> [String: Any]? in
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.loadSynthetic(id).map { TraceBuddyPaperBridge.capture(id: id, width: $0.width, height: $0.height) }
      }
    }.runOnQueue(.main)

    AsyncFunction("loadExisting") { [weak self] (id: String, uri: String?, tag: Int?) -> [String: Any]? in
      MainActor.assumeIsolated {
        let view = tag.flatMap { self?.appContext?.findView(withTag: $0, ofType: UIView.self) }
        return TraceBuddyPaperReviewStore.shared.loadExisting(id, uri: uri, view: view).map {
          TraceBuddyPaperBridge.capture(id: id, width: $0.width, height: $0.height)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("encodePostcard") { (id: String, revision: Int, version: String) -> String? in
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.encodePostcard(id, revision: revision, version: version)
      }
    }.runOnQueue(.main)

    AsyncFunction("readPostcardScene") { () throws -> String in
      try TraceBuddyPostcardFile.read(in: TraceBuddyPostcardFile.directory())
    }.runOnQueue(.main)

    AsyncFunction("writePostcardScene") { (record: String, requestId: String?) throws -> Bool in
      try MainActor.assumeIsolated {
        if let requestId {
          let review = TraceBuddyPaperReviewStore.shared
          guard review.canPublishPostcard(requestId) else { return false }
        }
        try TraceBuddyPostcardFile.write(record, in: TraceBuddyPostcardFile.directory())
        return true
      }
    }.runOnQueue(.main)

    AsyncFunction("setCrop") { (id: String, revision: Int, values: [Double]) -> Bool in
      guard let quad = TraceBuddyPaperQuad(values) else { return false }
      return MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.setCrop(id, revision: revision, quad: quad) }
    }.runOnQueue(.main)

    // Only for the preview version that the page and all four edges are drawing now (TraceBuddyPaperVault.confirm).
    AsyncFunction("confirmCrop") { (id: String, revision: Int, values: [Double], preview: String) -> Bool in
      guard let quad = TraceBuddyPaperQuad(values) else { return false }
      return MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.confirm(id, revision: revision, quad: quad, preview: preview) }
    }.runOnQueue(.main)

    View(TraceBuddyPaperReviewView.self) {
      Events("onReviewState", "onImageFrame")
      Prop("requestId") { (view, id: String?) in view.setRequestId(id ?? "") }
      Prop("part") { (view, part: String?) in view.setPart(part ?? "frame") }
      Prop("revision") { (view, revision: Int?) in view.setRevision(revision ?? 0) }
      Prop("loupe") { (view, loupe: [String: Double]?) in view.setLoupe(TraceBuddyLoupeSpot(loupe)) }
    }
  }
}
