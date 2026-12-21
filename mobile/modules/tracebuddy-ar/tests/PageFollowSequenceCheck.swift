@preconcurrency import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation
import Metal

extension PageFollowCheck {
  static func deferredCoverRegressions(device: MTLDevice) -> RegressionResults {
    var results = RegressionResults()
    do {
      let rig = Rig(device: device)
      rig.following(pairs: 1)
      let atPause = rig.clock.now
      let before = rig.probe.count(.committed)
      rig.pipeline.feed.close()
      rig.pipeline.follow(nil)
      rig.drain("Pause")
      var drops = 0
      // Advance the backstop even if the retry chain stops. No replacement reaches the screen.
      for refresh in 1...8 {
        rig.tick(at: atPause + UInt64(refresh) * rig.refresh, "paused refresh")
        rig.drain("paused deadline")
        guard rig.screen.plainCount > 0 else { continue }
        rig.screen.show(at: nil, fish: false)
        rig.probe.wait(.screened, "dropped paused redraw")
        rig.drain("paused retry")
        drops += 1
      }
      var view = CoverViewProbe()
      view.receive(from: rig)
      let submits = rig.probe.count(.committed) - before
      results.check("persistent Pause drops", submits <= 3 && view.visible && view.hasGuideFreePage,
                    "\(drops) drops, \(submits) guide-free submissions (one initial, at most two retries), cover up: \(view.visible), confirmed guide-free page visible: \(view.hasGuideFreePage)")
      rig.pipeline.close(keepLast: false)
      rig.pipeline.settle()
    }

    do {
      let landscape = AVCaptureVideoOrientation.landscapeRight
      let rig = Rig(device: device)
      rig.start()
      let captured = t0 + ms(10)
      let shown = captured + ms(101)
      rig.offer(captured: captured, at: captured + ms(99) - rig.refresh)
      let hold = RenderQueueHold(rig.queue)
      rig.clock.set(shown)
      rig.screen.show(at: shown)
      rig.probe.wait(.followTimed, "late portrait Fish queued a keep and a view update")
      let beforeTurn = rig.recorder.veils
      expect(beforeTurn == [true], "portrait raised its own cover")
      rig.pipeline.show(rig.page, turn: landscape, ticket: 1)
      rig.pipeline.feed.open(for: landscape)
      // Model main-queue delivery after the turn, using the same cover event consumer as the other Mac probes.
      var view = CoverViewProbe()
      view.receive(from: rig)
      let oldUpdateApplied = view.visible
      let afterTurn = rig.recorder.veils
      hold.release()
      rig.drain("the deferred portrait keep ran after the turn")
      let oldKeepPublished = rig.recorder.veils.dropFirst(afterTurn.count).contains(true)

      let redraw = Rig(device: device)
      redraw.following(pairs: 1)
      let last = redraw.lastShown
      redraw.tick(at: last + ms(50), "request portrait redraw")
      redraw.drain("portrait redraw queued")
      expect(redraw.screen.plainCount == 1, "the old turn has a plain pass pending")
      redraw.tick(at: last + ms(50) + 2 * redraw.refresh, "portrait backstop")
      expect(redraw.recorder.veils == [true], "portrait cover raised while its redraw awaits presentation")
      redraw.pipeline.show(redraw.page, turn: landscape, ticket: 1)
      redraw.pipeline.feed.open(for: landscape)
      let beforeOldReport = redraw.recorder.veils
      redraw.showPlainIfQueued(at: last + ms(50) + 3 * redraw.refresh)
      let oldReportChangedCover = redraw.recorder.veils != beforeOldReport
      results.check("old turn cannot change the current cover after deferral",
                    !oldUpdateApplied && !oldKeepPublished && !oldReportChangedCover,
                    "obsolete view update applied: \(oldUpdateApplied), obsolete keep published: \(oldKeepPublished), obsolete plain report changed cover: \(oldReportChangedCover)")
      rig.pipeline.close(keepLast: false)
      redraw.pipeline.close(keepLast: false)
      rig.pipeline.settle()
      redraw.pipeline.settle()
    }

    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "fixed A committed")
      rig.drain("fixed A")
      rig.showPlainIfQueued(at: t0 + ms(1))
      rig.pipeline.feed.offer(frame(sheet, spots: false, tone: 0.7), turn: rig.turn, captured: t0 + ms(2))
      rig.probe.wait(.committed, "fixed B committed")
      rig.drain("fixed B")
      rig.screen.show(at: nil, fish: false)
      rig.probe.wait(.screened, "fixed B dropped")
      rig.start()
      let kept = rig.pipeline.coverPicture().map(coverPixels)
      results.check("a dropped fixed frame preserves the confirmed fallback",
                    kept.map { $0.fish == 0 && $0.white > 50 } == true,
                    "only fixed A showed and only A had markers; fallback pixels: \(String(describing: kept))")
      rig.pipeline.close(keepLast: false)
      rig.pipeline.settle()
    }
    print("Deferred cover regressions: \(results.count - results.failures) passed, \(results.failures) failed (\(results.count) total)")
    return results
  }

  private final class RenderQueueHold: @unchecked Sendable {
    private let parked = DispatchSemaphore(value: 0)
    private let resume = DispatchSemaphore(value: 0)
    private var waiting = true

    init() {}

    convenience init(_ queue: DispatchQueue) {
      self.init()
      queue.async { self.park() }
      waitUntilParked()
    }

    func park() {
      parked.signal()
      expect(resume.wait(timeout: .now() + 5) == .success, "test released the render queue")
    }

    func waitUntilParked() {
      expect(parked.wait(timeout: .now() + 5) == .success, "render queue parked")
    }

    func release() {
      guard waiting else { return }
      waiting = false
      resume.signal()
    }

    deinit { release() }
  }

  private struct SequenceRandom {
    var state: UInt64

    mutating func take(_ limit: Int) -> Int {
      state &+= 0x9e3779b97f4a7c15
      var value = state
      value = (value ^ (value >> 30)) &* 0xbf58476d1ce4e5b9
      value = (value ^ (value >> 27)) &* 0x94d049bb133111eb
      return Int((value ^ (value >> 31)) % UInt64(limit))
    }
  }

  /// A FIFO screen submission, independent of what the pipeline later accepts as a trusted presentation.
  private final class SequenceScreen: @unchecked Sendable {
    struct Pass {
      let ticket: Int
      let turn: AVCaptureVideoOrientation
      let ownerEpoch: Int
      let captured: UInt64?
      let expected: UInt64
    }

    struct Pending {
      let pass: Pass
      let report: @Sendable (UInt64?) -> Void
    }
    private let lock = NSLock()
    private var queue: [Pending] = []
    private var epoch = 0

    var ownerEpoch: Int { lock.withLock { epoch } }

    // Sequence inputs change the owner with the render queue drained or parked before commit.
    func changeOwner() { lock.withLock { epoch += 1 } }

    func add(_ submission: TraceBuddyUprightPipeline.CheckPresentation, _ report: @escaping @Sendable (UInt64?) -> Void) {
      lock.withLock {
        let pass = Pass(ticket: submission.ticket, turn: submission.turn, ownerEpoch: epoch,
                        captured: submission.captured, expected: submission.expected)
        queue.append(Pending(pass: pass, report: report))
      }
    }

    var waiting: [Pass] { lock.withLock { queue.map(\.pass) } }

    func take() -> Pending? {
      lock.withLock { queue.isEmpty ? nil : queue.removeFirst() }
    }
  }

  private final class EncodeDelay: @unchecked Sendable {
    private let lock = NSLock()
    private var next: (delay: UInt64, hold: RenderQueueHold?) = (0, nil)
    func set(_ delay: UInt64, hold: RenderQueueHold?) { lock.withLock { next = (delay, hold) } }
    func take() -> (delay: UInt64, hold: RenderQueueHold?) {
      lock.withLock {
        defer { next = (0, nil) }
        return next
      }
    }
  }

  private struct SequenceView {
    var received = 0
    var image: CGImage?
    var covered = false
    var lifts = 0
    var following = false
    var followingUnderCoverSince: UInt64?

    // The actual view receives these events later on the main queue. Keep the cached UIImage semantics
    // here, including leaving the old image in place when coverPicture() returns nil.
    mutating func deliver(_ events: [TraceBuddyUprightEvent], pipeline: TraceBuddyUprightPipeline,
                          at time: UInt64, session: Int?) {
      for event in events.dropFirst(received) {
        switch event {
        case .veil(let on):
          if covered && !on { lifts += 1 }
          covered = on
          if on {
            if let page = pipeline.coverPicture() { image = page }
          } else {
            image = nil
          }
        case .follow(let id, let phase) where id == session:
          following = phase == .following
        default:
          break
        }
        if covered && following {
          if followingUnderCoverSince == nil { followingUnderCoverSince = time }
        } else {
          followingUnderCoverSince = nil
        }
      }
      received = events.count
    }

    mutating func stopFollowing() {
      following = false
      followingUnderCoverSince = nil
    }
  }

  private struct SequenceFailure {
    let invariant: String
    let step: Int
    let detail: String
  }

  private final class FollowSequence {
    typealias Pass = SequenceScreen.Pass
    private enum Input: String { case fixed, following, paused, closed, background }

    let clock = Clock(), tracker = Tracker(), recorder = Recorder(), probe = Probe()
    let screen = SequenceScreen(), encodeDelay = EncodeDelay()
    let queue = DispatchQueue(label: "page-follow-sequence")
    let pipeline: TraceBuddyUprightPipeline
    let page = TraceBuddyUprightPage(rect: CGRect(x: 0, y: 0, width: 32, height: 32), rowMajor: Judge.unitToPicture(sheet)!)!
    let guide = TraceBuddyGuideShape(encoded: [[4, 0.4, 0.45, 0.6, 0.45, 0.6, 0.55, 0.4, 0.55]])!
    var random: SequenceRandom
    var refresh: UInt64 = ms(1000.0 / 60)
    var log: [String] = []
    var failures: [SequenceFailure] = []
    private var failuresSeen: Set<String> = []
    private var hold: RenderQueueHold?
    private var view = SequenceView()
    private var input = Input.closed
    private var turn = AVCaptureVideoOrientation.portrait
    private var ticket = 0
    private var session = 0
    // A uniform grey in the camera texture identifies the showing/turn in actual cover readback.
    private var colour: UInt8 = 24
    private var source: CVPixelBuffer?
    private var confirmed = false
    private var confirmWhenRenderResumes = false
    private var lastPresentation: UInt64?
    private var visiblePass: (pass: Pass, at: UInt64)?
    private var suppressBy: UInt64?
    private var freshUnderCover = 0
    private var pausedRetries = 0
    private var pausedDropCommitCount: Int?
    private var judgedCount = 0
    private var encodeCount = 0
    private var commitCount = 0

    init(seed: UInt64, renderer: TraceBuddyUprightRenderer, target: Target) {
      random = SequenceRandom(state: seed)
      let (clock, tracker, recorder, probe, screen, delay) =
        (self.clock, self.tracker, self.recorder, self.probe, self.screen, self.encodeDelay)
      pipeline = TraceBuddyUprightPipeline(target: target, queue: queue, probe: { point, _ in
        probe.see(point)
        if point == .beforeFollowCommit {
          let pending = delay.take()
          clock.set(clock.now + pending.delay)
          pending.hold?.park()
        }
      }, tracker: { tracker }, clock: { clock.now }, timer: { recorder.schedule($0) }, events: { recorder.add($0) })
      pipeline.configureSequenceCheck(renderer: renderer, display: { screen.add($0, $1) })
    }

    private var isOpen: Bool { input != .closed && input != .background }
    private var activeSession: Int? { input == .following ? session : nil }

    private func current(_ pass: Pass) -> Bool {
      isOpen && pass.ticket == ticket && pass.turn == turn && pass.ownerEpoch == screen.ownerEpoch
    }

    private func assert(_ condition: Bool, _ invariant: String, _ detail: @autoclosure () -> String) {
      if !condition, failuresSeen.insert(invariant).inserted {
        failures.append(SequenceFailure(invariant: invariant, step: log.count, detail: detail()))
      }
    }

    private func settle() {
      if hold != nil {
        pipeline.settleFollowForSequenceCheck()
        return
      }
      pipeline.settle()
      while probe.count(.finished) < probe.count(.committed) {
        probe.wait(.finished, "sequence GPU completion")
        pipeline.settle()
      }
      if let before = pausedDropCommitCount {
        pausedRetries += probe.count(.committed) - before
        pausedDropCommitCount = nil
      }
    }

    private func finishStep(_ event: String) {
      settle()
      if hold == nil && confirmWhenRenderResumes {
        confirmed = true
        confirmWhenRenderResumes = false
      }
      let now = clock.now
      let at = String(format: "%.3f", Double(now - t0) / 1e6)
      let judged = probe.count(.followed)
      let encoded = probe.count(.beforeFollowCommit)
      let committed = probe.count(.committed)
      let added = screen.waiting.map { $0.captured == nil ? "plain" : "Fish" }
      log.append("\(at)ms \(event) [\(input.rawValue), show \(ticket), turn \(turn.rawValue), judged +\(judged - judgedCount), encoded +\(encoded - encodeCount), committed +\(committed - commitCount), pending \(added.joined(separator: ","))]")
      judgedCount = judged
      encodeCount = encoded
      commitCount = committed
      let lifts = view.lifts
      view.deliver(recorder.events, pipeline: pipeline, at: now, session: activeSession)
      if lifts != view.lifts { freshUnderCover = 0 }
      for pass in screen.waiting {
        if let captured = pass.captured {
          assert(pass.expected >= captured && pass.expected - captured <= ms(100), "commit age",
                 "a Fish committed with an estimate over 100 ms")
        }
      }
      // A drawable can slip after commit. Check the visible composite after the report and view
      // update, plus the one-refresh backstop. Only the current showing and turn can change the cover.
      if !view.covered, let visiblePass, current(visiblePass.pass), let capture = visiblePass.pass.captured {
        assert(visiblePass.at >= capture && visiblePass.at - capture <= ms(100), "visible Fish age",
               "an over-age Fish remained visible after its presentation report")
        if let suppressBy, now >= suppressBy {
          assert(false, "over-age suppression", "the Fish remained visible one refresh after an over-age report")
        }
      }
      if isOpen && view.covered {
        if let image = view.image {
          let pixels = coverPixels(image)
          let data = image.dataProvider?.data
          let bytes = data.flatMap(CFDataGetBytePtr)
          let center = image.height / 2 * image.bytesPerRow + image.width / 2 * 4
          let tag = bytes.map { $0[center] }
          assert(tag == colour, "cover ownership", "cover tag \(String(describing: tag)), current showing/turn tag \(colour)")
          assert(pixels.fish == 0, "guide-free cover", "the cover contains \(pixels.fish) Fish pixels")
        } else {
          assert(!confirmed, "black with confirmed page", "the current showing and turn have a confirmed guide-free page")
        }
        assert(freshUnderCover < 2, "cover liveness", "cover still up after two fresh trusted presentations")
        if let since = view.followingUnderCoverSince {
          assert(now - since <= refresh, "covered Following status", "status stayed Following under a cover past one refresh")
        }
      } else {
        freshUnderCover = 0
      }
      assert(pausedRetries <= 2, "redraw retries", "\(pausedRetries) consecutive paused retries (limit two)")
      if hold == nil && screen.waiting.isEmpty && (input == .background || (!view.covered && (input == .paused || input == .fixed))) {
        // A live fixed camera frame or a frozen native GPU surface is allowed. The shared copies
        // made by following are the ones that need releasing.
        assert(!pipeline.hasReadablePageForSequenceCheck() && view.image == nil, "CPU-readable lifetime",
               "a readable copy survived \(input.rawValue) after the queues settled")
      }
    }

    private func changeOwner() {
      screen.changeOwner()
      colour += 5
      source = nil
      confirmed = false
      confirmWhenRenderResumes = false
      visiblePass = nil
      suppressBy = nil
      freshUnderCover = 0
      pausedRetries = 0
      pausedDropCommitCount = nil
    }

    private func reopen() {
      ticket += 1
      input = .fixed
      changeOwner()
      pipeline.show(page, turn: turn, ticket: ticket)
      pipeline.feed.open(for: turn)
    }

    private func start() {
      guard isOpen else { return }
      session += 1
      input = .following
      pausedRetries = 0
      view.stopFollowing()
      pipeline.feed.open(for: turn)
      pipeline.follow(TraceBuddyFollowRequest(session: session, corners: sheet, page: PageFollowCheck.page,
                                              guide: guide, fade: 1, ink: SIMD3(1, 0, 0)))
    }

    private func stop(_ next: Input) {
      input = next
      pausedRetries = 0
      pausedDropCommitCount = nil
      view.stopFollowing()
      pipeline.follow(nil)
      if next == .fixed { pipeline.feed.open(for: turn) } else { pipeline.feed.close() }
      if next == .closed || next == .background {
        pipeline.close(keepLast: false)
        changeOwner()
      }
    }

    private func offer(age: UInt64 = ms(3), delay: UInt64 = 0, hold: RenderQueueHold? = nil) {
      guard input == .following || input == .fixed else { return }
      clock.set(clock.now + ms(2))
      encodeDelay.set(delay, hold: hold)
      tracker.next = sheet
      if source == nil { source = Self.frame(colour) }
      pipeline.feed.offer(source!, turn: turn, captured: clock.now - age)
    }

    private static func frame(_ colour: UInt8) -> CVPixelBuffer {
      var buffer: CVPixelBuffer?
      let attributes = [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as [CFString: Any]
      let result = CVPixelBufferCreate(nil, 32, 32, kCVPixelFormatType_32BGRA, attributes as CFDictionary, &buffer)
      expect(result == kCVReturnSuccess && buffer != nil, "allocate the tagged sequence frame")
      let frame = buffer!
      CVPixelBufferLockBaseAddress(frame, [])
      let pixels = CVPixelBufferGetBaseAddress(frame)!.assumingMemoryBound(to: UInt8.self)
      let stride = CVPixelBufferGetBytesPerRow(frame)
      for row in 0..<32 {
        for column in 0..<32 {
          let at = row * stride + column * 4
          pixels[at] = colour
          pixels[at + 1] = colour
          pixels[at + 2] = colour
          pixels[at + 3] = 255
        }
      }
      CVPixelBufferUnlockBaseAddress(frame, [])
      return frame
    }

    private func present(late: UInt64? = 0) -> String {
      guard let pending = screen.take() else { return "no pending pass" }
      let pass = pending.pass
      let kind = pass.captured == nil ? "plain" : "Fish"
      guard let late else {
        if input == .paused && current(pass) && pass.captured == nil && pausedDropCommitCount == nil {
          pausedDropCommitCount = probe.count(.committed)
        }
        pending.report(nil)
        return "drop \(kind) from show \(pass.ticket)/turn \(pass.turn.rawValue)"
      }
      let nextRefresh = lastPresentation.map { $0 + refresh } ?? t0
      let time = max(clock.now, pass.expected + late, nextRefresh)
      clock.set(time)
      lastPresentation = time
      if isOpen { visiblePass = (pass, time) }
      let oldCover = view.covered
      pending.report(time)
      pipeline.settleFollowForSequenceCheck()
      if current(pass) {
        // A completed Fish pass has its own guide-free companion. Confirmation doesn't
        // require the pair to earn tracking credit.
        if hold == nil { confirmed = true } else { confirmWhenRenderResumes = true }
        let trusted: Bool
        if let captured = pass.captured {
          trusted = pipeline.followJudge()?.lastShown == time
          if time - captured > ms(100) {
            suppressBy = time + refresh
          } else if trusted {
            suppressBy = nil
          }
        } else {
          trusted = true
          suppressBy = nil
          pausedRetries = 0
        }
        if oldCover && trusted { freshUnderCover += 1 }
      }
      return "present \(kind) from show \(pass.ticket)/turn \(pass.turn.rawValue) (+\(late / ms(1))ms)"
    }

    private func changeTurn() {
      guard isOpen else { return }
      turn = turn == .portrait ? .landscapeRight : .portrait
      changeOwner()
      pipeline.show(page, turn: turn, ticket: ticket)
      if input != .paused { pipeline.feed.open(for: turn) }
    }

    private func changeRate(_ rate: Int) {
      refresh = ms(1000 / Double(rate))
      pipeline.setRefresh(nanoseconds: refresh)
    }

    func run() {
      let rate = random.take(2) == 0 ? 60 : 120
      changeRate(rate)
      reopen()
      finishStep("open fixed showing at \(rate)Hz")
      offer()
      finishStep("offer fixed frame")
      finishStep(present())
      start()
      finishStep("start following")
      if random.take(3) == 0 {
        let encoded = RenderQueueHold()
        hold = encoded
        offer(hold: encoded)
        encoded.waitUntilParked()
        finishStep("hold after encoding, before commit")
        switch random.take(5) {
        case 0: changeTurn(); finishStep("turn before commit")
        case 1: stop(.paused); finishStep("Pause before commit")
        case 2: stop(.fixed); finishStep("Unlock before commit")
        case 3: stop(.background); finishStep("background before commit")
        default: clock.set(clock.now + ms(100)); finishStep("estimate expires before commit")
        }
        encoded.release()
        hold = nil
        finishStep("resume commit decision")
      } else {
        offer()
        finishStep("judge, encode and commit initial pair")
      }
      finishStep(present())

      for _ in 0..<32 {
        let choice = random.take(24)
        let event: String
        switch choice {
        case 0...5:
          let age = choice == 4 ? ms(95) : ms(3)
          let delay = choice == 5 ? ms(86) : 0
          offer(age: age, delay: delay)
          event = "offer age \(age / ms(1))ms, encode delay \(delay / ms(1))ms"
        case 6...8:
          event = present()
        case 9:
          event = present(late: ms(110))
        case 10:
          event = present(late: nil)
        case 11:
          if input == .paused {
            for _ in 0..<4 {
              guard let pass = screen.waiting.first, pass.captured == nil else { break }
              finishStep(present(late: nil))
            }
          }
          event = "drop burst complete"
        case 12...13:
          let skipped = UInt64(random.take(5) + 1)
          clock.set(clock.now + skipped * refresh)
          pipeline.tickFollow()
          event = "tick +\(skipped) refreshes"
        case 14:
          if hold == nil { hold = RenderQueueHold(queue) }
          event = "hold render queue"
        case 15:
          hold?.release()
          hold = nil
          event = "release render queue"
        case 16:
          changeTurn()
          event = "turn"
        case 17:
          if isOpen { stop(.paused) }
          event = "Pause"
        case 18:
          if isOpen { stop(.fixed) }
          event = "Unlock"
        case 19:
          if isOpen { stop(.background) }
          event = "background"
        case 20:
          if isOpen { stop(.closed) }
          event = "close showing"
        case 21:
          if !isOpen { reopen() }
          event = "reopen showing"
        case 22:
          start()
          event = "start new run"
        default:
          let rate = refresh == ms(1000.0 / 60) ? 120 : 60
          changeRate(rate)
          event = "change to \(rate)Hz"
        }
        finishStep(event)
      }

      hold?.release()
      hold = nil
      stop(.background)
      finishStep("release queue and background")
      // Deliver pending reports so a pass retained by the fake screen cannot mask a lifetime failure.
      for _ in 0..<32 {
        guard !screen.waiting.isEmpty else { break }
        finishStep(present(late: nil))
      }
      assert(screen.waiting.isEmpty, "redraw retries", "closing the showing didn't stop presenting retries")
    }
  }

  static func followSequences(device: MTLDevice) -> Int {
    guard let renderer = try? TraceBuddyUprightRenderer(device: device) else {
      expect(false, "compile Metal shaders for page-follow sequences")
      return 1
    }
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: 32, height: 32, mipmapped: false)
    descriptor.usage = [.renderTarget, .shaderRead]
    descriptor.storageMode = .shared
    let target = Target(device.makeTexture(descriptor: descriptor)!)
    let selected = ProcessInfo.processInfo.environment["TRACEBUDDY_FOLLOW_SEED"].flatMap(UInt64.init)
    let seeds = selected.map { [$0] } ?? Array(1...384).map(UInt64.init)
    var failed: [UInt64] = []
    var printed: Set<String> = []
    let start = DispatchTime.now()
    for seed in seeds {
      let sequence = FollowSequence(seed: seed, renderer: renderer, target: target)
      sequence.run()
      guard !sequence.failures.isEmpty else { continue }
      failed.append(seed)
      let newFailures = sequence.failures.filter { printed.insert($0.invariant).inserted }
      if !newFailures.isEmpty {
        let problems = newFailures.map { "step \($0.step) \($0.invariant): \($0.detail)" }.joined(separator: "; ")
        let trace = sequence.log.enumerated().map { "  \($0.offset + 1). \($0.element)" }.joined(separator: "\n")
        print("FAIL page-follow sequence seed \(seed): \(problems)\n\(trace)")
      }
    }
    let seconds = Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1e9
    print("Page-follow sequences: \(seeds.count) seeds in \(String(format: "%.2f", seconds))s, \(failed.count) failing seeds")
    if !failed.isEmpty { print("Failing seeds: \(failed.map(String.init).joined(separator: ",")); replay with TRACEBUDDY_FOLLOW_SEED=<seed>") }
    return failed.count
  }
}
