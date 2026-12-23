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
  case existing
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

enum TraceBuddyCutoutIssue: String, Sendable {
  case empty, failed
  case tooMuch = "excessive"
}

/// The parts of the page-only preview that must all be drawn, from one preview version, before the crop can be
/// confirmed (TraceBuddyPaperVault.confirm says what drawn guarantees).
enum TraceBuddyPaperPart: String, CaseIterable {
  case postcard, cutout
  case page, top, right, bottom, left

  static let cropParts: [Self] = [.page, .top, .right, .bottom, .left]
}

/// One crop made off the main thread, from start to the moment the vault takes its page. The vault cancels it the
/// moment the request, the crop or the app state it was made for changes; the resampler checks it between rows. The
/// finished page waits here (`deliver`) while the main thread gets round to it, so a cancel in that gap wipes it at
/// once: the page is never outside something the vault can revoke.
final class TraceBuddyPaperCropTicket<Frame: TraceBuddyWipeable>: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false
  private var page: Frame?
  private var delivered = false

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  /// Stop the crop, and wipe its page if it is already made.
  func cancel() {
    lock.lock()
    cancelled = true
    let made = page
    page = nil
    lock.unlock()
    made?.wipe()
  }

  /// The crop finished: its page (nil if it couldn't be made) waits for the vault. Wiped at once if cancelled.
  func deliver(_ made: Frame?) {
    lock.lock()
    let keep = !cancelled && !delivered
    delivered = true
    if keep { page = made }
    lock.unlock()
    if !keep { made?.wipe() }
  }

  /// The vault takes the page on the main thread. Nil: none was made, or the ticket was cancelled.
  func take() -> Frame? {
    lock.lock()
    defer { lock.unlock() }
    let made = page
    page = nil
    return made
  }
}

/// The camera's still from the moment it is copied until the vault owns it: AVFoundation delivers the processed photo,
/// then, a moment or a long suspension later, says the capture finished, and the camera's queue and then the main
/// thread pass the result on to the vault's `deposit`. The copy waits here the whole way, registered with the vault
/// under its request, so ending that request (cancel, retake, resign, background) wipes it at once, whichever of those
/// hops it is in. Thread-safe: the camera calls `hold` and `finish` on its own queue; the vault calls `revoke` and
/// `take` on the main thread.
final class TraceBuddyPaperPendingStill<Frame: TraceBuddyWipeable>: @unchecked Sendable {
  private let lock = NSLock()
  private var frame: Frame?
  private var revoked = false
  private var finished = false

  var isRevoked: Bool {
    lock.lock()
    defer { lock.unlock() }
    return revoked
  }

  /// The processed photo. Wiped at once if the request is already gone, the capture is over or one is already held.
  func hold(_ frame: Frame) {
    lock.lock()
    let keep = !revoked && !finished && self.frame == nil
    if keep { self.frame = frame }
    lock.unlock()
    if !keep { frame.wipe() }
  }

  /// The request ended: wipe what is held now, and anything that arrives later.
  func revoke() {
    lock.lock()
    revoked = true
    let held = frame
    frame = nil
    lock.unlock()
    held?.wipe()
  }

  /// The capture finished. True when a photo now waits for the vault to take it; a failed capture wipes its copy.
  /// The photo stays here, revocable, until `take`.
  func finish(failed: Bool) -> Bool {
    lock.lock()
    finished = true
    let held = frame
    if failed { frame = nil }
    lock.unlock()
    if failed { held?.wipe() }
    return !failed && held != nil
  }

  /// The vault takes the photo, on the main thread. Nil once revoked (it is already wiped) or if none came.
  func take() -> Frame? {
    lock.lock()
    defer { lock.unlock() }
    let held = frame
    frame = nil
    return held
  }

  /// Revoked, or finished with nothing left to take: nothing here needs wiping any more.
  var isDone: Bool {
    lock.lock()
    defer { lock.unlock() }
    return revoked || (finished && frame == nil)
  }
}

/// A crop to make off the main thread: the photo, the corners, and the ticket that stops it.
struct TraceBuddyPaperCropJob<Frame: TraceBuddyWipeable>: @unchecked Sendable {
  let id: String
  let revision: Int
  let frame: Frame
  let quad: TraceBuddyPaperQuad
  let ticket: TraceBuddyPaperCropTicket<Frame>
}

/// What one review view should draw now, and the state it reports to JavaScript (nil: no request to report for).
struct TraceBuddyCutoutJob<Frame: TraceBuddyWipeable>: @unchecked Sendable {
  let page: Frame
  let ticket: TraceBuddyPaperCropTicket<Frame>
  let recovery: TraceBuddyPaperCropTicket<Frame>
}

