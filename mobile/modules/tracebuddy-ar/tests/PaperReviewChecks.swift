// The paper review's request ledger, vault, bitmaps and bridge payloads (#128), against the same orderings as
// scripts/reef-paper-check.ts, with real bitmaps for the crop and the wiping. Not part of the pod (the podspec only
// compiles ios/). `npm run check:paper-native` runs it on a Mac (scripts/paper-native-check.sh).
import CoreGraphics
import CoreVideo
import Foundation

/// Stands in for a photo: records whether it was erased.
private final class Frame: TraceBuddyWipeable {
  var wiped = false
  func wipe() { wiped = true }
}

private final class ResultBox: @unchecked Sendable {
  var page: TraceBuddyPaperPixels?
}

/// The last row a crop started.
private final class RowBox: @unchecked Sendable {
  private let lock = NSLock()
  private var seen = -1

  var last: Int { lock.withLock { seen } }

  func reached(_ row: Int) {
    lock.withLock { seen = row }
  }
}

@main
@MainActor
struct PaperReviewChecks {
  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
      exit(1)
    }
  }

  static let corners: [Double] = [0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9]
  static let moved: [Double] = [0.12, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9]

  static func main() {
    let quad = TraceBuddyPaperQuad(corners)!
    let other = TraceBuddyPaperQuad(moved)!

    // Corners must be clockwise, convex and inside the photo.
    expect(TraceBuddyPaperQuad([0.1, 0.1, 0.1, 0.9, 0.9, 0.9, 0.9, 0.1]) == nil, "anticlockwise corners are refused")
    expect(TraceBuddyPaperQuad([0.1, 0.1, 0.9, 0.1, 0.2, 0.2, 0.1, 0.9]) == nil, "a dented crop is refused")
    expect(TraceBuddyPaperQuad([0.1, 0.1, 1.2, 0.1, 0.9, 0.9, 0.1, 0.9]) == nil, "a corner off the photo is refused")
    expect(TraceBuddyPaperQuad([0.1, 0.1, .nan, 0.1, 0.9, 0.9, 0.1, 0.9]) == nil, "NaN is refused")

    // 1. One request: photo, crop, confirmation of exactly that crop.
    do {
      var ledger = TraceBuddyPaperRequestLedger<Frame>(appActive: true)
      let id = ledger.begin(id: "A", source: .camera).id
      expect(id == "A", "a request opens while active")
      expect(!ledger.mayCapture("A", from: .synthetic), "a request takes a photo only from its own source")
      let frame = Frame()
      expect(ledger.deposit("A", from: .camera, frame: frame), "the photo lands")
      expect(!ledger.deposit("A", from: .camera, frame: Frame()), "a second photo for the same request is refused")
      expect(!ledger.confirm("A", revision: 0, quad: quad), "nothing to confirm before a crop")
      expect(ledger.setCrop("A", revision: 1, quad: quad), "crop 1")
      expect(!ledger.setCrop("A", revision: 1, quad: other), "a crop revision can't be reused")
      expect(!ledger.confirm("A", revision: 1, quad: other), "a confirmation names the exact corners")
      expect(ledger.confirm("A", revision: 1, quad: quad), "the grown-up confirms crop 1")
      expect(ledger.confirmed("A") == 1, "crop 1 is confirmed")
      // Editing the crop clears the confirmation.
      expect(ledger.setCrop("A", revision: 2, quad: other), "crop 2")
      expect(ledger.confirmed("A") == nil, "a new crop clears the confirmation")
      expect(!ledger.confirm("A", revision: 1, quad: quad), "a late confirmation of crop 1 does nothing")
      expect(ledger.quad("A", revision: 1) == nil && ledger.quad("A", revision: 2) == other, "only the current revision has a preview")
      let ended = ledger.end("A")
      expect(ended?.frame === frame, "ending hands the photo back to be erased")
      expect(ledger.frame("A") == nil && !ledger.setCrop("A", revision: 3, quad: quad), "an ended request keeps nothing")
    }

    // 2. A new request ends the old one, and a late photo for the old one finds nothing.
    do {
      var ledger = TraceBuddyPaperRequestLedger<Frame>(appActive: true)
      _ = ledger.begin(id: "A", source: .camera)
      let (id, ended) = ledger.begin(id: "B", source: .camera)
      expect(id == "B" && ended?.id == "A", "a retake replaces the request")
      expect(!ledger.deposit("A", from: .camera, frame: Frame()), "a late photo for the old request is refused")
    }

    // 3. Inactive: only this request's own prompt, once. Background always ends it.
    do {
      var ledger = TraceBuddyPaperRequestLedger<Frame>(appActive: true)
      _ = ledger.begin(id: "A", source: .camera)
      expect(ledger.beginPrompt("A"), "the prompt is for A")
      expect(!ledger.mayCapture("A", from: .camera), "no photo while the prompt is up")
      expect(ledger.resignedActive() == nil, "the prompt's own interruption keeps A")
      ledger.becameActive()
      expect(ledger.resignedActive()?.id == "A", "a second interruption ends A")
      expect(!ledger.promptAnswered("A"), "the prompt's late answer finishes nothing")

      _ = ledger.begin(id: "B", source: .camera)
      expect(ledger.current == nil, "no request opens while inactive")
      ledger.becameActive()
      _ = ledger.begin(id: "B", source: .camera)
      expect(ledger.resignedActive()?.id == "B", "without a prompt, resigning active ends the request")
      ledger.becameActive()

      _ = ledger.begin(id: "C", source: .camera)
      expect(ledger.beginPrompt("C"), "prompt for C")
      expect(ledger.enteredBackground()?.id == "C", "backgrounding ends it even during the prompt")

      ledger.becameActive()
      _ = ledger.begin(id: "D", source: .camera)
      expect(ledger.beginPrompt("D"), "prompt for D")
      _ = ledger.begin(id: "E", source: .camera)
      expect(!ledger.promptAnswered("D"), "D's prompt can't finish E")
      expect(ledger.current?.id == "E" && ledger.current?.prompt == TraceBuddyPromptPhase.none, "E is untouched")
    }

    // 4. Confirmation needs the app active.
    do {
      var ledger = TraceBuddyPaperRequestLedger<Frame>(appActive: true)
      _ = ledger.begin(id: "A", source: .synthetic)
      expect(ledger.deposit("A", from: .synthetic, frame: Frame()), "a synthetic page lands in memory")
      expect(ledger.setCrop("A", revision: 1, quad: quad), "crop")
      _ = ledger.resignedActive()
      expect(!ledger.confirm("A", revision: 1, quad: quad), "nothing is confirmed after resigning")
    }

    // 5. Bridge payloads: an ID, numbers, a state word or a yes or no. Never bytes, a path, a URL or a data URI.
    do {
      let id = UUID().uuidString
      let payloads: [[String: Any]] = [
        TraceBuddyPaperBridge.capture(id: id, width: 3024, height: 4032),
        TraceBuddyPaperBridge.ended(id: id, reason: .background),
        TraceBuddyPaperBridge.imageFrame(id: id, rect: CGRect(x: 0, y: 12.5, width: 390, height: 520)),
        TraceBuddyPaperBridge.viewState(id: id, part: "top", revision: 2, state: "showing", preview: UUID().uuidString),
        TraceBuddyPaperBridge.viewState(id: id, part: "page", revision: 0, state: "waiting", preview: nil),
      ]
      expect(payloads.allSatisfy(TraceBuddyPaperBridge.isClean), "every payload is clean")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "uri": "file:///tmp/a.jpg"]), "a file URL is refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": "data:image/jpeg;base64,AAAA"]), "a data URI as an ID is refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "pixels": Data([1, 2, 3])]), "bytes are refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "width": Double.nan]), "NaN is refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "preview": "file:///tmp/a.jpg"]), "a preview is only ever an ID")
    }

    vaultWipesEveryExit()
    vaultNeedsTheShownPreview()
    pendingStillIsWipedWhenTheRequestEnds()
    coreWiresTheLifecycle()
    coreReportsWhatIsShown()
    coreMakesThePageOffTheMainThread()
    stillStaysRevocableUntilDeposited()
    cropKeepsOutsidePixelsOut()
    cropStopsAtOnce()
    takeZeroesTheCameraBuffer()
    edgesKeepThePageProportions()
    postcardRequiresDrawnApprovedCrop()
    print("✓ paper review ledger, vault, core, crop isolation and cancelling, wiping and bridge payloads")
  }

  /// The page and four edges, each in a view of its own.
  static let viewers = (0..<6).map { _ in NSObject() }
  static func viewer(_ index: Int) -> ObjectIdentifier { ObjectIdentifier(viewers[index]) }

  /// What the views do: ask for the page, make the crop it hands out (here, with `make`), then show every part.
  @discardableResult
  fileprivate static func showPreview(_ vault: inout TraceBuddyPaperVault<Frame>, _ id: String, revision: Int, version: String,
                          make: () -> Frame?, parts: [TraceBuddyPaperPart] = TraceBuddyPaperPart.cropParts) -> Bool {
    let asked = vault.present(viewer(0), id: id, part: "page", revision: revision, visible: true)
    guard asked.state == "waiting", let job = asked.crop else { return false }
    job.ticket.deliver(make())
    guard vault.cropped(job, version: version) else { return false }
    for (index, part) in parts.enumerated() {
      let shown = vault.present(viewer(index), id: id, part: part.rawValue, revision: revision, visible: true)
      guard shown.state == "showing", shown.preview == version else { return false }
    }
    return true
  }

  static func postcardRequiresDrawnApprovedCrop() {
    var vault = TraceBuddyPaperVault<Frame>(appActive: true)
    let quad = TraceBuddyPaperQuad(corners)!
    _ = vault.begin(id: "paper", source: .existing)
    expect(vault.deposit("paper", from: .existing, frame: Frame()), "load existing review without camera")
    expect(vault.setCrop("paper", revision: 1, quad: quad), "set page")
    let page = Frame()
    expect(showPreview(&vault, "paper", revision: 1, version: "page", make: { page }), "draw edges")
    expect(vault.present(viewer(5), id: "paper", part: "postcard", revision: 1, visible: true).state == "missing", "before approval the final still cannot draw")
    expect(vault.confirm("paper", revision: 1, quad: quad, version: "page"), "approve exactly this page")
    expect(vault.postcard("paper", revision: 1, version: "page") == nil, "the final part must draw")
    expect(vault.present(viewer(5), id: "paper", part: "postcard", revision: 1, visible: true).pixels === page, "the final still draws the exact page")
    expect(vault.postcard("paper", revision: 1, version: "changed") == nil, "deny a changed result")
    expect(vault.postcard("paper", revision: 1, version: "page") === page, "accept the displayed version")
    _ = vault.present(viewer(5), id: "paper", part: "postcard", revision: 1, visible: false)
    expect(vault.postcard("paper", revision: 1, version: "page") == nil, "leaving revokes the final presentation")
  }

  // 6. Every exit wipes every bitmap: the photo, a refused late photo, each preview and a crop still being made.
  static func vaultWipesEveryExit() {
    var made: [Frame] = []
    func frame() -> Frame {
      let made1 = Frame()
      made.append(made1)
      return made1
    }
    let quad = TraceBuddyPaperQuad(corners)!
    let other = TraceBuddyPaperQuad(moved)!
    func reviewing(_ vault: inout TraceBuddyPaperVault<Frame>, _ id: String) {
      _ = vault.begin(id: id, source: .camera)
      expect(vault.deposit(id, from: .camera, frame: frame()), "photo for \(id)")
      expect(vault.setCrop(id, revision: 1, quad: quad), "crop for \(id)")
      expect(showPreview(&vault, id, revision: 1, version: "V-\(id)", make: frame), "preview for \(id)")
    }
    let exits: [(String, (inout TraceBuddyPaperVault<Frame>, String) -> Void)] = [
      ("cancel, retake, source change, Finish or failure", { vault, id in expect(vault.end(id), "end") }),
      ("a replacing request", { vault, _ in _ = vault.begin(id: "NEXT", source: .camera); _ = vault.end("NEXT") }),
      ("resigning active", { vault, _ in expect(vault.resignedActive() != nil, "resign") }),
      ("the background", { vault, _ in expect(vault.enteredBackground() != nil, "background") }),
    ]
    for (name, exit) in exits {
      made.removeAll()
      var vault = TraceBuddyPaperVault<Frame>(appActive: true)
      reviewing(&vault, "A")
      expect(made.count == 2 && !made.contains { $0.wiped }, "\(name): nothing wiped while reviewing")
      exit(&vault, "A")
      expect(made.allSatisfy(\.wiped), "\(name): the photo and the preview are wiped")
      expect(vault.preview == nil && vault.ledger.current == nil, "\(name): nothing is held")

      // A crop being made when the request ends: cancelled at once, and its late page is wiped, never shown.
      var making = TraceBuddyPaperVault<Frame>(appActive: true)
      _ = making.begin(id: "A", source: .camera)
      _ = making.deposit("A", from: .camera, frame: frame())
      _ = making.setCrop("A", revision: 1, quad: quad)
      guard let job = making.present(viewer(0), id: "A", part: "page", revision: 1, visible: true).crop else { return expect(false, "\(name): a crop starts") }
      exit(&making, "A")
      expect(job.ticket.isCancelled && making.rendering == nil, "\(name): the crop being made is cancelled")
      let late = Frame()
      job.ticket.deliver(late)
      expect(late.wiped, "\(name): a page finished after the cancel is wiped as it arrives")
      expect(!making.cropped(job, version: "LATE") && making.preview == nil, "\(name): and never shown")
    }
    // A new crop wipes the old preview and cancels a crop still being made; a refused late photo is wiped at once.
    made.removeAll()
    var vault = TraceBuddyPaperVault<Frame>(appActive: true)
    reviewing(&vault, "A")
    let oldPreview = made[1]
    expect(vault.setCrop("A", revision: 2, quad: other), "crop 2")
    expect(oldPreview.wiped && !made[0].wiped, "a new crop wipes only the old preview")
    guard let job2 = vault.present(viewer(0), id: "A", part: "page", revision: 2, visible: true).crop else { return expect(false, "crop 2 starts") }
    expect(vault.setCrop("A", revision: 3, quad: quad), "crop 3")
    let stale = Frame()
    job2.ticket.deliver(stale)
    expect(job2.ticket.isCancelled && !vault.cropped(job2, version: "OLD") && stale.wiped, "a page for an old crop is wiped")
    let late = frame()
    expect(!vault.deposit("A", from: .camera, frame: late) && late.wiped, "a second photo is wiped, never kept")
    _ = vault.end("A")
    let afterEnd = frame()
    expect(!vault.deposit("A", from: .camera, frame: afterEnd) && afterEnd.wiped, "a photo after the end is wiped")
    expect(made.allSatisfy(\.wiped), "everything made for A is wiped")
    // A preview that fails to render leaves nothing held, and the views say so instead of trying again.
    var failing = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = failing.begin(id: "B", source: .camera)
    _ = failing.deposit("B", from: .camera, frame: frame())
    _ = failing.setCrop("B", revision: 1, quad: quad)
    expect(!showPreview(&failing, "B", revision: 1, version: "V", make: { nil }) && failing.preview == nil, "no preview")
    let after = failing.present(viewer(1), id: "B", part: "top", revision: 1, visible: true)
    expect(after.state == "failed" && after.crop == nil, "a failed crop reports failed and isn't retried")
  }

  // 7. A confirmation names the preview version that the page and four edges draw for that exact crop.
  static func vaultNeedsTheShownPreview() {
    let quad = TraceBuddyPaperQuad(corners)!
    let other = TraceBuddyPaperQuad(moved)!
    var vault = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = vault.begin(id: "A", source: .camera)
    _ = vault.deposit("A", from: .camera, frame: Frame())
    _ = vault.setCrop("A", revision: 1, quad: quad)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "no preview made yet")
    expect(showPreview(&vault, "A", revision: 1, version: "V1", make: { Frame() }, parts: [.page, .top, .right, .bottom]), "four parts")
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "the left edge isn't drawn")
    _ = vault.present(viewer(4), id: "A", part: "left", revision: 2, visible: true)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "a view of another revision doesn't count")
    _ = vault.present(viewer(4), id: "A", part: "left", revision: 1, visible: true)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "OTHER"), "the confirmation names the version shown")
    // The top edge's view leaves the window, then comes back.
    _ = vault.present(viewer(1), id: "A", part: "top", revision: 1, visible: false)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "a part that went away")
    _ = vault.present(viewer(1), id: "A", part: "top", revision: 1, visible: true)
    // A view that switches to another part no longer shows the one it had.
    _ = vault.present(viewer(2), id: "A", part: "frame", revision: 1, visible: true)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "the right edge's view now shows the photo")
    _ = vault.present(viewer(2), id: "A", part: "right", revision: 1, visible: true)
    expect(vault.confirm("A", revision: 1, quad: quad, version: "V1"), "everything shown: confirmed")
    expect(vault.setCrop("A", revision: 2, quad: other), "crop 2")
    expect(vault.confirmed("A") == nil, "a new crop clears it")
    expect(!vault.confirm("A", revision: 2, quad: other, version: "V1"), "the old preview can't confirm the new crop")
  }

  // 10. The still between the camera's two callbacks belongs to its request: ending the request wipes it at once.
  static func pendingStillIsWipedWhenTheRequestEnds() {
    let exits: [(String, (inout TraceBuddyPaperVault<Frame>) -> Void)] = [
      ("cancel, retake or Finish", { vault in _ = vault.end("A") }),
      ("a replacing request", { vault in _ = vault.begin(id: "B", source: .camera) }),
      ("resigning active", { vault in _ = vault.resignedActive() }),
      ("the background", { vault in _ = vault.enteredBackground() }),
    ]
    for (name, exit) in exits {
      var vault = TraceBuddyPaperVault<Frame>(appActive: true)
      _ = vault.begin(id: "A", source: .camera)
      guard let still = vault.expectStill("A", from: .camera) else { return expect(false, "\(name): a still is expected") }
      let photo = Frame()
      // didFinishProcessingPhoto: the copy is made and waits for didFinishCaptureFor.
      still.hold(photo)
      expect(!photo.wiped, "\(name): held while the capture finishes")
      exit(&vault)
      expect(photo.wiped, "\(name): wiped the moment the request ends, before the capture finishes")
      expect(!still.finish(failed: false) && still.take() == nil, "\(name): nothing is handed over afterwards")
      let later = Frame()
      still.hold(later)
      expect(later.wiped, "\(name): a still that arrives even later is wiped")

      // The request ends before the camera has delivered anything: the photo is wiped the moment it arrives.
      var early = TraceBuddyPaperVault<Frame>(appActive: true)
      _ = early.begin(id: "A", source: .camera)
      guard let waiting = early.expectStill("A", from: .camera) else { return expect(false, "\(name): expected") }
      exit(&early)
      let arriving = Frame()
      waiting.hold(arriving)
      expect(arriving.wiped, "\(name): a photo for an ended request is wiped as it arrives")
      expect(!waiting.finish(failed: false) && waiting.take() == nil, "\(name): and never handed over")
    }
    // The real bitmap reads zero, not just flagged.
    var vault = TraceBuddyPaperVault<TraceBuddyPaperPixels>(appActive: true)
    _ = vault.begin(id: "A", source: .camera)
    let still = vault.expectStill("A", from: .camera)!
    let photo = TraceBuddyPaperPixels(width: 8, height: 8) { bytes, _ in for index in 0..<256 { bytes[index] = 255 }; return true }!
    still.hold(photo)
    _ = vault.end("A")
    expect(allZero(photo), "the held copy reads zero after Cancel")
    // The ordinary path: handed over once, then the vault takes it.
    var ordinary = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = ordinary.begin(id: "A", source: .camera)
    let next = ordinary.expectStill("A", from: .camera)!
    let first = Frame(), second = Frame()
    next.hold(first)
    next.hold(second)
    expect(second.wiped && !first.wiped, "a second still from one capture is wiped")
    expect(next.finish(failed: false) && ordinary.deposit("A", from: .camera, still: next) === first, "the photo lands")
    expect(ordinary.expectStill("A", from: .camera) == nil, "no second photo is expected")
    // A capture that fails after processing wipes its copy.
    var failing = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = failing.begin(id: "A", source: .camera)
    let broken = failing.expectStill("A", from: .camera)!
    let copy = Frame()
    broken.hold(copy)
    expect(!broken.finish(failed: true) && broken.take() == nil && copy.wiped, "a failed capture wipes its copy")
  }

  // 11. The store's lifecycle, through the core it wraps: each exit wipes through the vault, redraws and says why.
  static func coreWiresTheLifecycle() {
    var ids = 0
    func core() -> TraceBuddyPaperReviewCore<Frame> {
      TraceBuddyPaperReviewCore<Frame>(appActive: true, newID: { ids += 1; return "ID\(ids)" }) { _, _ in }
    }
    for exit in ["end", "resign", "background", "replace"] {
      let review = core()
      var refreshed = 0
      var ended: [(String, TraceBuddyPaperEnd)] = []
      review.refresh = { refreshed += 1 }
      review.onEnded = { ended.append(($0, $1)) }
      guard let id = review.begin(.camera) else { return expect(false, "\(exit): begin") }
      let photo = Frame()
      let still = review.expectStill(id, from: .camera)!
      still.hold(photo)
      expect(still.finish(failed: false), "\(exit): the capture finished")
      expect(review.deposit(id, from: .camera, still: still) === photo, "\(exit): the photo lands")
      let next = review.expectStill(id, from: .camera)
      expect(next == nil, "\(exit): one photo per request")
      refreshed = 0
      switch exit {
      case "end": review.end(id)
      case "resign": review.resignedActive()
      case "background": review.enteredBackground()
      default: _ = review.begin(.camera)
      }
      expect(photo.wiped, "\(exit): the photo is wiped")
      expect(!review.isCurrent(id) && review.vault.ledger.current?.id != id, "\(exit): the request is gone")
      expect(refreshed > 0, "\(exit): the views redraw")
      let reason: TraceBuddyPaperEnd? = ["resign": .interrupted, "background": .background, "replace": .replaced][exit]
      expect(ended.map(\.0) == (reason == nil ? [] : [id]) && ended.first?.1 == reason, "\(exit): JavaScript hears \(String(describing: reason))")
    }
    // Resigning during the request's own camera prompt keeps it; coming back is recorded.
    let prompt = core()
    let id = prompt.begin(.camera)!
    expect(prompt.beginPrompt(id), "the prompt")
    prompt.resignedActive()
    expect(prompt.isCurrent(id) && !prompt.appActive, "the prompt's own interruption keeps the request")
    prompt.becameActive()
    expect(prompt.appActive && prompt.promptAnswered(id), "back from the prompt")
    let synthetic = core()
    let page = synthetic.begin(.synthetic)!
    expect(!synthetic.mayCapture(page, from: .camera) && synthetic.mayCapture(page, from: .synthetic), "a request keeps its source")
  }

  // 12. Each view reports exactly what the vault shows it: the request, part, revision and preview version, never a
  //     failure before its revision is known, and a part counts as drawn only while its view draws it.
  static func coreReportsWhatIsShown() {
    var jobs: [(TraceBuddyPaperCropJob<Frame>, @MainActor () -> Void)] = []
    let review = TraceBuddyPaperReviewCore<Frame>(appActive: true, newID: { UUID().uuidString }) { job, done in jobs.append((job, done)) }
    let id = review.begin(.camera)!
    _ = review.deposit(id, from: .camera, frame: Frame())
    let quad = TraceBuddyPaperQuad(corners)!
    expect(review.setCrop(id, revision: 2, quad: quad), "crop 2")
    func report(_ index: Int, _ part: String, revision: Int, visible: Bool = true) -> [String: Any] {
      review.present(viewer(index), id: id, part: part, revision: revision, visible: visible).report ?? [:]
    }
    let early = report(0, "page", revision: 0)
    expect(early["state"] as? String == "waiting" && early["revision"] as? Int == 0, "no failure before the revision arrives")
    expect(jobs.isEmpty, "and no crop for revision 0")
    let waiting = report(0, "page", revision: 2)
    expect(waiting["state"] as? String == "waiting" && waiting["revision"] as? Int == 2 && waiting["requestId"] as? String == id, "waiting for crop 2")
    expect(waiting["preview"] == nil && jobs.count == 1, "the crop is started once")
    _ = report(1, "top", revision: 2)
    expect(jobs.count == 1, "the other parts wait for the same crop")
    var refreshed = 0
    review.refresh = { refreshed += 1 }
    jobs[0].0.ticket.deliver(Frame())
    jobs[0].1()
    expect(refreshed == 1, "a finished page redraws the views")
    let shown = report(0, "page", revision: 2)
    let version = shown["preview"] as? String
    expect(shown["state"] as? String == "showing" && shown["revision"] as? Int == 2 && shown["part"] as? String == "page", "page showing for crop 2")
    expect(version.map { UUID(uuidString: $0) != nil } == true && version != id, "it names a preview version of its own, not the request")
    expect(TraceBuddyPaperBridge.isClean(shown), "a clean payload")
    for (index, part) in ["top", "right", "bottom", "left"].enumerated() {
      let edge = report(index + 1, part, revision: 2)
      expect(edge["preview"] as? String == version && edge["revision"] as? Int == 2, "\(part) shows the same version")
    }
    expect(review.confirm(id, revision: 2, quad: quad, preview: version!), "all five shown: confirmed")
    let wrong = review.present(viewer(5), id: id, part: "page", revision: 1, visible: true)
    expect(wrong.state == "failed" && wrong.preview == nil, "a view of another revision shows nothing")
    let hidden = report(4, "left", revision: 2, visible: false)
    expect(hidden["state"] as? String == "concealed", "off screen: concealed")
    expect(!review.confirm(id, revision: 2, quad: quad, preview: version!), "a concealed edge takes the confirmation away")
    let frame = review.present(viewer(5), id: id, part: "frame", revision: 0, visible: true)
    expect(frame.state == "showing" && frame.preview == nil && frame.pixels != nil, "the whole photo, while the corners move")
    expect(review.present(viewer(5), id: "", part: "page", revision: 2, visible: true).report == nil, "nothing to report without a request")
    review.end(id)
    expect(report(0, "page", revision: 2)["state"] as? String == "missing", "an ended request shows nothing")
  }

  /// A bitmap of 255s: wiped, it reads zero.
  static func filled(_ width: Int = 8, _ height: Int = 8) -> TraceBuddyPaperPixels {
    TraceBuddyPaperPixels(width: width, height: height) { bytes, row in
      for index in 0..<(row * height) { bytes[index] = 255 }
      return true
    }!
  }

  // 13. The page is made off the main thread: ending, resigning or a new crop never waits for it. A page that finishes
  //     after that is wiped as it arrives, and one that finished but hasn't reached the main thread yet is wiped the
  //     moment the request, app state or crop changes, before its delivery runs.
  static func coreMakesThePageOffTheMainThread() {
    for exit in ["end", "resign", "background", "crop"] {
      for finishedFirst in [false, true] {
        let name = "\(exit), crop \(finishedFirst ? "finished, delivery queued" : "still running")"
        var jobs: [(TraceBuddyPaperCropJob<TraceBuddyPaperPixels>, @MainActor () -> Void)] = []
        let review = TraceBuddyPaperReviewCore<TraceBuddyPaperPixels>(appActive: true) { job, done in jobs.append((job, done)) }
        var refreshed = 0
        review.refresh = { refreshed += 1 }
        let id = review.begin(.camera)!
        let photo = filled()
        _ = review.deposit(id, from: .camera, frame: photo)
        _ = review.setCrop(id, revision: 1, quad: TraceBuddyPaperQuad(corners)!)
        let asked = review.present(viewer(0), id: id, part: "page", revision: 1, visible: true)
        expect(asked.state == "waiting" && asked.pixels == nil && jobs.count == 1, "\(name): the page is being made elsewhere")
        let (job, done) = jobs[0]
        let page = filled()
        // The crop queue finished and handed the page to the ticket; its main-thread delivery hasn't run yet.
        if finishedFirst { job.ticket.deliver(page) }
        switch exit {
        case "end": review.end(id)
        case "resign": review.resignedActive()
        case "background": review.enteredBackground()
        default: _ = review.setCrop(id, revision: 2, quad: TraceBuddyPaperQuad(moved)!)
        }
        expect(job.ticket.isCancelled, "\(name): the crop is told to stop at once")
        expect(exit == "crop" || allZero(photo), "\(name): the photo reads zero without waiting for the crop")
        if finishedFirst {
          expect(allZero(page), "\(name): the finished page reads zero before its delivery runs")
        } else {
          job.ticket.deliver(page)
          expect(allZero(page), "\(name): a page finished after that reads zero as it arrives")
        }
        refreshed = 0
        done()
        expect(review.vault.preview == nil && refreshed == 0, "\(name): the stale page is never shown")
      }
    }
  }

  // 15. The camera's still stays revocable until the vault owns it: ending the request after the capture finished
  //     but before the main thread deposits it wipes it at once; once deposited, the vault wipes it.
  static func stillStaysRevocableUntilDeposited() {
    for exit in ["end", "resign", "background", "replace"] {
      for deposited in [false, true] {
        let name = "\(exit), \(deposited ? "after" : "before") the deposit"
        let review = TraceBuddyPaperReviewCore<TraceBuddyPaperPixels>(appActive: true) { _, _ in }
        let id = review.begin(.camera)!
        let still = review.expectStill(id, from: .camera)!
        let photo = filled()
        still.hold(photo)
        // didFinishCaptureFor ran: the camera's queue and the main thread are still to pass it on.
        expect(still.finish(failed: false), "\(name): the capture finished")
        if deposited {
          expect(review.deposit(id, from: .camera, still: still) === photo, "\(name): deposited")
        } else {
          // Another shot asked for meanwhile tidies the vault's list: the waiting photo must stay on it.
          _ = review.expectStill(id, from: .camera)
        }
        switch exit {
        case "end": review.end(id)
        case "resign": review.resignedActive()
        case "background": review.enteredBackground()
        default: _ = review.begin(.camera)
        }
        expect(allZero(photo), "\(name): the photo reads zero at once")
        if !deposited {
          expect(review.deposit(id, from: .camera, still: still) == nil, "\(name): the delayed deposit finds nothing")
        }
      }
    }
  }

  // 14. A crop being made stops within a row: wiping the photo (Cancel, resign) never waits for the whole crop.
  static func cropStopsAtOnce() {
    let width = 4032, height = 3024
    guard let photo = TraceBuddyPaperPixels(width: width, height: height, fill: { bytes, row in
      for y in 0..<height { memset(bytes + y * row, 200, row) }
      return true
    }) else { return expect(false, "big photo") }
    let quad = TraceBuddyPaperQuad([0.02, 0.02, 0.98, 0.02, 0.98, 0.98, 0.02, 0.98])!
    // The crop signals `started` as it begins row `at`. It waits there for `resume` when one is given.
    func run(_ ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>, at: Int, resume: DispatchSemaphore? = nil)
      -> (started: DispatchSemaphore, finished: DispatchSemaphore, rows: RowBox, result: () -> TraceBuddyPaperPixels?) {
      let started = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
      let box = ResultBox(), rows = RowBox()
      Thread.detachNewThread {
        box.page = photo.page(quad, ticket: ticket) { row in
          rows.reached(row)
          guard row == at else { return }
          started.signal()
          resume?.wait()
        }
        finished.signal()
      }
      return (started, finished, rows, { box.page })
    }
    // How long a whole crop takes here, so the check below means something.
    let whole = Date()
    let full = photo.page(quad)
    let wholeTime = Date().timeIntervalSince(whole)
    expect(full != nil, "a whole crop")
    full?.wipe()
    expect(wholeTime > 0.3, "the crop is long enough to interrupt (\(wholeTime) s)")
    // A cancelled ticket stops it, and the photo stays for the next crop. The crop is held a quarter of the way down,
    // cancelled there, then let go: it must not start another row.
    let quarter = (full?.height ?? 4) / 4
    let ticket = TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>()
    let resume = DispatchSemaphore(value: 0)
    let cancelled = run(ticket, at: quarter, resume: resume)
    cancelled.started.wait()
    ticket.cancel()
    resume.signal()
    cancelled.finished.wait()
    expect(cancelled.rows.last == quarter && cancelled.result() == nil, "a cancelled crop stops within a row (row \(cancelled.rows.last) of \(quarter))")
    expect(photo.withPixels { _ in true } == true, "cancelling leaves the photo")
    // Wiping the photo mid-crop waits for one row at most, and the crop stops.
    let wiping = run(TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>(), at: quarter)
    wiping.started.wait()
    let wipeAt = Date()
    photo.wipe()
    let wipeTime = Date().timeIntervalSince(wipeAt)
    wiping.finished.wait()
    expect(wipeTime < 0.1, "the wipe didn't wait for the crop (\(wipeTime) s of \(wholeTime) s)")
    expect(Date().timeIntervalSince(wipeAt) < 0.2 && wiping.result() == nil, "the crop stops once the photo is wiped")
    expect(allZero(photo), "the photo reads zero")
  }

  /// RGBA of pixel (x, y), from the bitmap's own bytes.
  static func rgba(_ pixels: TraceBuddyPaperPixels, _ x: Int, _ y: Int) -> [Int] {
    pixels.withPixels { bytes in (0..<4).map { Int(bytes[(y * pixels.width + x) * 4 + $0]) } } ?? []
  }

  static func allZero(_ pixels: TraceBuddyPaperPixels) -> Bool {
    guard let data = pixels.image.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return false }
    return (0..<CFDataGetLength(data)).allSatisfy { bytes[$0] == 0 }
  }

  // 8. The page-only crop reads nothing from outside its corners: not through interpolation, not when shrinking.
  static func cropKeepsOutsidePixelsOut() {
    let width = 240, height = 200
    let corners: [(x: Double, y: Double)] = [(0.22, 0.14), (0.86, 0.09), (0.79, 0.91), (0.13, 0.84)]
    let points = corners.map { (x: $0.x * Double(width), y: $0.y * Double(height)) }
    // The test's own inside rule: a pixel centre on the inner side of every edge.
    func inside(_ x: Double, _ y: Double) -> Bool {
      (0..<4).allSatisfy { index in
        let o = points[index], a = points[(index + 1) % 4]
        return (a.x - o.x) * (y - o.y) - (a.y - o.y) * (x - o.x) >= 0
      }
    }
    var insideCount = 0
    // A strong red border everywhere outside; white paper with a blue mark inside.
    guard let photo = TraceBuddyPaperPixels(width: width, height: height, fill: { bytes, row in
      for y in 0..<height {
        for x in 0..<width {
          let at = bytes + y * row + x * 4
          let colour: [UInt8]
          if !inside(Double(x) + 0.5, Double(y) + 0.5) {
            colour = [255, 0, 0, 255]
          } else {
            insideCount += 1
            colour = abs(x - 120) < 10 && abs(y - 100) < 30 ? [30, 60, 220, 255] : [255, 255, 255, 255]
          }
          for c in 0..<4 { at[c] = colour[c] }
        }
      }
      return true
    }) else { return expect(false, "test photo") }
    expect(insideCount > 1000, "the crop has an inside")
    let quad = TraceBuddyPaperQuad(corners.flatMap { [$0.x, $0.y] })!
    for maxSide in [1600, 64, 36, 9] {
      guard let page = photo.page(quad, maxSide: maxSide) else { return expect(false, "crop at \(maxSide)") }
      var opaque = 0, blue = 0
      for y in 0..<page.height {
        for x in 0..<page.width {
          let c = rgba(page, x, y)
          // Inside colours have red at most green; any red from outside would push it above.
          expect(c[0] <= c[1], "outside red in the crop at \(x),\(y) (max side \(maxSide)): \(c)")
          if c[3] == 0 { expect(c[0] == 0 && c[1] == 0 && c[2] == 0, "no colour hidden under a transparent pixel") }
          if c[3] == 255 { opaque += 1 }
          if c[2] > c[0] + 60 { blue += 1 }
        }
      }
      expect(opaque * 10 >= page.width * page.height * 8, "the page itself comes through (max side \(maxSide))")
      expect(blue > 0, "the drawing comes through (max side \(maxSide))")
      page.wipe()
      expect(allZero(page), "a wiped preview is zeroed")
    }
    photo.wipe()
    expect(allZero(photo) && photo.withPixels { _ in true } == nil, "a wiped photo is zeroed and unreadable")
  }

  // 9. The camera's buffer is zeroed the moment its pixels are taken, also when they can't be.
  static func close(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) < 0.01 && abs(a.minY - b.minY) < 0.01 && abs(a.width - b.width) < 0.01 && abs(a.height - b.height) < 0.01
  }

  /// An edge strip is drawn at the page's own proportions, even when it is held to half the page (#203).
  static func edgesKeepThePageProportions() {
    // A wide 1200×400 crop in a 358×96 top edge: filling the view would take 80% of the page, so the strip stops at
    // half (1200×200) and is fitted, 358 wide and 59.7 high, centred, not stretched 1.61× to 96.
    let wide = CGSize(width: 1200, height: 400), strip = CGRect(x: 0, y: 0, width: 358, height: 96)
    let top = TraceBuddyPaperLayout.place(.top, page: wide, in: strip)
    expect(close(top.contents, CGRect(x: 0, y: 0, width: 1, height: 0.5)), "the top strip stops at half the page")
    expect(close(top.frame, CGRect(x: 0, y: 48 - 358.0 / 12, width: 358, height: 358.0 / 6)), "and is fitted at its own proportions, centred")
    let bottom = TraceBuddyPaperLayout.place(.bottom, page: wide, in: strip)
    expect(close(bottom.contents, CGRect(x: 0, y: 0.5, width: 1, height: 0.5)) && close(bottom.frame, top.frame), "the bottom strip too")
    // A tall 400×1600 crop with the side edges in a landscape layout's 96×300 views: half the page (200×1600) is
    // fitted 37.5 wide, not stretched 2.56× across 96.
    let tall = CGSize(width: 400, height: 1600), side = CGRect(x: 0, y: 0, width: 96, height: 300)
    for part in [TraceBuddyPaperPart.left, .right] {
      let edge = TraceBuddyPaperLayout.place(part, page: tall, in: side)
      expect(close(edge.contents, CGRect(x: part == .left ? 0 : 0.5, y: 0, width: 0.5, height: 1)), "the \(part) strip stops at half the page")
      expect(close(edge.frame, CGRect(x: 48 - 18.75, y: 0, width: 37.5, height: 300)), "the \(part) strip is fitted at its own proportions")
    }
    // A strip that doesn't need the cap fills its view exactly.
    expect(close(TraceBuddyPaperLayout.place(.top, page: tall, in: CGRect(x: 0, y: 0, width: 700, height: 96)).frame,
                 CGRect(x: 0, y: 0, width: 700, height: 96)), "an uncapped strip fills its view")
    expect(close(TraceBuddyPaperLayout.place(.page, page: wide, in: CGRect(x: 0, y: 0, width: 300, height: 300)).frame,
                 CGRect(x: 0, y: 100, width: 300, height: 100)), "the page is fitted whole")
    // Every part, page and view shape: the drawn rectangle has the drawn pixels' proportions and stays in the view.
    let pages = [wide, tall, CGSize(width: 1000, height: 1000), CGSize(width: 3024, height: 4032), CGSize(width: 4000, height: 300)]
    let views = [strip, side, CGRect(x: 0, y: 0, width: 844, height: 96), CGRect(x: 0, y: 0, width: 96, height: 844), CGRect(x: 0, y: 0, width: 200, height: 200)]
    for page in pages {
      for view in views {
        for part in TraceBuddyPaperPart.allCases {
          let place = TraceBuddyPaperLayout.place(part, page: page, in: view)
          let drawn = (place.contents.width * page.width) / (place.contents.height * page.height)
          expect(abs(place.frame.width / place.frame.height - drawn) < drawn * 1e-6, "\(part) of \(page) in \(view.size) keeps its proportions")
          expect(view.insetBy(dx: -0.01, dy: -0.01).contains(place.frame), "\(part) of \(page) stays in \(view.size)")
          expect(place.contents.width <= 1 && place.contents.height <= 1 && (part == .page || part == .postcard || part == .cutout || min(place.contents.width, place.contents.height) <= 0.5),
                 "\(part) of \(page) shows at most half the page")
        }
      }
    }
  }

  static func takeZeroesTheCameraBuffer() {
    func buffer(_ format: OSType) -> CVPixelBuffer {
      var made: CVPixelBuffer?
      CVPixelBufferCreate(nil, 4, 3, format, nil, &made)
      let buffer = made!
      CVPixelBufferLockBaseAddress(buffer, [])
      let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
      let row = CVPixelBufferGetBytesPerRow(buffer)
      for y in 0..<3 { for x in 0..<4 { let at = base + y * row + x * 4; at[0] = UInt8(x); at[1] = UInt8(y); at[2] = 200; at[3] = 255 } }
      CVPixelBufferUnlockBaseAddress(buffer, [])
      return buffer
    }
    func zeroed(_ buffer: CVPixelBuffer) -> Bool {
      CVPixelBufferLockBaseAddress(buffer, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
      let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
      return (0..<CVPixelBufferGetDataSize(buffer)).allSatisfy { base[$0] == 0 }
    }
    let camera = buffer(kCVPixelFormatType_32BGRA)
    guard let upright = TraceBuddyPaperPixels.take(camera, orientation: .right) else { return expect(false, "take") }
    expect(zeroed(camera), "the camera's buffer is zeroed after the copy")
    expect(upright.width == 3 && upright.height == 4, "turned a quarter")
    // Orientation 6: what shows at (x, y) is stored at (y, height - 1 - x). Stored B = x, G = y, R = 200.
    for y in 0..<4 {
      for x in 0..<3 {
        expect(rgba(upright, x, y) == [200, 2 - x, y, 255], "pixel \(x),\(y) is \(rgba(upright, x, y))")
      }
    }
    let wrong = buffer(kCVPixelFormatType_32ARGB)
    expect(TraceBuddyPaperPixels.take(wrong, orientation: .up) == nil, "an unexpected format is refused")
    expect(zeroed(wrong), "and its buffer is zeroed anyway")

    // A planar NV12 buffer (separate luma and chroma planes) is refused and every byte of both planes zeroed.
    var made: CVPixelBuffer?
    CVPixelBufferCreate(nil, 64, 48, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange, nil, &made)
    guard let planar = made else { return expect(false, "NV12 buffer") }
    func planes(_ body: (UnsafeMutablePointer<UInt8>, Int) -> Void) {
      CVPixelBufferLockBaseAddress(planar, [])
      defer { CVPixelBufferUnlockBaseAddress(planar, []) }
      for plane in 0..<CVPixelBufferGetPlaneCount(planar) {
        let base = CVPixelBufferGetBaseAddressOfPlane(planar, plane)!.assumingMemoryBound(to: UInt8.self)
        body(base, CVPixelBufferGetBytesPerRowOfPlane(planar, plane) * CVPixelBufferGetHeightOfPlane(planar, plane))
      }
    }
    var filled = 0
    planes { base, count in for index in 0..<count { base[index] = 0x7f }; filled += count }
    expect(CVPixelBufferGetPlaneCount(planar) == 2 && filled >= 64 * 48 * 3 / 2, "two planes of picture")
    expect(TraceBuddyPaperPixels.take(planar, orientation: .up) == nil, "a planar buffer is refused")
    var left = 0
    planes { base, count in left += (0..<count).filter { base[$0] != 0 }.count }
    expect(left == 0, "both planes are zeroed (\(left) bytes left)")
  }
}
