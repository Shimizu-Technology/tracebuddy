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

/// A bitmap that can zero its own bytes (TraceBuddyPaperPixels; a stand-in in tests/PaperReviewChecks.swift).
protocol TraceBuddyWipeable: AnyObject {
  func wipe()
}

/// The parts of the page-only preview a grown-up must have on screen before the crop can be confirmed.
enum TraceBuddyPaperPart: String, CaseIterable {
  case page, top, right, bottom, left
}

/// The ledger and every bitmap it holds. Whatever a request, crop or preview drops is wiped here, on every path: end
/// (cancel, retake, source change, Finish, failure), a replacing request, a refused photo, a new crop, resigning
/// active and the background. The store only adds UIKit around it. A confirmation counts only for the exact preview
/// version whose page and four edges the views reported drawing for that crop.
struct TraceBuddyPaperVault<Frame: TraceBuddyWipeable> {
  private(set) var ledger: TraceBuddyPaperRequestLedger<Frame>
  private(set) var preview: (id: String, revision: Int, version: String, pixels: Frame, shown: Set<TraceBuddyPaperPart>)?

  init(appActive: Bool) {
    ledger = TraceBuddyPaperRequestLedger(appActive: appActive)
  }

  var appActive: Bool { ledger.appActive }
  func isCurrent(_ id: String) -> Bool { ledger.isCurrent(id) }
  func mayCapture(_ id: String, from source: TraceBuddyPaperSource) -> Bool { ledger.mayCapture(id, from: source) }

  /// A new request. Returns the ID of the one it replaced, whose bitmaps are already wiped.
  mutating func begin(id: String, source: TraceBuddyPaperSource) -> (id: String?, ended: String?) {
    let (opened, ended) = ledger.begin(id: id, source: source)
    wipe(ended)
    return (opened, ended?.id)
  }

  @discardableResult
  mutating func end(_ id: String) -> Bool {
    guard let ended = ledger.end(id) else { return false }
    wipe(ended)
    return true
  }

  /// False: too late or not wanted, and the frame is already wiped.
  mutating func deposit(_ id: String, from source: TraceBuddyPaperSource, frame: Frame) -> Bool {
    guard ledger.deposit(id, from: source, frame: frame) else {
      frame.wipe()
      return false
    }
    return true
  }

  func frame(_ id: String) -> Frame? { appActive ? ledger.frame(id) : nil }

  mutating func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard ledger.setCrop(id, revision: revision, quad: quad) else { return false }
    dropPreview()
    return true
  }

  /// The page-only preview of exactly this crop revision and its version, made once by `make`. Nil for any other.
  mutating func preview(_ id: String, revision: Int, version: () -> String, make: (Frame, TraceBuddyPaperQuad) -> Frame?) -> (pixels: Frame, version: String)? {
    guard appActive, let quad = ledger.quad(id, revision: revision), let frame = ledger.frame(id) else { return nil }
    if let preview, preview.id == id, preview.revision == revision { return (preview.pixels, preview.version) }
    dropPreview()
    guard let pixels = make(frame, quad) else { return nil }
    let made = version()
    preview = (id, revision, made, pixels, [])
    return (pixels, made)
  }

  /// A view drew `part` of this preview version.
  mutating func displayed(_ id: String, revision: Int, version: String, part: TraceBuddyPaperPart) {
    guard appActive, let current = preview, current.id == id, current.revision == revision, current.version == version else { return }
    preview?.shown.insert(part)
  }

  /// A view stopped drawing `part`.
  mutating func hidden(_ id: String, part: TraceBuddyPaperPart) {
    guard preview?.id == id else { return }
    preview?.shown.remove(part)
  }

  /// The grown-up's hold, for the exact corners, revision and preview version that is on screen in full.
  mutating func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad, version: String) -> Bool {
    guard let current = preview, current.id == id, current.revision == revision, current.version == version,
          current.shown == Set(TraceBuddyPaperPart.allCases) else { return false }
    return ledger.confirm(id, revision: revision, quad: quad)
  }

  func confirmed(_ id: String) -> Int? { ledger.confirmed(id) }

  mutating func beginPrompt(_ id: String) -> Bool { ledger.beginPrompt(id) }
  mutating func promptAnswered(_ id: String) -> Bool { ledger.promptAnswered(id) }

  /// The request this ended, already wiped. The preview is wiped either way: nothing stays drawable while inactive.
  mutating func resignedActive() -> String? {
    let ended = ledger.resignedActive()
    wipe(ended)
    dropPreview()
    return ended?.id
  }

  mutating func becameActive() { ledger.becameActive() }

  mutating func enteredBackground() -> String? {
    let ended = ledger.enteredBackground()
    wipe(ended)
    dropPreview()
    return ended?.id
  }

  private mutating func wipe(_ request: TraceBuddyPaperRequest<Frame>?) {
    guard let request else { return }
    request.frame?.wipe()
    if preview?.id == request.id { dropPreview() }
  }

  private mutating func dropPreview() {
    preview?.pixels.wipe()
    preview = nil
  }
}

/// Everything the paper review sends to JavaScript is built here, from these types only: a request or preview ID,
/// numbers, a state name or a yes or no. tests/PaperReviewChecks.swift and scripts/reef-paper-check.ts hold the module to it.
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

  /// A part's state for one crop revision. `preview` names the preview version it drew, only while showing.
  static func viewState(id: String, part: String, revision: Int, state: String, preview: String?) -> [String: Any] {
    var payload: [String: Any] = ["requestId": id, "part": part, "revision": revision, "state": state]
    if let preview { payload["preview"] = preview }
    return payload
  }

  /// True when every value is a request ID, a finite number, a bool or a short state word.
  static func isClean(_ payload: [String: Any]) -> Bool {
    payload.allSatisfy { key, value in
      switch value {
      case let text as String:
        let isID = key == "requestId" || key == "preview"
        return isID ? UUID(uuidString: text)?.uuidString == text : text.range(of: "^[a-z]{1,16}$", options: .regularExpression) != nil
      case let number as Double: return number.isFinite
      case is Int, is Bool: return true
      default: return false
      }
    }
  }
}