struct TraceBuddyCutoutEditJob<Frame: TraceBuddyWipeable>: @unchecked Sendable {
  let page: Frame
  let base: Frame?
  let origin: CGPoint
  let recovery: Frame
  let ticket: TraceBuddyPaperCropTicket<Frame>
}

private struct TraceBuddyCutoutReview<Frame: TraceBuddyWipeable> {
  var ticket = TraceBuddyPaperCropTicket<Frame>()
  let recoveryTicket = TraceBuddyPaperCropTicket<Frame>()
  var recovery: Frame?
  var base: Frame?
  var baseOrigin = CGPoint.zero
  var pixels: Frame?
  var origin = CGPoint.zero
  var version: String?
  var viewer: ObjectIdentifier?
  var issue = TraceBuddyCutoutIssue.empty
}

struct TraceBuddyPaperPresentation<Frame: TraceBuddyWipeable> {
  let pixels: Frame?
  let state: String
  let preview: String?
  let report: [String: Any]?
  /// A crop the caller starts off the main thread; `TraceBuddyPaperVault.cropped` takes its result.
  let crop: TraceBuddyPaperCropJob<Frame>?
  let cutoutOrigin: CGPoint?
  let cutoutPage: Frame?

  /// What changed since the last report, for a view that reports only changes.
  var key: String { report.map { "\($0["requestId"] ?? "")|\($0["part"] ?? "")|\($0["revision"] ?? "")|\($0["resultRevision"] ?? "")|\(state)|\(preview ?? "")" } ?? "" }
}

/// The ledger and every bitmap it holds. Whatever a request, crop or preview drops is wiped here, on every path: end
/// (cancel, retake, source change, Finish, failure), a replacing request, a refused photo, a new crop, resigning
/// active and the background, including a photo still in the camera's hands and a crop still being made. The page
/// preview is made off the main thread (`present` hands out the job, `cropped` takes the result), so ending never
/// waits for it. A confirmation counts only for the exact preview version whose page and four edges are all drawn:
/// each by a view mounted in the window, at a non-zero size, while the app is active, for the current request and
/// revision. Drawn is not the same as in view: the review scrolls, and a drawn part may be scrolled out of sight.
struct TraceBuddyPaperVault<Frame: TraceBuddyWipeable> {
  private(set) var ledger: TraceBuddyPaperRequestLedger<Frame>
  /// The finished preview of one crop revision, and which view (by identity) shows each part of it.
  private(set) var preview: (id: String, revision: Int, version: String, pixels: Frame, shown: [TraceBuddyPaperPart: ObjectIdentifier])?
  /// The crop being made now, if any.
  private(set) var rendering: (id: String, revision: Int, ticket: TraceBuddyPaperCropTicket<Frame>)?
  private var resultRevision = 0
  private var cutout: TraceBuddyCutoutReview<Frame>?
  /// A revision whose crop couldn't be made, so views say so instead of trying again.
  private var failed: (id: String, revision: Int)?
  /// Stills between the camera's two callbacks, by request.
  private var pending: [(id: String, still: TraceBuddyPaperPendingStill<Frame>)] = []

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

  /// Where the camera keeps this request's still until its capture finishes; nil when no photo may be taken.
  mutating func expectStill(_ id: String, from source: TraceBuddyPaperSource) -> TraceBuddyPaperPendingStill<Frame>? {
    guard ledger.mayCapture(id, from: source) else { return nil }
    pending.removeAll { $0.still.isDone }
    let still = TraceBuddyPaperPendingStill<Frame>()
    pending.append((id, still))
    return still
  }

  /// The camera's still, taken out of its pending holder here on the main thread, so it is revocable until the vault
  /// owns it. Nil: revoked meanwhile, too late or not wanted (and wiped either way).
  mutating func deposit(_ id: String, from source: TraceBuddyPaperSource, still: TraceBuddyPaperPendingStill<Frame>) -> Frame? {
    guard let frame = still.take() else {
      pending.removeAll { $0.still.isDone }
      return nil
    }
    return deposit(id, from: source, frame: frame) ? frame : nil
  }

