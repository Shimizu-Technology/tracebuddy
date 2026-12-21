@preconcurrency import AVFoundation
import CoreVideo
import Foundation
import Metal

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
  private var latest: (frame: TraceBuddyHeld<CVPixelBuffer>, turn: AVCaptureVideoOrientation, owner: Int)?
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
  func nextFrame() -> (frame: CVPixelBuffer, turn: AVCaptureVideoOrientation, owner: Int)? {
    lock.lock()
    defer { lock.unlock() }
    scheduled = false
    defer { latest = nil }
    return latest.map { ($0.frame.value, $0.turn, $0.owner) }
  }

  /// On the engine's frame queue.
  func offer(_ sampleBuffer: CMSampleBuffer, turn: AVCaptureVideoOrientation) {
    guard let frame = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    offer(frame, turn: turn)
  }

  /// A newer frame replaces one not drawn yet, so none pile up.
  func offer(_ frame: CVPixelBuffer, turn: AVCaptureVideoOrientation) {
    lock.lock()
    defer { lock.unlock() }
    guard self.turn == turn else { return }
    latest = (TraceBuddyHeld(frame), turn, owner)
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
}

/// Whether a page leaving the screen keeps its last frame for when it comes back. Only a paused page that is still
/// asked for and hasn't failed does: otherwise one camera buffer would stay held for nothing (#182).
func traceBuddyUprightKeepsLast(frozen: Bool, visible: Bool, page: Bool, failed: Bool) -> Bool {
  frozen && visible && page && !failed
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
}

/// Draws each camera frame the feed delivers, on its own serial queue (#115 review). The main thread only opens and closes
/// it: after `close` returns, no further pass is committed, so nothing reaches the GPU once the app is leaving.
final class TraceBuddyUprightPipeline: @unchecked Sendable {
  /// Two passes on the GPU while the third frame is drawn into: more only adds delay.
  static let framesInFlight = 2
  /// Passes that fail in a row before the page is given up.
  static let failuresAllowed = 5
  /// The page is showing, the camera is live, and no frame has reached the screen for this long.
  static let stallSeconds = 2.0

  private let target: TraceBuddyUprightTarget
  private let queue: DispatchQueue
  private let gate: TraceBuddyFrameGate
  private let events: @Sendable (TraceBuddyUprightEvent) -> Void
  private let probe: (@Sendable (TraceBuddyUprightProbe, Int) -> Void)?
  private let failsPass: (@Sendable (Int) -> Bool)?
  /// Made in `init` and never replaced. It exists before the renderer: the camera may start first.
  private(set) var feed: TraceBuddyUprightFeed!

  // Under `lock`: set from the main thread, read here.
  private let lock = NSLock()
  private var ticket = 0
  private var open = false
  private var page: TraceBuddyUprightPage?
  private var turn = AVCaptureVideoOrientation.portrait
  private var lastAlive = DispatchTime.now()
  /// Bumped by each `close`. A frame kept on the queue carries the one it was drawn in, so a cleanup that runs late
  /// lets go only of frames from before its close, never a newer showing's (#182).
  private var closes = 0
  /// Frames drawn in showings up to this many closes were let go by a close that kept none: never drawn again, even
  /// before that close's cleanup has run (#182).
  private var discarded = -1

  // On the queue only.
  private var renderer: TraceBuddyUprightRenderer?
  /// The last frame drawn and the way it was turned: Pause keeps it, and a resized page is drawn again from it.
  private var last: (picture: TraceBuddyUprightPicture, turn: AVCaptureVideoOrientation, closes: Int)?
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

