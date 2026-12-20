// The paper review's request ledger and bridge payloads (#128), against the same orderings as
// scripts/reef-paper-check.ts. Not part of the pod (the podspec only compiles ios/). Run on a Mac:
//   xcrun swiftc -parse-as-library -o /tmp/paper-review-check \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyPaperRequestLedger.swift \
//     mobile/modules/tracebuddy-ar/tests/PaperReviewChecks.swift && /tmp/paper-review-check
import CoreGraphics
import Foundation

/// Stands in for a photo: records whether it was erased.
private final class Frame {
  var wiped = false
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
        TraceBuddyPaperBridge.viewState(id: id, state: "showing"),
      ]
      expect(payloads.allSatisfy(TraceBuddyPaperBridge.isClean), "every payload is clean")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "uri": "file:///tmp/a.jpg"]), "a file URL is refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": "data:image/jpeg;base64,AAAA"]), "a data URI as an ID is refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "pixels": Data([1, 2, 3])]), "bytes are refused")
      expect(!TraceBuddyPaperBridge.isClean(["requestId": id, "width": Double.nan]), "NaN is refused")
    }

    print("✓ paper review ledger and bridge payloads")
  }
}
