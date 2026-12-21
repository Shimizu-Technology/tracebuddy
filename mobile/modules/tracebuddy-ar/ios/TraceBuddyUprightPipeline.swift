@preconcurrency import AVFoundation
import CoreVideo
import Foundation
import Metal
import simd

// The upright page's frames, from the camera to the GPU, without UIKit, so tests/UprightPageCheck.swift runs this exact
// path on a Mac. Nothing here runs on the main thread: the view only says what to show and hears what happened.

/// At most `slots` passes on the GPU at once. A frame that finds none free is dropped, never waited for.
final class TraceBuddyFrameGate: Sendable {
  private let slots: DispatchSemaphore

  init(slots: Int) {
    self.slots = DispatchSemaphore(value: slots)
  }

  /// Takes a slot if one is free, without waiting.
  func enter() -> Bool {
    slots.wait(timeout: .now()) == .success
  }

  func leave() {
    slots.signal()
  }
}

/// One pass's place in the gate, given back exactly once: when the GPU has run a committed pass, or when the pass is
/// never committed.
final class TraceBuddyPassSlot: @unchecked Sendable {
  private let lock = NSLock()
  private let gate: TraceBuddyFrameGate
  private var sent = false
  private var held = true

  init(_ gate: TraceBuddyFrameGate) {
    self.gate = gate
  }

  func committed() {
    lock.withLock { sent = true }
  }

  /// From the buffer's completed handler. True only for a committed pass, the first time.
  func release() -> Bool {
    let mine = lock.withLock {
      guard held, sent else { return false }
      held = false
      return true
    }
    if mine { gate.leave() }
    return mine
  }

  /// The pass won't be committed.
  func abandon() {
    let mine = lock.withLock {
      guard held, !sent else { return false }
      held = false
      return true
    }
    if mine { gate.leave() }
  }
}

/// The frames of the one camera session, on their way to the upright page. It holds at most one, and none while closed.
final class TraceBuddyUprightFeed: @unchecked Sendable {
  private let lock = NSLock()
  private var turn: AVCaptureVideoOrientation?
  /// The showing that frames offered now belong to: the pipeline's close count, set as it closes (#182).
  private var owner = 0
  private var latest: (frame: TraceBuddyHeld<CVPixelBuffer>, turn: AVCaptureVideoOrientation, owner: Int, captured: UInt64?)?
  private var scheduled = false
  private let deliver: @Sendable () -> Void

  /// `deliver` asks for `nextFrame`, once for any number of frames offered before it does.
  init(deliver: @escaping @Sendable () -> Void) {
    self.deliver = deliver
  }

  /// Frames turned any other way are ignored: the corners were marked in a picture that was this way up.
  func open(for turn: AVCaptureVideoOrientation) {
    lock.lock()
    defer { lock.unlock() }
    if self.turn != turn { latest = nil }
    self.turn = turn
  }

  /// `owner`, from the pipeline's own close: frames offered from now on belong to the next showing.
  func close(owner: Int? = nil) {
    lock.lock()
    defer { lock.unlock() }
    turn = nil
    latest = nil
    if let owner { self.owner = owner }
  }

  /// The waiting frame, the way it was turned when it came and the showing it came in, so the pipeline can check both
  /// against the page's (#182).
  /// `captured`: when the camera took it, on the host clock in nanoseconds, or nil if that couldn't be read (#119).
  func nextFrame() -> (frame: CVPixelBuffer, turn: AVCaptureVideoOrientation, owner: Int, captured: UInt64?)? {
    lock.lock()
    defer { lock.unlock() }
    scheduled = false
    defer { latest = nil }
    return latest.map { ($0.frame.value, $0.turn, $0.owner, $0.captured) }
  }

  /// On the engine's frame queue. `clock`: the capture session's synchronization clock, which stamps its frames; the
  /// stamp is converted from it to the host clock the screen's presentations use (#119 review).
  func offer(_ sampleBuffer: CMSampleBuffer, turn: AVCaptureVideoOrientation, clock: AnyObject?) {
    guard let frame = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    offer(frame, turn: turn, captured: TraceBuddyUprightPipeline.hostNanos(of: CMSampleBufferGetPresentationTimeStamp(sampleBuffer), on: clock))
  }

  /// A newer frame replaces one not drawn yet, so none pile up. `captured`: nil when its time is unknown, which only
  /// matters to following: such a frame is never shown with the Fish.
  func offer(_ frame: CVPixelBuffer, turn: AVCaptureVideoOrientation, captured: UInt64? = nil) {
    lock.lock()
    defer { lock.unlock() }
    guard self.turn == turn else { return }
    latest = (TraceBuddyHeld(frame), turn, owner, captured)
    guard !scheduled else { return }
    scheduled = true
    deliver()
  }
}

/// What a pass draws into: the layer's next drawable on a device, a plain texture in the Mac check.
struct TraceBuddyUprightTargetTexture {
  let texture: MTLTexture
  let drawable: MTLDrawable?
}

protocol TraceBuddyUprightTarget: AnyObject, Sendable {
  /// On the render queue. Nil when there is nothing to draw into now.
  func nextTarget() -> TraceBuddyUprightTargetTexture?
}

/// What the view hears, each for the showing it names (`ticket`). Only changes are sent, never one per frame.
enum TraceBuddyUprightEvent: Sendable, Equatable {
  /// The first pass of this showing is on the screen.
  case shown(ticket: Int)
  /// Passes keep failing: no drawable, or the GPU didn't draw.
  case failed(ticket: Int)
  /// Following the page (#119) changed for the run `session`: only changes are sent.
  case follow(session: Int, phase: TraceBuddyFollowPhase)
  /// The Fish should have left the screen and no pass without it has reached the screen yet (a stuck display or no
  /// drawable): cover the page until one does, rather than leave a Fish that isn't continuous any more (#119 review).
  /// The cover is the newest page the screen confirmed without the Fish (`coverPicture`), laid over the Metal layer so
  /// it needs no drawable; black only when there is no such page yet (#218 review). Sent again when that page changes.
  /// The view reads `coverState` when it arrives rather than trust this value, which may be for an earlier showing or
  /// turn by then.
  case veil(Bool)
}

/// Follow the sheet as it moves (#119): what the view asks for, from the grown-up's confirmed fit.
struct TraceBuddyFollowRequest: Equatable, Sendable {
  /// One run, from a Looks right to a pause or a loss. A new number starts afresh.
  let session: Int
  /// The confirmed fit: corners clockwise from the page's top left, 0 to 1 down the picture as it is shown.
  let corners: [CGPoint]
  /// The sheet in millimetres.
  let page: CGSize
  let guide: TraceBuddyGuideShape
  let fade: Double
  let ink: SIMD3<Float>
}

/// Whether a page leaving the screen keeps its last frame for when it comes back. Only a paused page that is still
/// asked for and hasn't failed does: otherwise one camera buffer would stay held for nothing (#182).
func traceBuddyUprightKeepsLast(frozen: Bool, visible: Bool, page: Bool, failed: Bool) -> Bool {
  frozen && visible && page && !failed
}

/// What covers the page in the view (#218 review). `uncovered`: the showing's first frame is on the screen. `veiled`:
/// the pipeline asks for the page to be covered. `picture`: the view holds the kept page without the Fish. The page
/// shows over the Metal layer while a cover is asked for and there is one; black covers it before the first frame, and
/// while a cover is asked for and there is no page to show.
func traceBuddyCoverLayers(uncovered: Bool, veiled: Bool, picture: Bool) -> (page: Bool, black: Bool) {
  let page = uncovered && veiled && picture
  return (page, !uncovered || (veiled && !picture))
}