  /// False: too late or not wanted, and the frame is already wiped.
  mutating func deposit(_ id: String, from source: TraceBuddyPaperSource, frame: Frame) -> Bool {
    pending.removeAll { $0.still.isDone }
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

  /// One view's part of the review: what it draws and reports. `viewer` is the view's identity, so a part counts as
  /// drawn only while the view that drew it still draws it. `visible` means that view is in a window at a non-zero
  /// size; it says nothing about scrolling or clipping by the views around it. A page or edge of a revision with no preview yet
  /// starts its crop (returned in `crop`) and waits.
  mutating func present(_ viewer: ObjectIdentifier, id: String, part name: String, revision: Int, result: Int = 0, visible: Bool) -> TraceBuddyPaperPresentation<Frame> {
    func shown(_ state: String, _ pixels: Frame? = nil, preview: String? = nil, crop: TraceBuddyPaperCropJob<Frame>? = nil, cutoutOrigin: CGPoint? = nil, cutoutPage: Frame? = nil, editable: Bool? = nil) -> TraceBuddyPaperPresentation<Frame> {
      let report = id.isEmpty ? nil : TraceBuddyPaperBridge.viewState(id: id, part: name, revision: revision, state: state, preview: preview,
                                                                   result: name == "cutout" ? result : nil, editable: editable)
      return TraceBuddyPaperPresentation(pixels: pixels, state: state, preview: preview, report: report, crop: crop, cutoutOrigin: cutoutOrigin, cutoutPage: cutoutPage)
    }
    guard let part = TraceBuddyPaperPart(rawValue: name) else {
      // The whole photo, while the corners move.
      hide(viewer)
      guard visible, appActive else { return shown("concealed") }
      guard !id.isEmpty, let frame = frame(id) else { return shown("missing") }
      return shown("showing", frame)
    }
    guard visible, appActive else { hide(viewer); return shown("concealed") }
    guard !id.isEmpty, ledger.isCurrent(id) else { hide(viewer); return shown("missing") }
    // Revision 0 is "not set yet": props arrive one at a time.
    guard revision > 0 else { hide(viewer); return shown("waiting") }
    if part == .cutout {
      hide(viewer)
      guard confirmed(id) == revision, result == resultRevision, let cutout else { return shown("waiting") }
      guard let version = cutout.version else { return shown("waiting") }
      let editable = cutout.recovery != nil && cutout.issue != .tooMuch
      guard let pixels = cutout.pixels else { return shown(cutout.issue.rawValue, cutoutPage: preview?.pixels, editable: editable) }
      self.cutout?.viewer = viewer
      return shown("showing", pixels, preview: version, cutoutOrigin: cutout.origin, cutoutPage: preview?.pixels, editable: editable)
    }
    if part == .postcard && (confirmed(id) != revision || cutout != nil) { hide(viewer); return shown("missing") }
    if let current = preview, current.id == id, current.revision == revision {
      hide(viewer)
      preview?.shown[part] = viewer
      return shown("showing", current.pixels, preview: current.version)
    }
    hide(viewer)
    if let failed, failed.id == id, failed.revision == revision { return shown("failed") }
    if let rendering, rendering.id == id, rendering.revision == revision { return shown("waiting") }
    guard let quad = ledger.quad(id, revision: revision), let frame = ledger.frame(id) else { return shown("failed") }
    dropPreview()
    let ticket = TraceBuddyPaperCropTicket<Frame>()
    rendering = (id, revision, ticket)
    return shown("waiting", crop: TraceBuddyPaperCropJob(id: id, revision: revision, frame: frame, quad: quad, ticket: ticket))
  }

  /// A crop finished and its page waits in the job's ticket. True when it is now the preview (or a failure to show);
  /// a crop for anything that has since changed is wiped and dropped.
  mutating func cropped(_ job: TraceBuddyPaperCropJob<Frame>, version: String) -> Bool {
    guard let current = rendering, current.ticket === job.ticket, !job.ticket.isCancelled, appActive,
          ledger.quad(job.id, revision: job.revision) != nil else {
      job.ticket.cancel()
      return false
    }
    rendering = nil
    if let pixels = job.ticket.take() {
      preview = (job.id, job.revision, version, pixels, [:])
    } else {
      failed = (job.id, job.revision)
    }
    return true
  }

  /// The grown-up's hold, for the exact corners, revision and preview version, while the page and all four edges are
  /// drawn from that version (see the type's note: mounted and drawn, not necessarily scrolled into view).
  mutating func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad, version: String) -> Bool {
    guard let current = preview, current.id == id, current.revision == revision, current.version == version,
          Set(current.shown.keys).isSuperset(of: TraceBuddyPaperPart.cropParts) else { return false }
    return ledger.confirm(id, revision: revision, quad: quad)
  }

  func postcard(_ id: String, revision: Int, version: String) -> Frame? {
    guard appActive, confirmed(id) == revision, cutout == nil, let preview,
          preview.id == id, preview.revision == revision, preview.version == version,
          preview.shown[.postcard] != nil else { return nil }
    return preview.pixels
  }

  /// Replaces the result for the exact approved crop, or switches back to the still.
  /// The cutout worker sees only the approved page, never the camera frame.
  mutating func selectResult(_ id: String, revision: Int, cropVersion: String, result: Int, moving: Bool) -> Bool {
    guard appActive, confirmed(id) == revision, let preview, preview.id == id,
          preview.revision == revision, preview.version == cropVersion, result > resultRevision else { return false }
    dropCutout()
    self.preview?.shown[.postcard] = nil
    resultRevision = result
    if moving { cutout = TraceBuddyCutoutReview() }
    return true
  }

