import ExpoModulesCore
import UIKit

/// Unapproved camera frames go straight into TraceBuddyPaperReviewStore from the ordinary camera view.
/// Review events return only IDs, geometry and state. Approved postcard files have a separate serial I/O queue.
public final class TraceBuddyPaperReviewModule: Module {
  private let postcardQueue = DispatchQueue(label: "TraceBuddy.postcard-files", qos: .userInitiated)
  // Only the file queue owns the encoded result, and only after the adult's
  // final gesture. The PNG never crosses into JavaScript.
  private var preparedPostcard: TraceBuddyPostcardFile.Prepared?

  private func dropPrepared(_ id: String) {
    postcardQueue.async { [weak self] in
      guard let self, self.preparedPostcard?.reference.id == id else { return }
      self.preparedPostcard = nil
    }
  }

  public func definition() -> ModuleDefinition {
    Name("TraceBuddyPaperReview")

    Events("onPaperReviewEnded")

    OnCreate {
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          TraceBuddyPaperReviewStore.shared.onEnded = { id, reason in
            self?.dropPrepared(id)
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

    AsyncFunction("end") { [weak self] (id: String) in
      MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.end(id) }
      self?.dropPrepared(id)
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

    AsyncFunction("encodePostcard") { [weak self] (id: String, revision: Int, version: String) -> [String: String]? in
      guard let self, let page = DispatchQueue.main.sync(execute: {
        MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.postcardPixels(id, revision: revision, version: version) }
      }), let png = page.postcardPNG() else { return nil }
      let prepared = TraceBuddyPostcardFile.Prepared(id: id, png: png)
      guard DispatchQueue.main.sync(execute: {
        MainActor.assumeIsolated {
          TraceBuddyPaperReviewStore.shared.approvePostcard(prepared.reference, revision: revision, version: version)
        }
      }) else { return nil }
      self.preparedPostcard = prepared
      return ["id": id, "checksum": prepared.reference.checksum]
    }.runOnQueue(postcardQueue)

    AsyncFunction("readPostcardScene") { () throws -> String in
      try TraceBuddyPostcardFile.read(in: TraceBuddyPostcardFile.directory())
    }.runOnQueue(postcardQueue)

    AsyncFunction("readPostcardURL") { (id: String, checksum: String) throws -> String in
      let reference = TraceBuddyPostcardFile.Reference(id: id, checksum: checksum)
      return try TraceBuddyPostcardFile.postcardURL(reference, in: TraceBuddyPostcardFile.directory()).absoluteString
    }.runOnQueue(postcardQueue)

    // Only a grown-up's removal deletes reef files, and only the exact entries it names, after every check (#248).
    AsyncFunction("removeReefFiles") { (request: String) throws in
      try TraceBuddyPostcardFile.remove(TraceBuddyPostcardFile.Removal(request), in: TraceBuddyPostcardFile.directory())
    }.runOnQueue(postcardQueue)

    AsyncFunction("writePostcardScene") { [weak self] (record: String, requestId: String?, carried: String?) throws -> String in
      let prepared: TraceBuddyPostcardFile.Prepared?
      if let requestId {
        guard let incoming = self?.preparedPostcard, incoming.reference.id == requestId else { return "revoked" }
        prepared = incoming
      } else {
        prepared = nil
      }
      let outcome = try TraceBuddyPostcardFile.write(record, in: TraceBuddyPostcardFile.directory(), incoming: prepared, carried: carried, isCurrent: {
        guard let prepared else { return true }
        return DispatchQueue.main.sync {
          MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.canPublishPostcard(prepared.reference) }
        }
      })
      if requestId != nil && outcome == .saved { self?.preparedPostcard = nil }
      return outcome.rawValue
    }.runOnQueue(postcardQueue)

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