/// What the view's cover holds after a cover update (#218 re-check 4): the pipeline's state read now, never the event's
/// value. A new picture replaces the one held. With none, the one held stays only for the same showing and turn, so an
/// update after a turn or a new showing never shows an old page: black until the new owner's page is ready. Nothing is
/// held once the cover lifts.
func traceBuddyCoverUpdate<Picture>(held: (owner: TraceBuddyDisplayOwner?, picture: Picture?),
                                    now: (covered: Bool, picture: Picture?, owner: TraceBuddyDisplayOwner?))
  -> (veiled: Bool, owner: TraceBuddyDisplayOwner?, picture: Picture?) {
  guard now.covered else { return (false, now.owner, nil) }
  return (true, now.owner, now.picture ?? (held.owner == now.owner ? held.picture : nil))
}

/// The showing on screen and the way it is turned: what the cover, and the page it shows, belong to (#218 review). A
/// close, a new showing or a turn makes a new one, and everything asked for the old one (a page to keep, a redraw, a
/// screen's answer, the view's picture) is let go.
struct TraceBuddyDisplayOwner: Hashable, Sendable {
  let ticket: Int
  let closes: Int
  let turn: AVCaptureVideoOrientation
  /// Turns so far: turned away and back is a new one, so nothing drawn before it is taken for a page of this one.
  let turns: Int
}

/// The one token a pass (#119) carries to the screen and back: the showing and turn it was drawn for, and for a pass
/// with the Fish the run it was drawn in, and how many passes without the Fish had been committed before it. Each
/// step that can change the cover (the page kept, the screen's answer, a redraw asked for again, the view's picture)
/// checks it against the current one in the same step that applies it, as a finished pass counts only for the
/// showing that drew it (#182, #218 review).
struct TraceBuddyFollowOwner: Equatable, Sendable {
  let display: TraceBuddyDisplayOwner
  /// The run, for a pass with the Fish: only its own run takes its answer as tracking.
  let session: Int?
  let covers: Int

  var ticket: Int { display.ticket }
  var closes: Int { display.closes }
  var turn: AVCaptureVideoOrientation { display.turn }
}

/// The cover (#218 review), for the showing and turn on screen now. Visible: nothing over the page. Hiding: a Fish
/// that has to go is still on the screen, and a page without it is on its way; it is drawn again at most
/// `retriesAllowed` times if the screen drops it. Covered: the newest page the screen confirmed without the Fish for
/// this showing and turn is laid over the page, or black while there is none. Only a page without the Fish, or a
/// fresh, trusted pair, reaching the screen for this showing and turn makes it Visible again.
struct TraceBuddyCover: Equatable, Sendable {
  enum Phase: Equatable, Sendable { case visible, hiding, covered }
  static let retriesAllowed = 2

  private(set) var phase = Phase.visible
  /// Redraws asked for again since the Fish had to go, after the screen dropped one.
  private(set) var retries = 0

  var covered: Bool { phase == .covered }

  /// The Fish has to go: Hiding, unless already Hiding or Covered.
  mutating func hide() {
    if phase == .visible { phase = .hiding }
  }

  /// Returns true if the cover goes up now.
  mutating func cover() -> Bool {
    defer { phase = .covered }
    return phase != .covered
  }

  /// The screen dropped the page without the Fish: true if it may be drawn again, false once the retries are used up,
  /// when the page is covered instead.
  mutating func retry() -> Bool {
    guard retries < Self.retriesAllowed else { return false }
    retries += 1
    return true
  }

  /// Returns true if the cover comes down now.
  mutating func show() -> Bool {
    defer { self = TraceBuddyCover() }
    return phase == .covered
  }
}

/// Points in a pass the checks can wait on or hold (UprightPageCheck.swift). The app sets no probe.
enum TraceBuddyUprightProbe: Sendable {
  /// On the queue, once a camera frame is taken from the feed and before it is checked against the page.
  case dequeued
  /// On the queue, as a kept frame dropped earlier is about to be drawn again.
  case redrawing
  /// On the queue, just after a pass is submitted to the GPU.
  case committed
  /// On Metal's thread, as a committed pass ends, before it gives back its slot.
  case completing
  /// On Metal's thread, once the ended pass is queued to be finished.
  case queued
  /// On the queue, once the finished pass has been judged against the showing on screen.
  case judged
  /// On the queue, when everything the finished pass does is done.
  case finished
  /// On the queue, once a followed frame (#119) has been judged, whatever the verdict.
  case followed
  #if TRACEBUDDY_PAGE_FOLLOW_CHECK
  /// After encoding a Fish pass, before the commit decision. The check advances the injected clock here.
  case beforeFollowCommit
  #endif
  /// On the follow queue, as a presentation report arrives, with no lock held, before the one step that checks its
  /// showing, turn and run and applies it: the checks hold it here to change them under it.
  case followShowingRead
  /// On the follow queue, once the screen's answer for a followed pair, or a deadline, has been judged.
  case followTimed
  /// On the follow queue, once the screen's answer for a pass without the Fish has been heard.
  case screened
}

/// Draws each camera frame the feed delivers, on its own serial queue (#115 review). The main thread only opens and closes
/// it: after `close` returns, no further pass is committed, so nothing reaches the GPU once the app is leaving.
///
/// Following the page (#119) keeps its rules (TraceBuddyFollowJudge) under their own lock and runs their deadlines on
/// their own queue: a pass may wait for a drawable or the GPU, and a deadline never waits behind it (#119 review).
final class TraceBuddyUprightPipeline: @unchecked Sendable {
  /// Two passes on the GPU while the third frame is drawn into: more only adds delay.
  static let framesInFlight = 2
  /// Passes that fail in a row before the page is given up.
  static let failuresAllowed = 5
  /// The page is showing, the camera is live, and no frame has reached the screen for this long.
  static let stallSeconds = 2.0
  /// Refreshes allowed, once the Fish must leave the screen, for a pass without it to get there: past them the page is
  /// covered until one does (#119 review). Two: the next refresh, and one more for a pass already queued ahead of it.
  static let hideRefreshes: UInt64 = 2

  private let target: TraceBuddyUprightTarget
  private let queue: DispatchQueue
  /// Following's deadlines and the screen's answers (#119).
  private let followQueue: DispatchQueue
  private let gate: TraceBuddyFrameGate
  private let events: @Sendable (TraceBuddyUprightEvent) -> Void
  private let probe: (@Sendable (TraceBuddyUprightProbe, Int) -> Void)?
  private let failsPass: (@Sendable (Int) -> Bool)?
  // Following (#119). Each is nil in the app, which uses Vision, the host clock, the drawable's own presented time and
  // a timer on the follow queue; the checks drive frame timing through them.
  private let makeTracker: () -> TraceBuddyPageTracking
  private let clock: @Sendable () -> UInt64
  /// The screen's answer for a pass, and whether that pass carries the Fish.
  private let display: ((MTLDrawable?, Bool, @escaping @Sendable (UInt64?) -> Void) -> Void)?
  private let timer: (@Sendable (UInt64) -> Void)?
  /// Made in `init` and never replaced. It exists before the renderer: the camera may start first.
  private(set) var feed: TraceBuddyUprightFeed!

  // Under `lock`: set from the main thread, read here.
  private let lock = NSLock()
  private var ticket = 0
  private var open = false
  private var page: TraceBuddyUprightPage?
  private var turn = AVCaptureVideoOrientation.portrait
  /// Bumped by each change of `turn` (#218 review).
  private var turns = 0
  private var follow: TraceBuddyFollowRequest?
  /// Nanoseconds from drawing a pass to the screen's next refresh: the view sets it from the screen.
  private var refresh: UInt64 = 16_666_667
  private var lastAlive = DispatchTime.now()
  /// Bumped by each `close`. A frame kept on the queue carries the one it was drawn in, so a cleanup that runs late
  /// lets go only of frames from before its close, never a newer showing's (#182).
  private var closes = 0
  /// Frames drawn in showings up to this many closes were let go by a close that kept none: never drawn again, even
  /// before that close's cleanup has run (#182).
  private var discarded = -1

