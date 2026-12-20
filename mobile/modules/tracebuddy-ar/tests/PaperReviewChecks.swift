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

@main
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
    cropKeepsOutsidePixelsOut()
    takeZeroesTheCameraBuffer()
    print("✓ paper review ledger, vault, crop isolation, wiping and bridge payloads")
  }

  // 6. Every exit wipes every bitmap: the photo, a refused late photo and each preview.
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
      expect(vault.preview(id, revision: 1, version: { "V-\(id)" }, make: { _, _ in frame() }) != nil, "preview for \(id)")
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
    }
    // A new crop wipes the old preview; a refused late photo is wiped at once.
    made.removeAll()
    var vault = TraceBuddyPaperVault<Frame>(appActive: true)
    reviewing(&vault, "A")
    let oldPreview = made[1]
    expect(vault.setCrop("A", revision: 2, quad: other), "crop 2")
    expect(oldPreview.wiped && !made[0].wiped, "a new crop wipes only the old preview")
    let late = frame()
    expect(!vault.deposit("A", from: .camera, frame: late) && late.wiped, "a second photo is wiped, never kept")
    _ = vault.end("A")
    let afterEnd = frame()
    expect(!vault.deposit("A", from: .camera, frame: afterEnd) && afterEnd.wiped, "a photo after the end is wiped")
    expect(made.allSatisfy(\.wiped), "everything made for A is wiped")
    // A preview that fails to render leaves nothing held.
    var failing = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = failing.begin(id: "B", source: .camera)
    _ = failing.deposit("B", from: .camera, frame: frame())
    _ = failing.setCrop("B", revision: 1, quad: quad)
    expect(failing.preview("B", revision: 1, version: { "V" }, make: { _, _ in nil }) == nil && failing.preview == nil, "no preview")
  }

  // 7. A confirmation names the preview version whose page and four edges were drawn for that exact crop.
  static func vaultNeedsTheShownPreview() {
    let quad = TraceBuddyPaperQuad(corners)!
    let other = TraceBuddyPaperQuad(moved)!
    var vault = TraceBuddyPaperVault<Frame>(appActive: true)
    _ = vault.begin(id: "A", source: .camera)
    _ = vault.deposit("A", from: .camera, frame: Frame())
    _ = vault.setCrop("A", revision: 1, quad: quad)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "V1"), "no preview made yet")
    let version = vault.preview("A", revision: 1, version: { "V1" }, make: { _, _ in Frame() })!.version
    expect(!vault.confirm("A", revision: 1, quad: quad, version: version), "made but not on screen")
    for part in [TraceBuddyPaperPart.page, .top, .right, .bottom] { vault.displayed("A", revision: 1, version: version, part: part) }
    expect(!vault.confirm("A", revision: 1, quad: quad, version: version), "the left edge isn't on screen")
    vault.displayed("A", revision: 1, version: "OTHER", part: .left)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: version), "another version's edge doesn't count")
    vault.displayed("A", revision: 1, version: version, part: .left)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: "OTHER"), "the confirmation names the version shown")
    vault.hidden("A", part: .top)
    expect(!vault.confirm("A", revision: 1, quad: quad, version: version), "a part that went away")
    vault.displayed("A", revision: 1, version: version, part: .top)
    expect(vault.confirm("A", revision: 1, quad: quad, version: version), "everything shown: confirmed")
    expect(vault.setCrop("A", revision: 2, quad: other), "crop 2")
    expect(vault.confirmed("A") == nil, "a new crop clears it")
    expect(!vault.confirm("A", revision: 2, quad: other, version: version), "the old preview can't confirm the new crop")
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
  }
}
