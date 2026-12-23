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

    AsyncFunction("inspectPaperShadow") { (id: String, revision: Int, version: String, promise: Promise) in
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.inspectShadow(id, revision: revision, version: version) { shadow in
          DispatchQueue.main.async { promise.resolve(shadow) }
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("selectPaperResult") { [weak self] (id: String, revision: Int, cropVersion: String, result: Int, sensitivity: Int?) -> Bool in
      let selected = MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.selectResult(id, revision: revision, cropVersion: cropVersion, result: result, sensitivity: sensitivity)
      }
      if selected { self?.dropPrepared(id) }
      return selected
    }.runOnQueue(.main)

    AsyncFunction("editPaperCutout") { [weak self] (id: String, revision: Int, previous: Int, result: Int, edits: [Int]) -> Bool in
      let accepted = MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.editCutout(id, revision: revision, previous: previous, result: result, values: edits)
      }
      if accepted { self?.dropPrepared(id) }
      return accepted
    }.runOnQueue(.main)

    AsyncFunction("encodePostcard") { [weak self] (id: String, revision: Int, version: String) -> [String: String]? in
      self?.encode(id, revision: revision, version: version, kind: nil)
    }.runOnQueue(postcardQueue)

    AsyncFunction("encodeCutout") { [weak self] (id: String, revision: Int, version: String) -> [String: String]? in
      self?.encode(id, revision: revision, version: version, kind: .cutout)
    }.runOnQueue(postcardQueue)

    AsyncFunction("discardPaperResult") { [weak self] (id: String) in
      guard self?.preparedPostcard?.reference.id == id else { return }
      self?.preparedPostcard = nil
    }.runOnQueue(postcardQueue)

    AsyncFunction("readPostcardScene") { () throws -> String in
      try TraceBuddyPostcardFile.read(in: TraceBuddyPostcardFile.directory())
    }.runOnQueue(postcardQueue)

    AsyncFunction("readPostcardURL") { (id: String, checksum: String) throws -> String in
      let reference = TraceBuddyPostcardFile.Reference(id: id, checksum: checksum)
      return try TraceBuddyPostcardFile.artworkURL(reference, in: TraceBuddyPostcardFile.directory()).absoluteString
    }.runOnQueue(postcardQueue)

    AsyncFunction("readCutoutURL") { (id: String, checksum: String) throws -> String in
      let reference = TraceBuddyPostcardFile.Reference(id: id, checksum: checksum, kind: .cutout)
      return try TraceBuddyPostcardFile.artworkURL(reference, in: TraceBuddyPostcardFile.directory()).absoluteString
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
        self?.preparedPostcard = nil
      } else {
        prepared = nil
      }
      let outcome = try TraceBuddyPostcardFile.write(record, in: TraceBuddyPostcardFile.directory(), incoming: prepared, carried: carried, isCurrent: {
        guard let prepared else { return true }
        return DispatchQueue.main.sync {
          MainActor.assumeIsolated { TraceBuddyPaperReviewStore.shared.canPublishPostcard(prepared.reference) }
        }
      }, commit: { publish in
        guard let prepared else { try publish(); return true }
        // Revocation and the final rename are ordered on the same executor.
        return try DispatchQueue.main.sync {
          try MainActor.assumeIsolated {
            guard TraceBuddyPaperReviewStore.shared.canPublishPostcard(prepared.reference) else { return false }
            try publish()
            return true
          }
        }
      })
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
      Prop("resultRevision") { (view, value: Int?) in view.setResultRevision(value ?? 0) }
      Prop("alignToPage") { (view, value: Bool?) in view.setAlignToPage(value ?? false) }
      Prop("loupe") { (view, loupe: [String: Double]?) in view.setLoupe(TraceBuddyLoupeSpot(loupe)) }
    }
  }

  // The lossless encoding is made only after the final gesture, from the
  // matching visible preview. The queue keeps it out of JavaScript and off disk.
  private func encode(_ id: String, revision: Int, version: String, kind: TraceBuddyPostcardFile.Kind?) -> [String: String]? {
    guard let page = DispatchQueue.main.sync(execute: {
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.resultPixels(id, revision: revision, version: version, moving: kind == .cutout)
      }
    }), let png = page.postcardPNG() else { return nil }
    let prepared = TraceBuddyPostcardFile.Prepared(id: id, png: png, kind: kind)
    guard DispatchQueue.main.sync(execute: {
      MainActor.assumeIsolated {
        TraceBuddyPaperReviewStore.shared.approvePostcard(prepared.reference, revision: revision, version: version)
      }
    }) else { return nil }
    preparedPostcard = prepared
    var result = ["id": id, "checksum": prepared.reference.checksum]
    if let kind { result["kind"] = kind.rawValue }
    return result
  }

}