  // On the queue only.
  private var renderer: TraceBuddyUprightRenderer?
  /// The last frame drawn and the way it was turned: Pause keeps it, and a resized page is drawn again from it. While
  /// following, only a page the screen really showed is kept, and only without its Fish and without the camera's frame:
  /// the GPU's own copy, drawn again straight (`transform` the identity), newer `captured` replacing older (#119 review).
  private var last: (picture: TraceBuddyUprightPicture, turn: AVCaptureVideoOrientation, turns: Int, closes: Int, transform: simd_float3x3?, captured: UInt64?)?
  /// Passes without the Fish on their way to the screen (`covers` numbers), each with the page it drew, so the screen's
  /// answer can confirm that page (#218 review). Let go when the screen answers, and bounded: a screen that never
  /// answers (the Mac checks' plain textures) holds at most `drawnKept` of them.
  private var drawn: [(pass: Int, picture: TraceBuddyUprightPicture, owner: TraceBuddyDisplayOwner, transform: simd_float3x3?)] = []
  private static let drawnKept = framesInFlight + 2
  /// The size of the last pass drawn.
  private var lastSize: (width: Int, height: Int)?
  /// The newest page the screen confirmed showing without the Fish (#218 review), for the showing and turn it was shown
  /// in, ranked by when it showed: what the cover shows. A pass the screen didn't confirm never replaces it. It may be
  /// the camera's frame of a fixed page, until following starts, or a page private to the GPU while nothing needs it
  /// readable: it is made readable (`still`) when a cover may need it.
  private var confirmed: (picture: TraceBuddyUprightPicture, owner: TraceBuddyDisplayOwner, shown: UInt64, transform: simd_float3x3?)?
  private var failures = 0
  private var failing: Int?
  private var announced: Int?
  /// The kept frame was dropped while the GPU was busy, in the showing between this many closes and the next.
  private var redrawWanted: Int?
  /// Frames let go because the GPU still had `framesInFlight` passes. For the checks.
  private(set) var dropped = 0
  /// Texture cache flushes. For the checks.
  private(set) var flushes = 0
  /// Camera frames wrapped as Metal textures. For the checks.
  private(set) var pictures = 0

  // Under `followLock` (#119). When both are needed, `lock` is taken first.
  private let followLock = NSLock()
  private var run: TraceBuddyFollowRun?
  /// A page without the Fish is to be drawn, once no pair on its way can show the newly checked place instead.
  private var hidePending = false
  /// Passes with the Fish committed and not yet answered for by the screen, from any run.
  private var fishInFlight = 0
  /// Passes without the Fish committed so far. A pass with the Fish committed before the latest of them is covered by
  /// it on the screen: its page doesn't stay there (#218 review).
  private var covers = 0
  /// The newest pass with the Fish: `covers` when it was committed, and when its answer is due at the latest.
  private var latestFish: (covers: Int, due: UInt64)?
  /// Passes with the Fish not yet answered for, by the showing and turn they were drawn for.
  private var fishFor: [TraceBuddyDisplayOwner: Int] = [:]
  /// The showing and turn on screen now, nil while closed: everything below is theirs.
  private var onScreen: TraceBuddyDisplayOwner?
  private var cover = TraceBuddyCover()
  /// `confirmed`, readable by the processor, while a cover may need it: what `coverPicture` reads.
  private var still: (picture: TraceBuddyUprightPicture, owner: TraceBuddyDisplayOwner, shown: UInt64)?
  /// A page the processor can read may be kept (`still`, `last`, the pool): let go once nothing needs one.
  private var readableKept = false
  /// The newest pass the screen has shown, by when, and whether it carried the Fish.
  private var screen: (at: UInt64, fish: Bool)?
  /// When the page is covered if the Fish is still on the screen by then.
  private var veilDue: UInt64?
  /// `hideRefreshes` refreshes.
  private var hideAllowance: UInt64 = 2 * 16_666_667
  private var tickTimer: DispatchSourceTimer?

  /// `queue` is the pipeline's own serial queue; `events` runs on it or on the follow queue. `probe` and `failsPass` are
  /// for the checks, with the pass's ticket: `failsPass` returning true makes a pass the GPU ran count as one it failed.
  /// `tracker`, `clock`, `display` and `timer` are for the checks too: a tracker that answers known corners, a clock
  /// they set, the screen's answer for each pass, and the time the next deadline is due, which they run themselves
  /// with `tickFollow`.
  init(target: TraceBuddyUprightTarget, queue: DispatchQueue, gate: TraceBuddyFrameGate = TraceBuddyFrameGate(slots: framesInFlight),
       probe: (@Sendable (TraceBuddyUprightProbe, Int) -> Void)? = nil, failsPass: (@Sendable (Int) -> Bool)? = nil,
       tracker: (() -> TraceBuddyPageTracking)? = nil, clock: (@Sendable () -> UInt64)? = nil,
       display: ((MTLDrawable?, Bool, @escaping @Sendable (UInt64?) -> Void) -> Void)? = nil, timer: (@Sendable (UInt64) -> Void)? = nil,
       events: @escaping @Sendable (TraceBuddyUprightEvent) -> Void) {
    self.target = target
    self.gate = gate
    self.queue = queue
    followQueue = DispatchQueue(label: "\(queue.label).follow", qos: .userInteractive)
    self.probe = probe
    self.failsPass = failsPass
    makeTracker = tracker ?? { TraceBuddyVisionPageTracker() }
    self.clock = clock ?? { TraceBuddyUprightPipeline.hostNanos() }
    self.display = display
    self.timer = timer
    self.events = events
    feed = TraceBuddyUprightFeed { [weak self] in
      guard let self else { return }
      self.queue.async { self.drawNext() }
    }
  }

  /// Compiles the shader on the queue. `done` runs there, with whether the page can be drawn at all.
  func build(device: MTLDevice, done: @escaping @Sendable (Bool) -> Void) {
    queue.async {
      if self.renderer == nil { self.renderer = try? TraceBuddyUprightRenderer(device: device) }
      done(self.renderer != nil)
    }
  }

  // MARK: From the main thread

  /// Shows `page` for the showing `ticket`. Passes may be committed until `close`.
  func show(_ page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation, ticket: Int) {
    lock.lock()
    defer { lock.unlock() }
    if !open || self.ticket != ticket { lastAlive = .now() }
    open = true
    self.page = page
    if self.turn != turn { turns += 1 }
    self.turn = turn
    self.ticket = ticket
    let owner = TraceBuddyDisplayOwner(ticket: ticket, closes: closes, turn: turn, turns: turns)
    followLock.withLock { adopt(owner) }
  }

  /// No pass is committed after this returns. It waits at most for a commit already under way, never for the GPU.
  /// `keepLast` keeps a paused frame for when the page comes back.
  func close(keepLast: Bool) {
    lock.lock()
    open = false
    page = nil
    let closing = closes
    closes += 1
    if !keepLast { discarded = closing }
    // Under the lock, so a frame offered from here on belongs to the next showing.
    feed.close(owner: closes)
    // The page left the screen, and its Fish with it: following isn't continuous until a fresh pair shows (#119). In
    // the same step, so no screen's answer sees the page closed with its cover still its own (#218 review).
    followLock.withLock {
      adopt(nil)
      if let run { changed(run, run.judge.hide()) }
    }
    lock.unlock()
    queue.async {
      // A page shown again before this runs may already have drawn a frame: that one stays.
      if !keepLast, let last = self.last, last.closes <= closing { self.last = nil }
      if let confirmed = self.confirmed, confirmed.owner.closes <= closing { self.confirmed = nil }
      // Their answers can't confirm anything now: the showing they were drawn for is gone.
      self.drawn.removeAll { $0.owner.closes <= closing }
      if let wanted = self.redrawWanted, wanted <= closing { self.redrawWanted = nil }
      // Nothing kept for the page coming back: no page drawn so far is handed out again with its pixels (#218 review).
      if !keepLast { self.renderer?.plainPages.purge() } else { self.releaseReadable() }
      self.flush()
    }
  }