  func cutoutJob() -> TraceBuddyCutoutJob<Frame>? {
    guard let preview, let cutout else { return nil }
    return TraceBuddyCutoutJob(page: preview.pixels, ticket: cutout.ticket, recovery: cutout.recoveryTicket)
  }

  mutating func extracted(_ job: TraceBuddyCutoutJob<Frame>, version: String, issue: TraceBuddyCutoutIssue = .empty, origin: CGPoint = .zero) -> Bool {
    guard cutout?.ticket === job.ticket, !job.ticket.isCancelled else {
      job.ticket.cancel()
      job.recovery.cancel()
      return false
    }
    let base = job.ticket.take()
    cutout?.base = base
    cutout?.baseOrigin = origin
    cutout?.recovery = job.recovery.take()
    cutout?.pixels = base
    cutout?.origin = origin
    cutout?.version = version
    cutout?.issue = issue
    return true
  }

  mutating func editCutout(_ id: String, revision: Int, previous: Int, result: Int) -> TraceBuddyCutoutEditJob<Frame>? {
    guard appActive, confirmed(id) == revision, let page = preview?.pixels, let current = cutout,
          let recovery = current.recovery, current.issue != .tooMuch, current.version != nil, previous == resultRevision,
          result > previous else { return nil }
    let ticket = TraceBuddyPaperCropTicket<Frame>()
    current.ticket.cancel()
    if current.pixels !== current.base { current.pixels?.wipe() }
    cutout?.ticket = ticket
    cutout?.pixels = nil
    cutout?.version = nil
    cutout?.viewer = nil
    resultRevision = result
    return TraceBuddyCutoutEditJob(page: page, base: current.base, origin: current.baseOrigin,
                                   recovery: recovery, ticket: ticket)
  }

  mutating func edited(_ job: TraceBuddyCutoutEditJob<Frame>, version: String, issue: TraceBuddyCutoutIssue,
                       origin: CGPoint, useBase: Bool) -> Bool {
    guard cutout?.ticket === job.ticket, !job.ticket.isCancelled else {
      job.ticket.cancel()
      return false
    }
    cutout?.pixels = useBase ? job.base : job.ticket.take()
    cutout?.origin = origin
    cutout?.version = version
    cutout?.issue = issue
    return true
  }

  func cutoutPixels(_ id: String, revision: Int, version: String) -> Frame? {
    guard appActive, confirmed(id) == revision, let cutout, cutout.version == version,
          cutout.viewer != nil else { return nil }
    return cutout.pixels
  }

  func confirmed(_ id: String) -> Int? { ledger.confirmed(id) }

  mutating func beginPrompt(_ id: String) -> Bool { ledger.beginPrompt(id) }
  mutating func promptAnswered(_ id: String) -> Bool { ledger.promptAnswered(id) }

  /// The request this ended, already wiped (with any still waiting for it). Everything drawable goes either way:
  /// nothing shows while inactive. A request kept through its own camera prompt has no still: none is taken then.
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

  /// A view no longer shows the part it showed.
  private mutating func hide(_ viewer: ObjectIdentifier) {
    if cutout?.viewer == viewer { cutout?.viewer = nil }
    guard let shown = preview?.shown else { return }
    preview?.shown = shown.filter { $0.value != viewer }
  }

  private mutating func wipe(_ request: TraceBuddyPaperRequest<Frame>?) {
    guard let request else { return }
    request.frame?.wipe()
    // Revoked stills hold nothing; they leave the list at the next request's photo.
    for entry in pending where entry.id == request.id { entry.still.revoke() }
    if preview?.id == request.id || rendering?.id == request.id || failed?.id == request.id { dropPreview() }
  }

  private mutating func dropCutout() {
    guard let current = cutout else { return }
    current.ticket.cancel()
    current.recoveryTicket.cancel()
    current.recovery?.wipe()
    if current.pixels !== current.base { current.pixels?.wipe() }
    current.base?.wipe()
    cutout = nil
  }

  private mutating func dropPreview() {
    dropCutout()
    resultRevision = 0
    rendering?.ticket.cancel()
    rendering = nil
    failed = nil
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
  static func viewState(id: String, part: String, revision: Int, state: String, preview: String?, result: Int? = nil, editable: Bool? = nil) -> [String: Any] {
    var payload: [String: Any] = ["requestId": id, "part": part, "revision": revision, "state": state]
    if let preview { payload["preview"] = preview }
    if let result { payload["resultRevision"] = result }
    if let editable { payload["editable"] = editable }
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
