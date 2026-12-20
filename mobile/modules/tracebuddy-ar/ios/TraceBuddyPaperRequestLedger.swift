import CoreGraphics
import Foundation

// The paper review's requests (#128), as plain values so tests/PaperReviewChecks.swift can drive every ordering.
// TraceBuddyPaperReviewStore owns the one ledger on the main thread and erases what a request drops.
//
// One request at a time. Its ID is a random UUID, bound to its source. It may receive one photo, then crop revisions
// that only go up; a confirmation counts only for exactly the stored revision and corners, and any new revision
// clears it. Resigning active ends it, except the one interruption of the camera prompt it asked for itself; entering
// the background always ends it. An ended request keeps nothing, so a late photo, crop or answer finds no request.

enum TraceBuddyPaperSource: String {
  case camera
  case synthetic
}

/// Why a request ended, as JavaScript reads it (paperReviewContract.ts readEnded).
enum TraceBuddyPaperEnd: String {
  case canceled, interrupted, background, source, failed, done, left, replaced
}

/// Top left, top right, bottom right, bottom left, 0 to 1 across and down the oriented photo.
struct TraceBuddyPaperQuad: Equatable {
  let points: [CGPoint]

  init?(_ values: [Double]) {
    guard values.count == 8, values.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }) else { return nil }
    points = stride(from: 0, to: 8, by: 2).map { CGPoint(x: values[$0], y: values[$0 + 1]) }
    // Clockwise and convex, as validQuad in paperReviewModel.ts requires.
    for index in 0..<4 {
      let o = points[index], a = points[(index + 1) % 4], b = points[(index + 2) % 4]
      guard (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x) > 0 else { return nil }
    }
  }
}

enum TraceBuddyPromptPhase {
  case none
  /** This request's own camera prompt is up or about to be. */
  case asking
  /** The prompt made the app inactive once. */
  case away
  /** The app came back from the prompt: the exemption is spent. */
  case returned
}

struct TraceBuddyPaperRequest<Frame> {
  let id: String
  let source: TraceBuddyPaperSource
  var frame: Frame?
  var revision = 0
  var quad: TraceBuddyPaperQuad?
  var confirmed: Int?
  var prompt = TraceBuddyPromptPhase.none
}

struct TraceBuddyPaperRequestLedger<Frame> {
  private(set) var current: TraceBuddyPaperRequest<Frame>?
  private(set) var appActive = true

  init(appActive: Bool) {
    self.appActive = appActive
  }

  /// A new request, ending any earlier one (returned, so its frame is erased). Nil while the app isn't active.
  mutating func begin(id: String, source: TraceBuddyPaperSource) -> (id: String?, ended: TraceBuddyPaperRequest<Frame>?) {
    let ended = current
    current = nil
    guard appActive else { return (nil, ended) }
    current = TraceBuddyPaperRequest(id: id, source: source)
    return (id, ended)
  }

  func isCurrent(_ id: String) -> Bool { current?.id == id }

  mutating func end(_ id: String) -> TraceBuddyPaperRequest<Frame>? {
    guard current?.id == id else { return nil }
    defer { current = nil }
    return current
  }

  /// The one photo of a request from `source`, only while active and outside a prompt.
  func mayCapture(_ id: String, from source: TraceBuddyPaperSource) -> Bool {
    guard let request = current, request.id == id, request.source == source, request.frame == nil else { return false }
    return appActive && request.prompt == .none
  }

  /// False: the frame was too late (or not wanted) and the caller erases it.
  mutating func deposit(_ id: String, from source: TraceBuddyPaperSource, frame: Frame) -> Bool {
    guard mayCapture(id, from: source) else { return false }
    current?.frame = frame
    return true
  }

  func frame(_ id: String) -> Frame? { current?.id == id ? current?.frame : nil }

  /// A newer crop for a request with a photo. Any confirmation goes with the old one.
  mutating func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard let request = current, request.id == id, request.frame != nil, revision > request.revision else { return false }
    current?.revision = revision
    current?.quad = quad
    current?.confirmed = nil
    return true
  }

  /// The corners stored for exactly this revision.
  func quad(_ id: String, revision: Int) -> TraceBuddyPaperQuad? {
    guard let request = current, request.id == id, request.revision == revision else { return nil }
    return request.quad
  }

  /// The grown-up's hold on the page-only preview of exactly this crop, while the app is active.
  mutating func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard appActive, let request = current, request.id == id, request.frame != nil, request.prompt == .none,
          request.revision == revision, request.quad == quad else { return false }
    current?.confirmed = revision
    return true
  }

  func confirmed(_ id: String) -> Int? { current?.id == id ? current?.confirmed : nil }

  /// Only before the photo, while active.
  mutating func beginPrompt(_ id: String) -> Bool {
    guard appActive, let request = current, request.id == id, request.frame == nil, request.prompt == .none else { return false }
    current?.prompt = .asking
    return true
  }

  /// The prompt answered. True if the request it asked for is still the current one.
  mutating func promptAnswered(_ id: String) -> Bool {
    guard let request = current, request.id == id, request.prompt != .none else { return false }
    current?.prompt = .none
    return true
  }

  /// Any resign ends the request, except the first one during its own prompt.
  mutating func resignedActive() -> TraceBuddyPaperRequest<Frame>? {
    appActive = false
    guard let request = current else { return nil }
    if request.prompt == .asking {
      current?.prompt = .away
      return nil
    }
    current = nil
    return request
  }

  mutating func becameActive() {
    appActive = true
    if current?.prompt == .away { current?.prompt = .returned }
  }

  mutating func enteredBackground() -> TraceBuddyPaperRequest<Frame>? {
    appActive = false
    defer { current = nil }
    return current
  }
}

/// Everything the paper review sends to JavaScript is built here, from these types only: a request ID, numbers, a
/// state name or a yes or no. tests/PaperReviewChecks.swift and scripts/reef-paper-check.ts hold the module to it.
enum TraceBuddyPaperBridge {
  static func capture(id: String, width: Int, height: Int) -> [String: Any] {
    ["requestId": id, "width": width, "height": height]
  }

  static func ended(id: String, reason: TraceBuddyPaperEnd) -> [String: Any] {
    ["requestId": id, "reason": reason.rawValue]
  }

  static func imageFrame(id: String, rect: CGRect) -> [String: Any] {
    ["requestId": id, "x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]
  }

  static func viewState(id: String, state: String) -> [String: Any] {
    ["requestId": id, "state": state]
  }

  /// True when every value is a request ID, a finite number, a bool or a short state word.
  static func isClean(_ payload: [String: Any]) -> Bool {
    payload.allSatisfy { key, value in
      switch value {
      case let text as String:
        return key == "requestId" ? UUID(uuidString: text)?.uuidString == text : text.range(of: "^[a-z]{1,16}$", options: .regularExpression) != nil
      case let number as Double: return number.isFinite
      case is Int, is Bool: return true
      default: return false
      }
    }
  }
}