  /// The host clock that stamps camera frames and the screen's presentations, in nanoseconds.
  static func hostNanos() -> UInt64 {
    DispatchTime.now().uptimeNanoseconds
  }

  /// A capture stamp on `clock` (the capture session's synchronization clock) in host nanoseconds: the clock of
  /// `hostNanos()` and of the screen's presentation times. Nil for a stamp that isn't a number, or no clock (#119 review).
  static func hostNanos(of stamp: CMTime, on clock: AnyObject?) -> UInt64? {
    guard let clock, stamp.isNumeric else { return nil }
    let host = CMSyncConvertTime(stamp, from: clock, to: CMClockGetHostTimeClock())
    guard host.isNumeric, host.value >= 0 else { return nil }
    var base = mach_timebase_info_data_t()
    guard mach_timebase_info(&base) == KERN_SUCCESS, base.denom > 0 else { return nil }
    let wide = CMClockConvertHostTimeToSystemUnits(host).multipliedFullWidth(by: UInt64(base.numer))
    guard wide.high < UInt64(base.denom) else { return nil }
    return UInt64(base.denom).dividingFullWidth(wide).quotient
  }

  /// Follow the sheet (#119), or stop with nil. A new session starts afresh from its confirmed fit; the same session
  /// only takes the new fade.
  func follow(_ request: TraceBuddyFollowRequest?) {
    lock.withLock { follow = request }
    followQueue.async { self.syncRun() }
  }

  /// The screen's refresh, so a pass is expected on it a refresh after it is drawn.
  func setRefresh(nanoseconds: UInt64) {
    let value = max(1, nanoseconds)
    lock.withLock { refresh = value }
    followLock.withLock { hideAllowance = value * Self.hideRefreshes }
  }

  /// Runs a deadline the checks' `timer` was told of.
  func tickFollow() {
    followQueue.async { self.tick() }
  }

  /// For the checks: the run's judge.
  func followJudge() -> TraceBuddyFollowJudge? {
    followLock.withLock { run?.judge }
  }

  /// For the checks: whether the newest pass the screen showed carried the Fish, and whether the page is covered.
  var followScreen: (fish: Bool, veiled: Bool) {
    followLock.withLock { (screen?.fish == true, cover.covered) }
  }

  /// The page to cover the screen with (#218 review): the newest page the screen confirmed without the Fish for the
  /// showing and turn on screen now, read back as a picture the view lays over the Metal layer, so covering never waits
  /// for a drawable. Only while a run or a cover may need it; nil when there is none, or this GPU keeps it where the
  /// processor can't read it: the cover is black then. From any thread.
  func coverPicture() -> CGImage? {
    coverState().picture
  }

  /// What the view shows over the page now (#218 review), in one look: whether it is covered, the page to cover it with,
  /// and the showing and turn they belong to. The view applies this, not the event that sent it, so an event that
  /// arrives after the showing or turn changed can't put up an old cover or an old page. From any thread.
  func coverState() -> (covered: Bool, picture: CGImage?, owner: TraceBuddyDisplayOwner?) {
    // Held while it is read, so its texture can't go back to the pool and be drawn into meanwhile.
    let now: (covered: Bool, page: TraceBuddyUprightPicture?, owner: TraceBuddyDisplayOwner?) = followLock.withLock {
      let wanted = cover.covered || run != nil
      let page = still.flatMap { $0.owner == onScreen && wanted ? $0.picture : nil }
      return (cover.covered, page, onScreen)
    }
    return (now.covered, now.page.flatMap(Self.image), now.owner)
  }

  private static func image(of page: TraceBuddyUprightPicture) -> CGImage? {
    let texture = page.texture
    guard texture.storageMode == .shared, texture.pixelFormat == .bgra8Unorm else { return nil }
    let width = texture.width, height = texture.height, row = width * 4
    var bytes = Data(count: row * height)
    bytes.withUnsafeMutableBytes { buffer in
      guard let base = buffer.baseAddress else { return }
      texture.getBytes(base, bytesPerRow: row, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
    }
    guard let provider = CGDataProvider(data: bytes as CFData), let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
    return CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: row, space: space,
                   bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue),
                   provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
  }

  #if TRACEBUDDY_PAGE_FOLLOW_CHECK
  /// The sequence check drives the same commit and report paths with a tiny Metal target and a fake screen.
  struct CheckPresentation: Sendable {
    let ticket: Int
    let turn: AVCaptureVideoOrientation
    let captured: UInt64?
    let expected: UInt64
  }

  private var checkDisplay: (@Sendable (CheckPresentation, @escaping @Sendable (UInt64?) -> Void) -> Void)?

  func configureSequenceCheck(renderer: TraceBuddyUprightRenderer,
                              display: @escaping @Sendable (CheckPresentation, @escaping @Sendable (UInt64?) -> Void) -> Void) {
    queue.sync {
      self.renderer = renderer
      self.checkDisplay = display
    }
  }

  func settleFollowForSequenceCheck() {
    followQueue.sync {}
  }

  func hasReadablePageForSequenceCheck() -> Bool {
    queue.sync {
      last?.picture.isReadable == true || followLock.withLock { still != nil }
        || renderer?.plainPages.returnedTexturesForPageFollowCheck().contains { $0.storageMode == .shared } == true
    }
  }

  /// Inspect only after the fake screen and both queues have finished, with no more frames coming.
  func pageTexturesForPageFollowCheck() -> (retained: [MTLTexture], pooled: [MTLTexture]) {
    queue.sync {
      let coverTexture = followLock.withLock { still?.picture.texture }
      return ([last?.picture.texture, coverTexture].compactMap { $0 }, renderer?.plainPages.returnedTexturesForPageFollowCheck() ?? [])
    }
  }
  #endif

  /// For the checks: everything already asked of both queues, and what that asked of them in turn, has run.
  func settle() {
    for _ in 0..<3 {
      followQueue.sync {}
      queue.sync {}
    }
  }

  /// The live picture starts (again) now: a stall is counted from here.
  func markAlive() {
    lock.lock()
    defer { lock.unlock() }
    lastAlive = .now()
  }

  /// When the stall clock last started. For the checks.
  var aliveSince: DispatchTime {
    lock.lock()
    defer { lock.unlock() }
    return lastAlive
  }