  /// `queue` is the pipeline's own serial queue; `events` runs on it. `probe` and `failsPass` are for the checks, with
  /// the pass's ticket: `failsPass` returning true makes a pass the GPU ran count as one it failed.
  init(target: TraceBuddyUprightTarget, queue: DispatchQueue, gate: TraceBuddyFrameGate = TraceBuddyFrameGate(slots: framesInFlight),
       probe: (@Sendable (TraceBuddyUprightProbe, Int) -> Void)? = nil, failsPass: (@Sendable (Int) -> Bool)? = nil,
       events: @escaping @Sendable (TraceBuddyUprightEvent) -> Void) {
    self.target = target
    self.gate = gate
    self.queue = queue
    self.probe = probe
    self.failsPass = failsPass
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
    self.turn = turn
    self.ticket = ticket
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
    lock.unlock()
    queue.async {
      // A page shown again before this runs may already have drawn a frame: that one stays.
      if !keepLast, let last = self.last, last.closes <= closing { self.last = nil }
      if let wanted = self.redrawWanted, wanted <= closing { self.redrawWanted = nil }
      self.flush()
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

  /// Draws the kept frame again with the current page: after a resize, or when a paused page comes back.
  func redraw() {
    queue.async { self.drawLast() }
  }

  // MARK: On the queue

  private func current() -> (page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation, ticket: Int, closes: Int, discarded: Int)? {
    lock.lock()
    defer { lock.unlock() }
    guard open, let page else { return nil }
    return (page, turn, ticket, closes, discarded)
  }

  /// Whether a pass for `ticket`, turned `turn`, belongs to the showing on screen now. Under `lock`.
  private func belongs(_ ticket: Int, _ turn: AVCaptureVideoOrientation) -> Bool {
    open && self.ticket == ticket && self.turn == turn
  }

  private func drawNext() {
    guard let next = feed.nextFrame() else { return }
    probe?(.dequeued, next.owner)
    guard let now = current(), let renderer else { return }
    // A frame offered before a close belongs to the showing it closed, never the next (#182). Corners marked in a
    // picture turned one way say nothing about a frame turned another.
    guard next.owner == now.closes, next.turn == now.turn else { return }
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
    last = (picture, next.turn, now.closes)
    redrawWanted = nil
    draw(picture, page: now.page, turn: next.turn, ticket: now.ticket)
  }

  /// `wanted`: only for the showing a dropped redraw was wanted in, judged on the same look at the page that draws.
  private func drawLast(wanted: Int? = nil) {
    guard let now = current(), let last, last.turn == now.turn, last.closes > now.discarded else { return }
    if let wanted, wanted != now.closes { return }
    // A kept frame dropped here is drawn again when a pass finishes.
    guard gate.enter() else {
      dropped += 1
      redrawWanted = now.closes
      return
    }
    redrawWanted = nil
    draw(last.picture, page: now.page, turn: last.turn, ticket: now.ticket)
  }

  /// A kept frame dropped while the GPU was busy is drawn once a pass gives back its slot, if it was dropped in the
  /// showing on screen now, whichever showing that pass was for (#182).
  private func redrawIfWanted() {
    guard let wanted = redrawWanted else { return }
    probe?(.redrawing, wanted)
    drawLast(wanted: wanted)
  }

  /// Runs holding one of the gate's slots, which it gives back if the pass isn't committed.
  private func draw(_ picture: TraceBuddyUprightPicture, page: TraceBuddyUprightPage, turn: AVCaptureVideoOrientation, ticket: Int) {
    guard let renderer else { return gate.leave() }
    // Lets go of textures for frames already drawn, every pass, so none pile up in the cache.
    defer { flush() }
    guard let into = target.nextTarget() else {
      gate.leave()
      return failed(ticket)
    }
    let pass = MTLRenderPassDescriptor()
    pass.colorAttachments[0].texture = into.texture
    pass.colorAttachments[0].loadAction = .clear
    pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
    pass.colorAttachments[0].storeAction = .store
    let slot = TraceBuddyPassSlot(gate)
    guard let commands = renderer.encode(picture, page: page, pass: pass, drawable: into.drawable, finished: { [weak self] ran in
      self?.probe?(.completing, ticket)
      let drew = ran && self?.failsPass?(ticket) != true
      // Metal can call this for a buffer let go without being committed: that pass says nothing.
      guard slot.release() else { return }
      guard let self else { return }
      self.queue.async { self.finished(drew, turn: turn, ticket: ticket) }
      self.probe?(.queued, ticket)
    }) else {
      slot.abandon()
      return failed(ticket)
    }
    lock.lock()
    // The page may have closed, or turned, since this pass began (#182).
    let sent = belongs(ticket, turn)
    if sent {
      slot.committed()
      commands.commit()
    }
    lock.unlock()
    if sent { probe?(.committed, ticket) } else { slot.abandon() }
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