  /// Whether no frame has reached the screen for `stallSeconds` since the last one, or since `markAlive`.
  func stalled(now: DispatchTime = .now()) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard open else { return false }
    return Double(now.uptimeNanoseconds &- lastAlive.uptimeNanoseconds) / 1e9 >= Self.stallSeconds
  }

  /// Draws the kept frame again with the current page: after a resize, or when a paused page comes back. While
  /// following, drawing again is never a new pair: the Fish goes until a fresh one shows (#119 review).
  func redraw() {
    queue.async { self.redrawNow() }
  }

  // MARK: On the queue

  private func current() -> (page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation, turns: Int, ticket: Int, closes: Int, discarded: Int, follow: TraceBuddyFollowRequest?)? {
    lock.lock()
    defer { lock.unlock() }
    guard open, let page else { return nil }
    return (page, turn, turns, ticket, closes, discarded, follow)
  }

  /// Whether a pass for `ticket`, turned `turn`, belongs to the showing on screen now. Under `lock`.
  private func belongs(_ ticket: Int, _ turn: AVCaptureVideoOrientation) -> Bool {
    open && self.ticket == ticket && self.turn == turn
  }

  /// Whether a pass drawn for `turns` still belongs to the showing on screen now, turned the same way since. Under `lock`.
  private func belongs(_ ticket: Int, _ turn: AVCaptureVideoOrientation, _ turns: Int) -> Bool {
    belongs(ticket, turn) && self.turns == turns
  }

  private func drawNext() {
    guard let next = feed.nextFrame() else { return }
    probe?(.dequeued, next.owner)
    guard let now = current(), let renderer else { return }
    // A frame offered before a close belongs to the showing it closed, never the next (#182). Corners marked in a
    // picture turned one way say nothing about a frame turned another.
    guard next.owner == now.closes, next.turn == now.turn else { return }
    if now.follow != nil { return followNext(next, page: now.page, ticket: now.ticket, turns: now.turns, renderer: renderer) }
    // Under GPU load or heat, frames are dropped here rather than waited for, before the frame is wrapped as a Metal
    // texture: a dropped frame never holds a buffer from the camera's small pool in the cache (#182).
    guard gate.enter() else {
      dropped += 1
      return
    }
    pictures += 1
    guard let picture = renderer.picture(of: next.frame) else {
      gate.leave()
      return failed(now.ticket)
    }
    last = (picture, next.turn, now.turns, now.closes, nil, nil)
    redrawWanted = nil
    if let pass = draw(picture, page: now.page, turn: next.turn, turns: now.turns, ticket: now.ticket) {
      remember(pass, picture, owner: TraceBuddyDisplayOwner(ticket: now.ticket, closes: now.closes, turn: now.turn, turns: now.turns), transform: nil)
    }
  }

  private func redrawNow() {
    let following: Bool = followLock.withLock {
      guard let run else { return false }
      hidePending = true
      changed(run, run.judge.hide())
      return true
    }
    if following { hideFish() } else { drawLast() }
  }

  /// `wanted`: only for the showing a dropped redraw was wanted in, judged on the same look at the page that draws.
  private func drawLast(wanted: Int? = nil) {
    guard let now = current(), let last, last.turn == now.turn, last.turns == now.turns, last.closes > now.discarded else { return }
    if let wanted, wanted != now.closes { return }
    // A kept frame dropped here is drawn again when a pass finishes.
    guard gate.enter() else {
      dropped += 1
      redrawWanted = now.closes
      return
    }
    redrawWanted = nil
    // A page kept from following is drawn again straight, and never with the Fish: drawing it again is never a new pair.
    let page = last.transform.map { TraceBuddyUprightPage(rect: now.page.rect, transform: $0) } ?? now.page
    guard let pass = draw(last.picture, page: page, turn: last.turn, turns: now.turns, ticket: now.ticket) else { return }
    remember(pass, last.picture, owner: TraceBuddyDisplayOwner(ticket: now.ticket, closes: now.closes, turn: now.turn, turns: now.turns),
             transform: last.transform)
  }

  private func remember(_ pass: Int, _ picture: TraceBuddyUprightPicture, owner: TraceBuddyDisplayOwner, transform: simd_float3x3?) {
    drawn.append((pass, picture, owner, transform))
    if drawn.count > Self.drawnKept { drawn.removeFirst(drawn.count - Self.drawnKept) }
  }

  /// A kept frame dropped while the GPU was busy is drawn once a pass gives back its slot, if it was dropped in the
  /// showing on screen now, whichever showing that pass was for (#182).
  private func redrawIfWanted() {
    guard let wanted = redrawWanted else { return }
    probe?(.redrawing, wanted)
    drawLast(wanted: wanted)
  }

  /// Runs holding one of the gate's slots, which it gives back if the pass isn't committed. `into`: a drawable already
  /// in hand. `followed`: the Fish fit to this same frame, the page to keep without it, and the run it is for (#119).
  /// Returns the `covers` number of a pass without the Fish it committed.
  @discardableResult
  private func draw(_ picture: TraceBuddyUprightPicture, page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation, turns: Int, ticket: Int,
                    into given: TraceBuddyUprightTargetTexture? = nil, followed: TraceBuddyFollowPass? = nil) -> Int? {
    guard let renderer else {
      gate.leave()
      return nil
    }
    // Lets go of textures for frames already drawn, every pass, so none pile up in the cache.
    defer { flush() }
    guard let into = given ?? target.nextTarget() else {
      gate.leave()
      failed(ticket)
      return nil
    }
    lastSize = (into.texture.width, into.texture.height)
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = into.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
    pass.colorAttachments[0].storeAction = .store
    let slot = TraceBuddyPassSlot(gate)
    var fish: TraceBuddyGuidePass?
    if let followed {
      // Following draws a pass only with its Fish, and with its page kept without it: otherwise nothing shows of it.
      guard followed.plain.texture.width == into.texture.width, followed.plain.texture.height == into.texture.height,
            let made = guidePass(followed.request, run: followed.run, width: into.texture.width, height: into.texture.height, device: renderer.device) else {
        slot.abandon()
        failed(ticket)
        return nil
      }
      fish = made
    }
    guard let commands = renderer.encode(picture, page: page, pass: pass, drawable: into.drawable, guide: fish, plain: followed?.plain, finished: { [weak self] ran in
      self?.probe?(.completing, ticket)
      let drew = ran && self?.failsPass?(ticket) != true
      // Metal can call this for a buffer let go without being committed: that pass says nothing.
      guard slot.release() else { return }
      guard let self else { return }
      self.queue.async { self.finished(drew, turn: turn, ticket: ticket) }
      self.probe?(.queued, ticket)
    }) else {
      slot.abandon()
      failed(ticket)
      return nil
    }
    #if TRACEBUDDY_PAGE_FOLLOW_CHECK
    if followed != nil { probe?(.beforeFollowCommit, ticket) }
    #endif
    lock.lock()
    // The page may have closed, or turned, since this pass began (#182). A followed pass also needs its run, still
    // following: it is then counted on its way to the screen until the screen answers for it (#119).
    // A pass without the Fish is counted too: any Fish committed before it is covered by it (#218 review). A pass with
    // the Fish is judged again on the clock now, once encoded: it is committed only if it still can't be over 100 ms
    // old, or reach the screen past the recovery limit, by the refresh it can reach (#218 review).
    var sent = belongs(ticket, turn, turns)
    var owner: TraceBuddyFollowOwner?
    if sent {
      let display = TraceBuddyDisplayOwner(ticket: ticket, closes: closes, turn: turn, turns: turns), expected = clock() &+ refresh
      // The run asked for now, read under this lock: Pause, Unlock and a new run change it here at once, while the run
      // object only follows once the follow queue gets to it. A Fish for a run no longer asked for is never committed
      // (#218 re-check 4).
      let wanted = follow?.session
      followLock.withLock {
        guard let followed else {
          covers += 1
          owner = TraceBuddyFollowOwner(display: display, session: nil, covers: covers)
          return
        }
        guard let run, run === followed.run, run.session == wanted, !run.judge.lost else { return }
        followed.expected = max(followed.expected, expected)
        guard run.judge.commits(captured: followed.captured, expectedAt: followed.expected) else { return }
        fishInFlight += 1
        fishFor[display, default: 0] += 1
        latestFish = (covers, followed.expected &+ TraceBuddyFollowJudge.nanos(TraceBuddyFollowLimits.lateMs))
        owner = TraceBuddyFollowOwner(display: display, session: run.session, covers: covers)
      }
      sent = owner != nil
    }
    if sent, let owner {
      // Before the commit, so the screen's answer can't be missed.
      let heard: @Sendable (UInt64?) -> Void = { [weak self] shown in
        guard let self else { return }
        if let followed {
          self.followQueue.async { self.followShown(followed, owner: owner, at: shown) }
        } else {
          self.followQueue.async { self.plainShown(owner, at: shown) }
        }
      }
      #if TRACEBUDDY_PAGE_FOLLOW_CHECK
      if let checkDisplay {
        checkDisplay(CheckPresentation(ticket: ticket, turn: turn, captured: followed?.captured,
                                       expected: followed?.expected ?? clock() &+ refresh), heard)
      } else {
        listen(into.drawable, fish: followed != nil, heard)
      }
      #else
      listen(into.drawable, fish: followed != nil, heard)
      #endif
      slot.committed()
      commands.commit()
    }
    lock.unlock()
    if sent { probe?(.committed, ticket) } else { slot.abandon() }
    return sent && followed == nil ? owner?.covers : nil
  }

  /// The screen's answer for a pass: when it showed it, or nil if it never did.
  private func listen(_ drawable: MTLDrawable?, fish: Bool, _ heard: @escaping @Sendable (UInt64?) -> Void) {
    if let display { return display(drawable, fish, heard) }
    guard let drawable else {
      // No screen here (the Mac checks' plain textures): a pass with the Fish was never shown.
      if fish { heard(nil) }
      return
    }
    #if targetEnvironment(simulator)
    // The Simulator's Metal has no presented report (and no camera): nothing it shows counts as followed.
    _ = drawable
    heard(nil)
    #else
    drawable.addPresentedHandler { shown in heard(shown.presentedTime > 0 ? UInt64((shown.presentedTime * 1e9).rounded()) : nil) }
    #endif
  }

  private func finished(_ drew: Bool, turn: AVCaptureVideoOrientation, ticket: Int) {
    defer { probe?(.finished, ticket) }
    // The pass let go of its frame: flush now, above all for the last pass of a page already closed (#182).
    flush()
    // A pass from an earlier showing says nothing about this one's failures or stall clock, so the check and the
    // restarted clock are one step: a close and reopen can't come between them (#182).
    lock.lock()
    let belonged = belongs(ticket, turn)
    if belonged, drew { lastAlive = .now() }
    lock.unlock()
    probe?(.judged, ticket)
    guard belonged else { return redrawIfWanted() }
    guard drew else {
      failed(ticket)
      // A failed pass gave back its slot too: a redraw it held up is tried now, unless the page was just given up.
      if failures < Self.failuresAllowed { redrawIfWanted() }
      return
    }
    failures = 0
    if announced != ticket {
      announced = ticket
      events(.shown(ticket: ticket))
    }
    redrawIfWanted()
  }

  // MARK: Following (#119)

  /// The run the view asks for now: a new session starts one, and nil ends it. From either queue.
  @discardableResult
  private func syncRun() -> TraceBuddyFollowRun? {
    let wanted = lock.withLock { follow }
    var ended: TraceBuddyFollowRun?
    var began = false
    let current: TraceBuddyFollowRun? = followLock.withLock {
      if let run, run.session == wanted?.session { return run }
      ended = run
      let hide = run != nil && (hidePending || screen?.fish == true)
      run = nil
      defer {
        scheduleTick()
        releaseIfUnneeded()
      }
      // A run ending (Pause, a loss, Unlock) with its Fish on the screen, or about to go: the page stands still from
      // here, so it is drawn again without the Fish now, and covered if that can't reach the screen. A Fish still on
      // its way is taken away when the screen answers for it, from the page it showed (#218 review).
      if hide { requestHide() }
      guard let wanted else { return nil }
      let made = TraceBuddyFollowRun(session: wanted.session, judge: TraceBuddyFollowJudge(corners: wanted.corners, page: wanted.page, started: clock()),
                                     tracker: makeTracker())
      run = made
      began = true
      report(made, made.judge.phase)
      return made
    }
    // The tracker only ever runs on the queue.
    if let ended { queue.async { ended.tracker.stop() } }
    if began { queue.async { self.prepareCover() } }
    return current
  }

  /// One frame of a followed page: tracked, judged, and drawn with its own Fish only if the judge says so.
  private func followNext(_ next: (frame: CVPixelBuffer, turn: AVCaptureVideoOrientation, owner: Int, captured: UInt64?),
                          page: TraceBuddyUprightPage, ticket: Int, turns: Int, renderer: TraceBuddyUprightRenderer) {
    defer { probe?(.followed, ticket) }
    // After a loss nothing new is tracked or shown: the last page stays, without the Fish, until the grown-up.
    guard let run = syncRun(), let from = followLock.withLock({ run.judge.lost ? nil : run.judge.corners }) else { return }
    guard gate.enter() else {
      dropped += 1
      return
    }
    let seen = run.tracker.track(next.frame, from: from)
    // The drawable first: a wait for one counts in the frame's age when it is judged (#119 review).
    guard let into = target.nextTarget() else {
      gate.leave()
      return failed(ticket)
    }
    let expected = clock() &+ lock.withLock { refresh }
    let observation = TraceBuddyPageObservation(corners: seen?.corners, confidence: seen?.confidence ?? 0, captured: next.captured)
    let verdict: TraceBuddyFollowVerdict = followLock.withLock {
      let verdict = run.judge.judge(observation, expectedAt: expected)
      if case .lose = verdict { changed(run, run.judge.phase) }
      return verdict
    }
    guard case .show(let corners) = verdict, let captured = next.captured, let transform = TraceBuddyFollowJudge.unitToPicture(corners),
          let fitted = TraceBuddyUprightPage(rect: page.rect, rowMajor: transform), let request = lock.withLock({ follow }),
          request.session == run.session else {
      gate.leave()
      return
    }
    pictures += 1
    guard let picture = renderer.picture(of: next.frame),
          let plain = renderer.plainPages.take(width: into.texture.width, height: into.texture.height, device: renderer.device) else {
      gate.leave()
      return failed(ticket)
    }
    followLock.withLock { readableKept = true }
    redrawWanted = nil
    draw(picture, page: fitted, turn: next.turn, turns: turns, ticket: ticket, into: into,
         followed: TraceBuddyFollowPass(run: run, request: request, plain: plain, captured: captured, expected: expected))
  }

  /// Takes the Fish off the screen: the last page the screen showed, drawn again without it. Not while a newer pair is
  /// already on its way there and the run can still take it: that pair shows the newly checked place on the same
  /// refresh, the page is covered meanwhile, and if it doesn't reach the screen on time, its answer asks again (#119,
  /// #218 review).
  private func hideFish() {
    let go: Bool = followLock.withLock {
      guard hidePending, onScreen != nil else {
        hidePending = false
        return false
      }
      if fishInFlight > 0, let run, !run.judge.lost { return false }
      hidePending = false
      return true
    }
    if go { drawLast() }
    // The hide was what still needed a page the processor can read.
    releaseReadable()
  }

  /// A page a pass with the Fish showed, without its Fish (#218 review): the newest page the screen confirmed for its
  /// showing and turn while they are on screen, and, with nothing without the Fish drawn after it, the page drawn again,
  /// newer `captured` replacing older.
  private func keep(_ pass: TraceBuddyFollowPass, owner: TraceBuddyFollowOwner, shown: UInt64, newest: Bool) {
    let now: (discarded: Int, turns: Int) = lock.withLock { (discarded, turns) }
    if newest, owner.closes > now.discarded, owner.display.turns == now.turns, (last?.captured).map({ $0 < pass.captured }) ?? true {
      last = (pass.plain, owner.turn, owner.display.turns, owner.closes, matrix_identity_float3x3, pass.captured)
    }
    confirm(pass.plain, owner: owner.display, shown: shown, transform: matrix_identity_float3x3)
    releaseReadable()
  }

  /// The screen answered for a pass without the Fish: the page it drew is let go here, and if it showed (`shown`) for
  /// the showing and turn on screen (`owner`), that page is the newest the screen confirmed (#218 review).
  private func screened(_ pass: Int, owner: TraceBuddyDisplayOwner?, shown: UInt64?) {
    guard let index = drawn.firstIndex(where: { $0.pass == pass }) else { return }
    let page = drawn.remove(at: index)
    guard let owner, let shown, page.owner == owner else { return }
    confirm(page.picture, owner: owner, shown: shown, transform: page.transform)
  }

  /// `picture`, shown at `shown` without the Fish for `owner`, replaces the confirmed page if it showed later, while
  /// `owner` is on screen: a pass the screen didn't confirm never does (#218 review).
  private func confirm(_ picture: TraceBuddyUprightPicture, owner: TraceBuddyDisplayOwner, shown: UInt64, transform: simd_float3x3?) {
    guard followLock.withLock({ onScreen == owner }) else { return }
    if let confirmed, confirmed.owner == owner, confirmed.shown >= shown { return }
    confirmed = (picture, owner, shown, transform)
    makeReadable()
  }

  /// While a run or a cover may need it, the confirmed page readable by the processor as `still`: a camera frame is
  /// drawn into a page of its own and let go, and a page private to the GPU is copied. A cover already up takes it on
  /// the next view update: black gives way to it (#218 review).
  private func makeReadable() {
    guard let renderer, let page = confirmed else { return }
    let wanted: Bool = followLock.withLock {
      guard page.owner == onScreen, needsReadable else { return false }
      if let still, still.owner == page.owner, still.shown >= page.shown { return false }
      return true
    }
    guard wanted else { return }
    var readable = page.picture
    if !readable.isReadable {
      let made: TraceBuddyUprightPicture?
      if page.picture.isCameraFrame {
        guard let now = current(), let size = lastSize else { return }
        made = renderer.flatten(page.picture, page: now.page, width: size.width, height: size.height, readable: true)
      } else {
        made = renderer.copy(page.picture, readable: true)
      }
      guard let made else { return }
      readable = made
      let transform = page.picture.isCameraFrame ? matrix_identity_float3x3 : page.transform
      if let kept = last, kept.picture === page.picture, !kept.picture.isCameraFrame {
        last = (made, kept.turn, kept.turns, kept.closes, transform, kept.captured)
      }
      confirmed = (made, page.owner, page.shown, transform)
    }
    followLock.withLock {
      readableKept = true
      guard page.owner == onScreen, needsReadable else { return }
      still = (readable, page.owner, page.shown)
      if cover.covered { events(.veil(true)) }
    }
  }

  /// As a run starts (#218 review): the camera's frames kept from the fixed page are let go, each drawn into a page of
  /// its own first, readable for the cover: the page the screen confirmed, and the last one drawn, whose passes may
  /// still be confirmed. One kept private to the GPU is made readable again.
  private func prepareCover() {
    var made: [ObjectIdentifier: TraceBuddyUprightPicture] = [:]
    let flat = { (picture: TraceBuddyUprightPicture) -> TraceBuddyUprightPicture? in
      if let done = made[ObjectIdentifier(picture)] { return done }
      guard let renderer = self.renderer, let now = self.current(), let size = self.lastSize,
            let page = renderer.flatten(picture, page: now.page, width: size.width, height: size.height, readable: true) else { return nil }
      made[ObjectIdentifier(picture)] = page
      return page
    }
    if let kept = last, kept.picture.isCameraFrame {
      last = flat(kept.picture).map { ($0, kept.turn, kept.turns, kept.closes, matrix_identity_float3x3, nil) }
    }
    drawn = drawn.compactMap { page in
      guard page.picture.isCameraFrame else { return page }
      return flat(page.picture).map { (page.pass, $0, page.owner, matrix_identity_float3x3) }
    }
    if !made.isEmpty { followLock.withLock { readableKept = true } }
    makeReadable()
    if let page = confirmed, page.picture.isCameraFrame { confirmed = nil }
    if last == nil, let page = confirmed, followLock.withLock({ onScreen == page.owner }) {
      last = (page.picture, page.owner.turn, page.owner.turns, page.owner.closes, page.transform ?? matrix_identity_float3x3, nil)
    }
    // The run may have ended before this ran.
    releaseReadable()
  }

  /// Once nothing needs one (no run, no Fish on its way or on the screen, no cover), nothing the processor can read is
  /// kept (#218 review): the kept pages are copied into the GPU's own memory, for drawing again while paused, and the
  /// pool lets go of every page drawn so far.
  private func releaseReadable() {
    guard let renderer else { return }
    let release: Bool = followLock.withLock {
      guard readableKept, !needsReadable else { return false }
      still = nil
      readableKept = false
      return true
    }
    guard release else { return }
    if let page = confirmed, page.picture.isReadable {
      let made = renderer.copy(page.picture, readable: false)
      if let kept = last, kept.picture === page.picture {
        last = made.map { ($0, kept.turn, kept.turns, kept.closes, kept.transform, kept.captured) }
      }
      confirmed = made.map { ($0, page.owner, page.shown, page.transform) }
    }
    if let kept = last, kept.picture.isReadable {
      last = renderer.copy(kept.picture, readable: false).map { ($0, kept.turn, kept.turns, kept.closes, kept.transform, kept.captured) }
    }
    renderer.plainPages.purge()
  }

  // MARK: Following, on the follow queue

  /// The screen's answer for a followed pass, applied in one step with the check that it is still the showing's, the
  /// turn's and the run's it was drawn for, with nothing without the Fish drawn after it: only then does it count
  /// (#218 review). A Fish the screen showed for the showing and turn on screen and nobody counts is taken away, from
  /// the page it showed; one over age is covered at once. One for any other showing or turn says nothing here.
  private func followShown(_ pass: TraceBuddyFollowPass, owner: TraceBuddyFollowOwner, at shown: UInt64?) {
    defer { probe?(.followTimed, owner.session ?? 0) }
    probe?(.followShowingRead, owner.ticket)
    lock.lock()
    defer { lock.unlock() }
    let wanted = follow?.session == owner.session
    followLock.lock()
    defer { followLock.unlock() }
    fishInFlight -= 1
    if fishInFlight == 0 { latestFish = nil }
    fishFor[owner.display] = fishFor[owner.display].flatMap { $0 > 1 ? $0 - 1 : nil }
    // The showing and turn on screen now: only a report for them acts on the screen, its cover or its page.
    let showing = onScreen == owner.display
    let counts = showing && wanted && run === pass.run && owner.covers == covers
    defer {
      settleHide()
      scheduleTick()
      releaseIfUnneeded()
    }
    guard let shown else {
      // Never shown: the screen is as it was.
      if counts, let run { changed(run, run.judge.presented(captured: pass.captured, expectedAt: pass.expected, at: nil)) }
      return
    }
    // About a presentation older than one already heard of, from a handler that ran out of order: the screen has
    // moved past it, so it says nothing now.
    // A report for another showing or turn says nothing either, even for a Fish over age: an obsolete report never
    // raises the new turn's cover. That leaves such a Fish on this layer until a current pass replaces it. This relies on
    // the screen around it: on a turn the app's fit no longer matches, so it clears the native upright page
    // (`sideFitPageFits` in sideFitModel.ts, SideFitScreen's native page), and Pause puts its own panel over the picture
    // (#218 re-check 4).
    guard showing, shown > screen?.at ?? 0 else { return }
    screen = (shown, true)
    let newest = owner.covers == covers
    queue.async { self.keep(pass, owner: owner, shown: shown, newest: newest) }
    var counted = false
    if counts, let run {
      let phase = run.judge.presented(captured: pass.captured, expectedAt: pass.expected, at: shown)
      counted = run.judge.lastShown == shown
      changed(run, phase)
    }
    if counted {
      // A fresh, trusted pair on the screen: nothing to take away or cover, whether or not the phase changed.
      hidePending = false
      reveal()
    } else {
      requestHide()
      if TraceBuddyFollowJudge.overAge(captured: pass.captured, shown: shown) { coverNow() }
    }
  }

  /// The screen's answer for a pass without the Fish. Shown for the showing and turn on screen, the page has no Fish:
  /// Visible. Dropped while the Fish it was to take away still shows, nothing newer is on its way and no pair will
  /// replace it (while paused no camera frame will), it is drawn again at most `retriesAllowed` times, then covered
  /// with the confirmed page (#218 review).
  private func plainShown(_ owner: TraceBuddyFollowOwner, at shown: UInt64?) {
    defer { probe?(.screened, 0) }
    followLock.withLock {
      let pass = owner.covers, current = owner.display == onScreen
      // Whatever it says, the page it drew is let go: confirmed first if it showed here.
      queue.async { self.screened(pass, owner: current ? owner.display : nil, shown: shown) }
      guard current else { return }
      defer { releaseIfUnneeded() }
      guard let shown else {
        guard owner.covers == covers, fishInFlight == 0, screen?.fish == true, run?.judge.phase != .following else { return }
        if cover.retry() {
          hidePending = true
          queue.async { self.hideFish() }
        } else {
          coverNow()
        }
        return
      }
      guard shown > screen?.at ?? 0 else { return }
      screen = (shown, false)
      reveal()
    }
  }

  private func tick() {
    let now = clock()
    let session: Int = followLock.withLock {
      if let run { changed(run, run.judge.tick(now: now)) }
      if let due = veilDue, now >= due {
        veilDue = nil
        // The Fish had to go, and nothing without it has reached the screen: cover the page until something does. A
        // pair drawn after the hide and still due on time shows the newly checked place, or answers for itself: it is
        // waited for, never flashed over with a cover (#218 review).
        if screen?.fish == true, run?.judge.phase != .following, !cover.covered {
          if fishInFlight > 0, let latestFish, latestFish.covers == covers, now < latestFish.due, let run, !run.judge.lost {
            veilDue = latestFish.due
          } else {
            coverNow()
          }
        }
      }
      scheduleTick()
      releaseIfUnneeded()
      return run?.session ?? 0
    }
    probe?(.followTimed, session)
  }

  // MARK: Following, under the follow lock

  /// A miss or a loss takes the Fish away by the next refresh, and a loss lets go of the tracker; a fresh pair on the
  /// screen needs nothing taken away or covered.
  private func changed(_ run: TraceBuddyFollowRun, _ phase: TraceBuddyFollowPhase?) {
    guard let phase else { return }
    switch phase {
    case .held, .lost:
      if phase.isLost { queue.async { run.tracker.stop() } }
      requestHide()
    case .following, .starting:
      // Following comes only from a fresh pair the screen showed, which lifts any cover where it is counted.
      break
    }
    report(run, phase)
  }

  /// The showing and turn on screen change (nil: closed). The cover, the screen and the page kept for the cover were
  /// theirs: the cover comes down and everything asked for them is let go (#218 review). A showing opened while a pass
  /// with the Fish drawn for an earlier showing may still reach the screen is covered, black, until a page of its own
  /// does: nothing of its own can be drawn over that one. A pass drawn for another turn of the same showing raises
  /// nothing here: its answer says nothing about this turn.
  private func adopt(_ owner: TraceBuddyDisplayOwner?) {
    guard owner != onScreen else { return }
    onScreen = owner
    screen = nil
    veilDue = nil
    hidePending = false
    still = nil
    if cover.show() { events(.veil(false)) }
    let stale = owner.map { owner in fishFor.keys.contains { $0.closes != owner.closes } } ?? false
    if stale, cover.cover() { events(.veil(true)) }
    scheduleTick()
    releaseIfUnneeded()
  }

  /// What a cover could still need a page the processor can read for: a run, a Fish on its way or on the screen, or a
  /// hide or a cover under way, for a showing on screen.
  private var needsReadable: Bool {
    onScreen != nil && (run != nil || fishInFlight > 0 || screen?.fish == true || cover.phase != .visible || hidePending)
  }

  private func releaseIfUnneeded() {
    guard readableKept, !needsReadable else { return }
    queue.async { self.releaseReadable() }
  }

  /// The Fish must leave the screen: drawn again without it (Hiding), covered if that can't reach the screen in time,
  /// and covered now if a pair already on its way means no page can be drawn over it yet (#218 review).
  private func requestHide() {
    guard onScreen != nil else {
      hidePending = false
      return
    }
    hidePending = true
    if screen?.fish == true { cover.hide() }
    watchHide()
    if fishInFlight > 0, let run, !run.judge.lost { coverNow() }
    queue.async { self.hideFish() }
  }

  /// A hide waiting on passes ahead of it is drawn once the screen has answered for them.
  private func settleHide() {
    guard hidePending else { return }
    watchHide()
    queue.async { self.hideFish() }
  }

  /// With the Fish on the screen when it should be gone, the page is covered unless a pass without it shows in time.
  private func watchHide() {
    guard screen?.fish == true, !cover.covered, veilDue == nil else { return }
    veilDue = clock() &+ hideAllowance
    scheduleTick()
  }

  /// Covers the page now, if the Fish is on the screen (Covered): with the confirmed page, or black until it is
  /// readable.
  private func coverNow() {
    guard onScreen != nil, screen?.fish == true else { return }
    veilDue = nil
    guard cover.cover() else { return }
    events(.veil(true))
    queue.async { self.makeReadable() }
  }

  /// A page without the Fish, or a fresh, trusted pair, reached the screen for the showing and turn on screen: Visible.
  private func reveal() {
    veilDue = nil
    if cover.show() { events(.veil(false)) }
  }

  private func report(_ run: TraceBuddyFollowRun, _ phase: TraceBuddyFollowPhase) {
    guard run.reported != phase else { return }
    run.reported = phase
    events(.follow(session: run.session, phase: phase))
  }

  private func scheduleTick() {
    tickTimer?.cancel()
    tickTimer = nil
    guard let due = [run?.judge.nextDeadline, veilDue].compactMap({ $0 }).min() else { return }
    if let timer { return timer(due) }
    let source = DispatchSource.makeTimerSource(flags: .strict, queue: followQueue)
    source.schedule(deadline: DispatchTime(uptimeNanoseconds: due), leeway: .nanoseconds(500_000))
    source.setEventHandler { [weak self] in self?.tick() }
    source.resume()
    tickTimer = source
  }

  // MARK: Shared

  /// The Fish for a pass of this size: drawn once per size and shape, then kept for the run. On the queue.
  private func guidePass(_ request: TraceBuddyFollowRequest, run: TraceBuddyFollowRun, width: Int, height: Int, device: MTLDevice) -> TraceBuddyGuidePass? {
    if let layer = run.layer, layer.texture.width == width, layer.texture.height == height, layer.shape == request.guide {
      return TraceBuddyGuidePass(layer: layer, ink: request.ink, fade: request.fade)
    }
    guard let layer = TraceBuddyGuideLayer.make(request.guide, width: width, height: height, device: device) else { return nil }
    run.layer = layer
    return TraceBuddyGuidePass(layer: layer, ink: request.ink, fade: request.fade)
  }

  private func flush() {
    guard let renderer else { return }
    renderer.flush()
    flushes += 1
  }

  /// Counted for each showing: an earlier one's failures don't count against the next.
  private func failed(_ ticket: Int) {
    if failing != ticket {
      failing = ticket
      failures = 0
    }
    failures += 1
    guard failures == Self.failuresAllowed else { return }
    events(.failed(ticket: ticket))
  }
}

/// One run of following.
final class TraceBuddyFollowRun: @unchecked Sendable {
  let session: Int
  // Under the pipeline's follow lock.
  var judge: TraceBuddyFollowJudge
  var reported: TraceBuddyFollowPhase?
  // On the pipeline's queue only.
  let tracker: TraceBuddyPageTracking
  var layer: TraceBuddyGuideLayer?

  init(session: Int, judge: TraceBuddyFollowJudge, tracker: TraceBuddyPageTracking) {
    self.session = session
    self.judge = judge
    self.tracker = tracker
  }
}

/// A followed pass on its way to the screen: its run, its Fish, the page kept without it, and its timing.
final class TraceBuddyFollowPass: @unchecked Sendable {
  let run: TraceBuddyFollowRun
  let request: TraceBuddyFollowRequest
  let plain: TraceBuddyUprightPicture
  let captured: UInt64
  /// When it is expected on the screen: judged before encoding, and judged again at commit. On the queue until then.
  var expected: UInt64

  init(run: TraceBuddyFollowRun, request: TraceBuddyFollowRequest, plain: TraceBuddyUprightPicture, captured: UInt64, expected: UInt64) {
    self.run = run
    self.request = request
    self.plain = plain
    self.captured = captured
    self.expected = expected
  }
}
