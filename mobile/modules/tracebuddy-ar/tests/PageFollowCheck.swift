// Following a moving page (#119) on this Mac. Every timing case runs through the app's own rules and pipeline, driven
// by fakes the app never sets: a clock, a tracker that answers known corners, the screen's answer for each pass, and
// the deadlines. Then the displayed image itself, read back from the GPU: the page stays put near and far while the
// sheet slides, turns, tilts and spins past any angle, the Fish is in the same pass as its own frame, and a missed
// update or a loss takes the Fish away without ever showing newer video. Last, Vision's real tracker on synthetic
// frames, with the per-frame budget measured. Not part of the pod.
// Run on a Mac with npm run check:page-follow (scripts/page-follow-check.sh), part of npm run check. The GPU parts need
// a Metal device: without one they skip, or fail under TRACEBUDDY_NATIVE_STRICT=1 (the macOS CI job).
@preconcurrency import AVFoundation
import CoreGraphics
import CoreVideo
import Foundation
import Metal
import simd

@main
struct PageFollowCheck {
  typealias Judge = TraceBuddyFollowJudge
  typealias Limits = TraceBuddyFollowLimits

  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
      exit(1)
    }
  }

  static let page = CGSize(width: 215.9, height: 279.4)
  /// The sheet from beside it, with room around it to move: the far edge narrower than the near one.
  static let sheet = [CGPoint(x: 0.32, y: 0.30), CGPoint(x: 0.64, y: 0.27), CGPoint(x: 0.72, y: 0.68), CGPoint(x: 0.26, y: 0.70)]
  /// A smaller one, so it can spin all the way round inside the picture.
  static let small = [CGPoint(x: 0.40, y: 0.38), CGPoint(x: 0.60, y: 0.375), CGPoint(x: 0.615, y: 0.62), CGPoint(x: 0.385, y: 0.625)]
  /// Near and far, as the page check's dots: in the middle of the page, 20 mm in from its near and far edges.
  static let far = CGPoint(x: page.width / 2, y: 20), near = CGPoint(x: page.width / 2, y: page.height - 20)

  static func ms(_ value: Double) -> UInt64 { UInt64((value * 1e6).rounded()) }
  static let t0: UInt64 = 5_000_000_000

  // MARK: Geometry for the synthetic motions

  static func matrix(_ m: [Double]) -> simd_double3x3 {
    simd_double3x3(rows: [SIMD3(m[0], m[1], m[2]), SIMD3(m[3], m[4], m[5]), SIMD3(m[6], m[7], m[8])])
  }

  static func apply(_ m: simd_double3x3, _ point: CGPoint) -> CGPoint {
    let seen = m * SIMD3(Double(point.x), Double(point.y), 1)
    return CGPoint(x: seen.x / seen.z, y: seen.y / seen.z)
  }

  /// The sheet moved on the table by `turn` degrees about its middle and `slide` millimetres, as the camera (its table
  /// seen through `base`, then `camera` in the picture) shows it: corners in the sheet's own order.
  static func seen(base: [CGPoint], turn: Double = 0, slide: CGPoint = .zero, camera: simd_double3x3 = matrix_identity_double3x3) -> [CGPoint] {
    let table = matrix(Judge.unitToPicture(base)!)
    let angle = turn * .pi / 180
    let middle = CGPoint(x: page.width / 2, y: page.height / 2)
    return [CGPoint(x: 0, y: 0), CGPoint(x: page.width, y: 0), CGPoint(x: page.width, y: page.height), CGPoint(x: 0, y: page.height)].map { corner in
      let dx = corner.x - middle.x, dy = corner.y - middle.y
      let moved = CGPoint(x: middle.x + dx * cos(angle) - dy * sin(angle) + slide.x, y: middle.y + dx * sin(angle) + dy * cos(angle) + slide.y)
      return apply(camera, apply(table, CGPoint(x: moved.x / page.width, y: moved.y / page.height)))
    }
  }

  /// How far `point` on the sheet is drawn from where the camera sees it, in millimetres on the sheet, when the page is
  /// laid flat through `fitted` and the sheet really is at `truth`.
  static func offMm(_ point: CGPoint, fitted: [CGPoint], truth: [CGPoint]) -> Double {
    let shown = apply(matrix(Judge.unitToPicture(fitted)!), CGPoint(x: point.x / page.width, y: point.y / page.height))
    let back = apply(matrix(Judge.unitToPicture(truth)!).inverse, shown)
    return hypot((back.x * page.width) - point.x, (back.y * page.height) - point.y)
  }

  static func smooth(_ t: Double) -> Double {
    let clamped = min(1, max(0, t))
    return clamped * clamped * (3 - 2 * clamped)
  }

  /// A small, fixed wobble, as a real tracker's corners have.
  static func wobble(_ corners: [CGPoint], _ frame: Int) -> [CGPoint] {
    corners.enumerated().map { index, corner in
      let phase = Double(frame * 7 + index * 13)
      return CGPoint(x: corner.x + 0.0004 * sin(phase), y: corner.y + 0.0004 * cos(phase * 1.3))
    }
  }

  // MARK: Rules

  /// One pair shown: judged with the screen's next refresh expected at `shown`, and shown then.
  @discardableResult
  static func pair(_ judge: inout Judge, captured: UInt64, shown: UInt64, corners: [CGPoint]?, confidence: Double = 1)
    -> (verdict: TraceBuddyFollowVerdict, change: TraceBuddyFollowPhase?) {
    let verdict = judge.judge(TraceBuddyPageObservation(corners: corners, confidence: confidence, captured: captured), expectedAt: shown)
    guard case .show = verdict else { return (verdict, nil) }
    return (verdict, judge.presented(captured: captured, expectedAt: shown, at: shown))
  }

  /// A judge already following at a steady 30 Hz, its last pair shown at `t0` plus `last` ms.
  /// `age`: how old each pair is when shown.
  static func following(frames: Int = 10, age: Double = 25) -> (judge: Judge, last: UInt64) {
    var judge = Judge(corners: sheet, page: page, started: t0)
    var shown: UInt64 = 0
    for frame in 0..<frames {
      shown = t0 + ms(200 + Double(frame) * 1000 / 30)
      pair(&judge, captured: shown - ms(age), shown: shown, corners: sheet)
    }
    expect(judge.phase == .following, "following after \(frames) pairs")
    return (judge, shown)
  }

  static func rules() {
    // Steady pairs at 30 Hz for three seconds: continuous, and no deadline between them changes anything.
    do {
      var judge = Judge(corners: sheet, page: page, started: t0)
      expect(judge.phase == .starting && judge.nextDeadline == t0 + ms(Limits.startMs), "starting, with a start deadline")
      var changes: [TraceBuddyFollowPhase] = []
      for frame in 0..<90 {
        let shown = t0 + ms(40 + Double(frame) * 1000 / 30)
        if let due = judge.nextDeadline, due < shown, let change = judge.tick(now: due) { changes.append(change) }
        if let change = pair(&judge, captured: shown - ms(30), shown: shown, corners: wobble(sheet, frame)).change { changes.append(change) }
      }
      expect(changes == [.following], "one change only, to following: \(changes)")
      expect(judge.counts == TraceBuddyFollowCounts(shown: 90), "every pair counted: \(judge.counts)")
    }
    expect(abs(Limits.missMs - 50) < 1e-9 && Limits.selfRecoveryMs == 75 && Limits.maxAgeMs == 100 && Limits.jumpMm == 3,
           "the spec's limits: a miss at 50 ms (1.5 periods at 30 Hz), recovery strictly before 75 ms, 100 ms old at most, 3 mm")

    // A gap shorter than a miss changes nothing.
    do {
      var (judge, last) = following()
      expect(judge.tick(now: last + ms(49.9)) == nil, "49.9 ms: no miss yet")
      expect(pair(&judge, captured: last + ms(20), shown: last + ms(45), corners: sheet).change == nil && judge.counts.missed == 0, "45 ms: still continuous")
    }
    // A miss at exactly 1.5 periods hides the Fish; a fresh pair strictly before 75 ms shows it again on its own.
    for recovery in [55.0, 66.7, 74.9] {
      var (judge, last) = following()
      expect(judge.nextDeadline == last + ms(50), "the miss is due 50 ms after the last pair shown")
      expect(judge.tick(now: last + ms(50)) == .held, "exactly 50 ms is a miss")
      expect(judge.counts.missed == 1 && judge.nextDeadline == last + ms(75), "counted, and recovery is due at 75 ms")
      let shown = last + ms(recovery)
      let (verdict, change) = pair(&judge, captured: shown - ms(20), shown: shown, corners: sheet)
      expect(verdict == .show(sheet) && change == .following, "\(recovery) ms: recovers without a grown-up")
    }
    // A pair arriving exactly at the miss boundary still scores the miss, and recovers.
    do {
      var (judge, last) = following()
      let (_, change) = pair(&judge, captured: last + ms(20), shown: last + ms(50), corners: sheet)
      expect(change == .following && judge.counts.missed == 1 && judge.phase == .following, "a pair at 50 ms: a miss is scored, then shown")
    }
    // At or past 75 ms: a grown-up, even for a good pair at the deadline.
    do {
      var (judge, last) = following()
      _ = judge.tick(now: last + ms(50))
      expect(pair(&judge, captured: last + ms(60), shown: last + ms(75), corners: sheet).verdict == .lose(.gap), "a pair at exactly 75 ms")
      var (timed, at) = following()
      _ = timed.tick(now: at + ms(50))
      expect(timed.tick(now: at + ms(75)) == .lost(.gap), "a deadline at 75 ms")
      var (skipped, when) = following()
      expect(skipped.tick(now: when + ms(80)) == .lost(.gap), "a deadline that ran late still ends it")
      expect(skipped.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: when + ms(85)), expectedAt: when + ms(90)) == .ignore,
             "nothing after a loss")
      expect(skipped.presented(captured: when + ms(85), expectedAt: when + ms(90), at: when + ms(90)) == nil && skipped.tick(now: when + ms(500)) == nil,
             "and no recovery from it, ever")
      expect(skipped.nextDeadline == nil, "no deadline after a loss")
    }
    // Over age: exactly 100 ms is allowed; any older is skipped, and the clock keeps running from the last pair shown.
    do {
      var (judge, last) = following(age: 95)
      expect(pair(&judge, captured: last + ms(20) - ms(100), shown: last + ms(20), corners: sheet).change == nil && judge.lastShown == last + ms(20),
             "exactly 100 ms old")
      let before = judge.lastShown!
      let verdict = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: before + ms(30) - ms(100.1)), expectedAt: before + ms(30))
      expect(verdict == .skip(.overAge) && judge.lastShown == before && judge.counts.overAge == 1, "100.1 ms old: skipped, the clock not reset")
      expect(judge.tick(now: before + ms(50)) == .held, "so the miss still comes")
      expect(judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: before + ms(70)), expectedAt: before + ms(60)) == .skip(.overAge),
             "captured after it would be shown: a clock that can't be trusted")
    }
    // Replayed and out of order: skipped, and never reset the clock.
    do {
      var (judge, last) = following()
      let captured = judge.trusted.captured
      expect(judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: captured), expectedAt: last + ms(20)) == .skip(.replayed),
             "the same capture again")
      expect(judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: captured - ms(5)), expectedAt: last + ms(20)) == .skip(.replayed),
             "an older capture")
      expect(judge.lastShown == last && judge.counts.replayed == 2, "the clock is where it was")
      expect(judge.presented(captured: captured, expectedAt: last - ms(10), at: last - ms(10)) == nil && judge.lastShown == last,
             "a presentation older than the last one counted")
    }
    // The screen's own timing: a late update or one never shown is never continuous tracking.
    do {
      var (judge, last) = following()
      let expected = last + ms(33.3)
      _ = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: last + ms(10)), expectedAt: expected)
      expect(judge.presented(captured: last + ms(10), expectedAt: expected, at: expected + ms(Limits.lateMs + 0.1)) == nil && judge.lastShown == last,
             "shown more than half a period late: not counted")
      expect(judge.counts.late == 1, "and recorded")
      _ = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: last + ms(15)), expectedAt: last + ms(40))
      expect(judge.presented(captured: last + ms(15), expectedAt: last + ms(40), at: nil) == nil && judge.counts.unshown == 1, "never shown")
      expect(judge.tick(now: last + ms(50)) == .held, "so the screen's delay is a miss")
      var (aged, at) = following()
      _ = aged.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: at - ms(60)), expectedAt: at + ms(30))
      expect(aged.presented(captured: at - ms(60), expectedAt: at + ms(30), at: at + ms(41)) == nil, "on time by its tolerance, but 101 ms old when shown")
      var (onTime, when) = following()
      _ = onTime.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: when + ms(10)), expectedAt: when + ms(33))
      expect(onTime.presented(captured: when + ms(10), expectedAt: when + ms(33), at: when + ms(40)) == nil && onTime.lastShown == when + ms(40),
             "a little late, within half a period: counted from when it really showed")
    }
    // An explicit loss ends following at once, with video still arriving and no time gone.
    for (name, corners, confidence) in [("lost", nil, 1.0), ("unsure", sheet, Limits.minConfidence - 0.01)] as [(String, [CGPoint]?, Double)] {
      var (judge, last) = following()
      expect(pair(&judge, captured: last + ms(5), shown: last + ms(20), corners: corners, confidence: confidence).verdict == .lose(.loss), "\(name): a loss")
      expect(judge.phase == .lost(.loss), "\(name): over")
    }
    // Even an over-age frame's loss is a loss: explicit loss comes before any delivery grace. A replayed one says
    // nothing about the sheet now.
    do {
      var (judge, last) = following()
      expect(judge.judge(TraceBuddyPageObservation(corners: nil, confidence: 0, captured: last - ms(20)), expectedAt: last + ms(90)) == .lose(.loss),
             "a frame 110 ms old that lost the sheet")
      var (replayed, at) = following()
      expect(replayed.judge(TraceBuddyPageObservation(corners: nil, confidence: 0, captured: at - ms(200)), expectedAt: at + ms(20)) == .skip(.replayed),
             "a replayed frame that lost the sheet")
    }
    // An observation that can't be this sheet is a loss, never a delivery gap.
    let invalid: [(String, [CGPoint])] = [
      ("cut off", [CGPoint(x: 0.001, y: 0.30)] + sheet.dropFirst()),
      ("crossed", [sheet[0], sheet[2], sheet[1], sheet[3]]),
      ("mirrored", sheet.reversed()),
      ("tiny", sheet.map { CGPoint(x: 0.5 + ($0.x - 0.5) * 0.1, y: 0.5 + ($0.y - 0.5) * 0.1) }),
      ("a line", [CGPoint(x: 0.2, y: 0.2), CGPoint(x: 0.4, y: 0.2), CGPoint(x: 0.6, y: 0.2), CGPoint(x: 0.8, y: 0.2)]),
      ("three corners", Array(sheet.prefix(3))),
      ("not a number", [CGPoint(x: Double.nan, y: 0.3)] + sheet.dropFirst()),
    ]
    for (name, corners) in invalid {
      var (judge, last) = following()
      expect(pair(&judge, captured: last + ms(5), shown: last + ms(20), corners: corners).verdict == .lose(.invalid), "\(name): invalid")
      expect(Judge(corners: corners, page: page, started: t0).phase == .lost(.invalid), "\(name): never started from")
    }
    // A jump: more than 3 mm beyond the predicted motion at any of nine points. Measured as a correction, never as the
    // distance moved.
    do {
      let shifted = { (mm: Double) in seen(base: sheet, slide: CGPoint(x: mm, y: 0)) }
      var (judge, last) = following()
      expect(pair(&judge, captured: last + ms(10), shown: last + ms(33), corners: shifted(2.9)).verdict == .show(shifted(2.9)), "2.9 mm from rest is followed")
      var (jumped, at) = following()
      expect(pair(&jumped, captured: at + ms(10), shown: at + ms(33), corners: shifted(3.2)).verdict == .lose(.jump), "3.2 mm from rest is a jump")
      expect(Judge.shiftMm(sheet, shifted(3.2), page: page) > 3 && Judge.shiftMm(sheet, sheet, page: page) < 1e-6, "measured on the paper")
    }
    // The start: no pair shown within a second is a loss; no Fish shows meanwhile.
    do {
      var judge = Judge(corners: sheet, page: page, started: t0)
      expect(judge.tick(now: t0 + ms(999)) == nil && judge.tick(now: t0 + ms(1000)) == .lost(.start), "a second with nothing shown")
    }
    // The page's own corners whatever the tracker calls the first: a sheet turned past any angle keeps them.
    for start in 0..<4 {
      let turned = (0..<4).map { sheet[(start + $0) % 4] }
      expect(Judge.inPageOrder(turned, like: sheet) == sheet, "slot \(start) first: back in the page's order")
    }
    print("Follow rules passed: a miss at \(Limits.missMs) ms, recovery strictly before \(Limits.selfRecoveryMs) ms, at most \(Limits.maxAgeMs) ms old, jumps over \(Limits.jumpMm) mm")
  }

  // MARK: Motion

  /// Smooth moves at 30 Hz, as the spec's bench: every pair followed, the page attached near and far.
  static func motions() {
    struct Move { let name: String; let base: [CGPoint]; let seconds: Double; let at: (Double) -> [CGPoint]; let canonical: Bool }
    let tilt = { (t: Double) -> simd_double3x3 in
      // The phone moved 10 to 20 cm and tilted about 20 degrees: the picture shifts and its perspective changes.
      let s = smooth(t)
      return simd_double3x3(rows: [SIMD3(1 + 0.05 * s, 0.03 * s, 0.06 * s), SIMD3(-0.02 * s, 1 - 0.04 * s, 0.05 * s), SIMD3(0.12 * s, 0.1 * s, 1)])
    }
    let moves = [
      Move(name: "a 5 cm slide", base: sheet, seconds: 1, at: { seen(base: sheet, slide: CGPoint(x: 50 * smooth($0), y: 0)) }, canonical: false),
      Move(name: "a 10 cm slide", base: sheet, seconds: 1.5, at: { seen(base: sheet, slide: CGPoint(x: 70 * smooth($0), y: -70 * smooth($0))) }, canonical: false),
      Move(name: "a 15 degree turn", base: sheet, seconds: 1, at: { seen(base: sheet, turn: 15 * smooth($0)) }, canonical: false),
      Move(name: "a camera move with a tilt", base: sheet, seconds: 1.5, at: { seen(base: sheet, camera: tilt($0)) }, canonical: false),
      Move(name: "a slide and turn together", base: sheet, seconds: 1.2, at: { seen(base: sheet, turn: -12 * smooth($0), slide: CGPoint(x: -40 * smooth($0), y: 30 * smooth($0))) }, canonical: false),
      // All the way round in three seconds (up to 180 degrees a second), with a tracker that always starts from the
      // picture’s top left.
      Move(name: "a full turn past every angle", base: small, seconds: 3, at: { seen(base: small, turn: 360 * smooth($0)) }, canonical: true),
    ]
    var worst = 0.0
    for move in moves {
      var judge = Judge(corners: move.base, page: page, started: t0)
      let frames = Int(move.seconds * 30)
      for frame in 0...frames {
        let truth = move.at(Double(frame) / Double(frames))
        var reported = wobble(truth, frame)
        if move.canonical {
          // As a detector would name them: from the corner nearest the picture's top left.
          let first = (0..<4).min { reported[$0].x + reported[$0].y < reported[$1].x + reported[$1].y }!
          reported = (0..<4).map { reported[(first + $0) % 4] }
        }
        let shown = t0 + ms(40 + Double(frame) * 1000 / 30)
        let (verdict, _) = pair(&judge, captured: shown - ms(28), shown: shown, corners: reported)
        guard case .show(let fitted) = verdict else { return expect(false, "\(move.name), frame \(frame): \(verdict)") }
        for (name, point) in [("near", near), ("far", far)] {
          let off = offMm(point, fitted: fitted, truth: truth)
          worst = max(worst, off)
          // Within the tracker’s own wobble: about half a millimetre on the smaller sheet.
          expect(off < 1, "\(move.name), frame \(frame): the \(name) point is \(off) mm off")
        }
      }
      expect(judge.phase == .following && judge.counts.missed == 0, "\(move.name): continuous")
    }
    // A jump in the middle of a smooth slide: a correction beyond 3 mm after the predicted motion.
    var judge = Judge(corners: sheet, page: page, started: t0)
    var outcome: TraceBuddyFollowVerdict = .ignore
    for frame in 0...20 {
      let extra = frame == 20 ? 3.5 : 0
      let shown = t0 + ms(40 + Double(frame) * 1000 / 30)
      outcome = pair(&judge, captured: shown - ms(28), shown: shown, corners: seen(base: sheet, slide: CGPoint(x: 40 * smooth(Double(frame) / 30) + extra, y: 0))).verdict
    }
    expect(outcome == .lose(.jump), "a 3.5 mm correction mid-slide is a jump: \(outcome)")
    print("Follow motions passed: slides, a turn, a camera move with tilt and a full turn, near and far within \(String(format: "%.3f", worst)) mm")
  }

  // MARK: The displayed image, on the GPU

  final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var nanos: UInt64 = t0
    var now: UInt64 { lock.withLock { nanos } }
    func set(_ value: UInt64) { lock.withLock { nanos = value } }
  }

  /// Answers the corners set for each capture, or loses the sheet.
  final class Tracker: TraceBuddyPageTracking, @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [Int: [CGPoint]] = [:]
    private(set) var stopped = 0
    /// Frames it was asked to look at.
    var asked: Int { lock.withLock { looks } }
    private var looks = 0
    var next: [CGPoint]? {
      get { lock.withLock { answers[0] } }
      set { lock.withLock { answers[0] = newValue } }
    }
    func track(_ frame: CVPixelBuffer, from corners: [CGPoint]) -> (corners: [CGPoint], confidence: Double)? {
      lock.withLock {
        looks += 1
        return answers[0].map { ($0, 1) }
      }
    }
    func stop() { lock.withLock { stopped += 1 } }
  }

  /// The screen: each followed pass waits here until the check says when it was shown.
  final class Screen: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [@Sendable (UInt64?) -> Void] = []
    func add(_ report: @escaping @Sendable (UInt64?) -> Void) { lock.withLock { waiting.append(report) } }
    var count: Int { lock.withLock { waiting.count } }
    func show(at time: UInt64?) {
      let report = lock.withLock { waiting.removeFirst() }
      report(time)
    }
  }

  final class Recorder: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [TraceBuddyUprightEvent] = []
    private var dues: [UInt64] = []
    var events: [TraceBuddyUprightEvent] { lock.withLock { list } }
    var follows: [String] {
      events.compactMap { event in
        guard case .follow(_, let phase) = event else { return nil }
        if case .lost(let why) = phase { return "lost(\(why.rawValue))" }
        return phase.name
      }
    }
    var due: UInt64? { lock.withLock { dues.last } }
    func add(_ event: TraceBuddyUprightEvent) { lock.withLock { list.append(event) } }
    func schedule(_ time: UInt64) { lock.withLock { dues.append(time) } }
  }

  final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var semaphores: [String: DispatchSemaphore] = [:]
    private func semaphore(_ point: TraceBuddyUprightProbe) -> DispatchSemaphore {
      lock.withLock {
        let key = "\(point)"
        if let made = semaphores[key] { return made }
        let made = DispatchSemaphore(value: 0)
        semaphores[key] = made
        return made
      }
    }
    func see(_ point: TraceBuddyUprightProbe) { semaphore(point).signal() }
    func wait(_ point: TraceBuddyUprightProbe, _ message: String) {
      expect(semaphore(point).wait(timeout: .now() + 5) == .success, "\(message): reached \(point)")
    }
  }

  final class Target: TraceBuddyUprightTarget, @unchecked Sendable {
    private let lock = NSLock()
    let texture: MTLTexture
    private var asked = 0
    init(_ texture: MTLTexture) { self.texture = texture }
    var count: Int { lock.withLock { asked } }
    func nextTarget() -> TraceBuddyUprightTargetTexture? {
      lock.withLock { asked += 1 }
      return TraceBuddyUprightTargetTexture(texture: texture, drawable: nil)
    }
  }

  static let frameWidth = 1080, frameHeight = 1440

  /// A camera frame: a grey desk, the sheet on it, and a white spot at its near and far points. `desk` adds grain.
  static func frame(_ corners: [CGPoint], desk grain: Bool = false, spots: Bool = true) -> CVPixelBuffer {
    let options = [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]] as [CFString: Any]
    var made: CVPixelBuffer?
    expect(CVPixelBufferCreate(nil, frameWidth, frameHeight, kCVPixelFormatType_32BGRA, options as CFDictionary, &made) == kCVReturnSuccess, "a frame")
    let buffer = made!
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    let bytes = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    var seed: UInt32 = 11
    for row in 0..<frameHeight {
      for column in 0..<frameWidth {
        var value: UInt8 = 40
        if grain {
          seed = seed &* 1_103_515_245 &+ 12345
          value = UInt8(70 + (seed >> 16) % 12)
        }
        let at = row * stride + column * 4
        bytes[at] = value
        bytes[at + 1] = value
        bytes[at + 2] = value
        bytes[at + 3] = 255
      }
    }
    let context = CGContext(data: bytes, width: frameWidth, height: frameHeight, bitsPerComponent: 8, bytesPerRow: stride, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    let place = { (point: CGPoint) in CGPoint(x: point.x * CGFloat(frameWidth), y: (1 - point.y) * CGFloat(frameHeight)) }
    context.setFillColor(CGColor(red: grain ? 0.96 : 0.35, green: grain ? 0.95 : 0.35, blue: grain ? 0.92 : 0.35, alpha: 1))
    context.beginPath()
    for (index, corner) in corners.enumerated() {
      if index == 0 { context.move(to: place(corner)) } else { context.addLine(to: place(corner)) }
    }
    context.closePath()
    context.fillPath()
    if spots {
      let toPicture = matrix(Judge.unitToPicture(corners)!)
      context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
      for point in [near, far] {
        let at = place(apply(toPicture, CGPoint(x: point.x / page.width, y: point.y / page.height)))
        context.fillEllipse(in: CGRect(x: at.x - 6, y: at.y - 6, width: 12, height: 12))
      }
    }
    return buffer
  }

  /// What the page on screen shows: the light spots above and below its middle, and how many pixels the Fish colours.
  static func readBack(_ texture: MTLTexture) -> (far: CGPoint?, near: CGPoint?, fish: Int) {
    let width = texture.width, height = texture.height
    var bytes = [UInt8](repeating: 0, count: width * height * 4)
    texture.getBytes(&bytes, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
    var sums = [(x: 0.0, y: 0.0, n: 0.0), (x: 0.0, y: 0.0, n: 0.0)]
    var fish = 0
    for row in 0..<height {
      for column in 0..<width {
        let at = (row * width + column) * 4
        let (blue, green, red) = (bytes[at], bytes[at + 1], bytes[at + 2])
        if red > 200, green > 200, blue > 200 {
          let half = row < height / 2 ? 0 : 1
          sums[half].x += Double(column) + 0.5
          sums[half].y += Double(row) + 0.5
          sums[half].n += 1
        } else if red > 180, green < 80, blue < 80 {
          fish += 1
        }
      }
    }
    let centre = { (sum: (x: Double, y: Double, n: Double)) in sum.n > 0 ? CGPoint(x: sum.x / sum.n, y: sum.y / sum.n) : nil }
    return (centre(sums[0]), centre(sums[1]), fish)
  }

  static func gpu(device: MTLDevice) {
    let rect = CGRect(x: 0, y: 0, width: 216, height: 279.4)
    let scale = 2.0
    let width = Int((rect.width * scale).rounded()), height = Int((rect.height * scale).rounded())
    let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: width, height: height, mipmapped: false)
    descriptor.usage = [.renderTarget, .shaderRead]
    descriptor.storageMode = .shared
    let target = Target(device.makeTexture(descriptor: descriptor)!)
    let clock = Clock(), tracker = Tracker(), screen = Screen(), recorder = Recorder(), probe = Probe()
    let queue = DispatchQueue(label: "page-follow-check")
    let pipeline = TraceBuddyUprightPipeline(target: target, queue: queue, probe: { point, _ in probe.see(point) }, tracker: { tracker },
                                             clock: { clock.now }, display: { _, report in screen.add(report) },
                                             timer: { recorder.schedule($0) }) { recorder.add($0) }
    let built = DispatchSemaphore(value: 0)
    pipeline.build(device: device) { ok in
      expect(ok, "the shader compiles")
      built.signal()
    }
    built.wait()
    let refresh = ms(1000.0 / 60)
    pipeline.setRefresh(nanoseconds: refresh)
    // The Fish here is a small square in the middle of the page, in red, so it can be told from the white spots.
    let fish = TraceBuddyGuideShape(encoded: [[4, 0.4, 0.45, 0.6, 0.45, 0.6, 0.55, 0.4, 0.55]])!
    let request = { (session: Int) in TraceBuddyFollowRequest(session: session, corners: sheet, page: page, guide: fish, fade: 1, ink: SIMD3(1, 0, 0)) }
    let turn = AVCaptureVideoOrientation.portrait
    // Where the near and far spots belong on the upright page, in pixels.
    let farSpot = CGPoint(x: far.x / page.width * Double(width), y: far.y / page.height * Double(height))
    let nearSpot = CGPoint(x: near.x / page.width * Double(width), y: near.y / page.height * Double(height))
    let mmPerPixel = Double(page.width) / Double(width)
    var worst = 0.0
    func attached(_ seen: (far: CGPoint?, near: CGPoint?, fish: Int), _ message: String) {
      guard let shownFar = seen.far, let shownNear = seen.near else { return expect(false, "\(message): both spots are on the page") }
      let off = max(hypot(shownFar.x - farSpot.x, shownFar.y - farSpot.y), hypot(shownNear.x - nearSpot.x, shownNear.y - nearSpot.y)) * mmPerPixel
      worst = max(worst, off)
      expect(off < 0.75, "\(message): the page is attached near and far (\(off) mm)")
    }

    pipeline.show(TraceBuddyUprightPage(rect: rect, rowMajor: Judge.unitToPicture(sheet)!)!, turn: turn, ticket: 1)
    pipeline.feed.open(for: turn)
    pipeline.follow(request(1))
    queue.sync {}
    expect(recorder.follows == ["starting"], "following starts with no Fish: \(recorder.follows)")
    expect(recorder.due == t0 + ms(Limits.startMs), "the start deadline is due")

    // The sheet slides 6 cm and turns 10 degrees: each frame is drawn through its own fit, with the Fish in the same pass.
    var captured = t0
    var lastShown: UInt64 = 0
    let frames = 24
    var corners = sheet
    for index in 0...frames {
      let t = Double(index) / Double(frames)
      corners = seen(base: sheet, turn: 10 * smooth(t), slide: CGPoint(x: 60 * smooth(t), y: 0))
      captured = t0 + ms(Double(index) * 1000 / 30)
      clock.set(captured + ms(6))
      tracker.next = corners
      pipeline.feed.offer(frame(corners), turn: turn, captured: captured)
      probe.wait(.followed, "frame \(index)")
      probe.wait(.finished, "frame \(index)")
      let seenNow = readBack(target.texture)
      attached(seenNow, "frame \(index)")
      expect(seenNow.fish > 1000, "frame \(index): the Fish is in the same pass as its frame (\(seenNow.fish) pixels)")
      expect(screen.count == 1, "frame \(index): one pass waits for the screen")
      lastShown = captured + ms(6) + refresh
      screen.show(at: lastShown)
      probe.wait(.followTimed, "frame \(index) shown")
      expect(recorder.due == lastShown + ms(Limits.missMs), "frame \(index): the miss is due 50 ms after it showed")
    }
    expect(recorder.follows == ["starting", "following"], "following once the first pair showed: \(recorder.follows)")

    // A missed update: the deadline hides the Fish by redrawing the last frame through its own fit, without it.
    let passes = target.count
    clock.set(recorder.due!)
    pipeline.tickFollow()
    probe.wait(.followTimed, "the miss")
    probe.wait(.finished, "the Fish taken away")
    var seenNow = readBack(target.texture)
    expect(recorder.follows.last == "held" && target.count == passes + 1, "held, with one pass to hide the Fish: \(recorder.follows)")
    expect(seenNow.fish == 0, "no Fish after a missed update")
    attached(seenNow, "the last frame, still through its own fit")
    expect(screen.count == 0, "a redraw is never a new pair for the screen to count")

    // A fresh pair before 75 ms: the Fish comes back on the newly verified alignment, on its own.
    corners = seen(base: sheet, turn: 10, slide: CGPoint(x: 61, y: 0))
    captured = lastShown + ms(40)
    clock.set(lastShown + ms(60) - refresh)
    tracker.next = corners
    pipeline.feed.offer(frame(corners), turn: turn, captured: captured)
    probe.wait(.followed, "recovery")
    probe.wait(.finished, "recovery")
    seenNow = readBack(target.texture)
    attached(seenNow, "recovered")
    expect(seenNow.fish > 1000, "the Fish is back")
    lastShown += ms(60)
    screen.show(at: lastShown)
    probe.wait(.followTimed, "recovery shown")
    expect(recorder.follows.suffix(2) == ["held", "following"], "following again: \(recorder.follows)")

    // An over-age frame is never drawn: the screen keeps the last pair, with its Fish, and the clock runs on.
    let beforeOld = target.count
    clock.set(lastShown + ms(20))
    pipeline.feed.offer(frame(seen(base: sheet, turn: 10, slide: CGPoint(x: 62, y: 0))), turn: turn, captured: lastShown + ms(20) + refresh - ms(101))
    probe.wait(.followed, "an old frame")
    expect(target.count == beforeOld && screen.count == 0, "an over-age frame is skipped, nothing drawn")

    // A loss with newer video still arriving: the Fish goes at once, and the newer frame is never shown.
    tracker.next = nil
    let newer = seen(base: sheet, turn: 4, slide: CGPoint(x: 20, y: 30))
    clock.set(lastShown + ms(25))
    pipeline.feed.offer(frame(newer), turn: turn, captured: lastShown + ms(20))
    probe.wait(.followed, "the loss")
    probe.wait(.finished, "the Fish taken away at the loss")
    seenNow = readBack(target.texture)
    expect(recorder.follows.last == "lost(loss)", "a loss: \(recorder.follows)")
    expect(seenNow.fish == 0, "no Fish after a loss")
    attached(seenNow, "the last trusted frame stays, never the newer one")
    expect(tracker.stopped >= 1, "the tracker let go of the sheet")
    let afterLoss = target.count, looked = tracker.asked
    tracker.next = newer
    clock.set(lastShown + ms(40))
    pipeline.feed.offer(frame(newer), turn: turn, captured: lastShown + ms(35))
    probe.wait(.followed, "after the loss")
    expect(target.count == afterLoss && recorder.follows.last == "lost(loss)", "nothing new is drawn, and nothing recovers, until a grown-up")
    expect(tracker.asked == looked, "and no frame is tracked once the sheet is lost")

    // A grown-up's new run starts afresh, from its own confirmed fit; an old run's deadline says nothing.
    pipeline.follow(request(2))
    queue.sync {}
    pipeline.tickFollow()
    probe.wait(.followTimed, "an early tick")
    expect(recorder.events.last == .follow(session: 2, phase: .starting), "run 2 starts: \(recorder.events.last.map { "\($0)" } ?? "none")")
    pipeline.follow(nil)
    queue.sync {}
    expect(pipeline.followJudge() == nil && tracker.stopped >= 2, "stopping ends the run and lets go of the tracker")
    // Back to the fixed page: no Fish of its own (the screen draws it), and nothing waits for the screen.
    tracker.next = sheet
    pipeline.feed.offer(frame(sheet), turn: turn, captured: lastShown + ms(100))
    probe.wait(.finished, "a fixed frame")
    expect(readBack(target.texture).fish == 0 && screen.count == 0, "a fixed page draws no Fish natively")
    pipeline.close(keepLast: false)
    queue.sync {}
    print("Follow on the GPU passed: \(frames + 1) frames attached within \(String(format: "%.2f", worst)) mm near and far, the Fish in its own frame's pass")
  }

  // MARK: Vision and the per-frame budget

  /// The budget per followed frame on a device: tracking, judging and the pass within one 60 Hz refresh, so a pair
  /// reaches the screen's next refresh and stays well inside the 100 ms age limit, and the queue is free again long
  /// before the next frame at 30 Hz.
  static let deviceBudgetMs = 1000.0 / 60
  /// What this check fails above on a CI Mac: one 30 Hz period. Slower than that, no rate of 30 matched pairs a second
  /// is possible on any machine.
  static let ciLimitMs = 1000 / Limits.targetHz

  /// A busy shared runner can stall any one round, so the budget is measured up to three times and the best round's
  /// p95 is the one gated. Every round must still follow the sheet within 2 mm.
  static let budgetRounds = 3

  static func vision(device: MTLDevice?) {
    let rank = { (values: [Double], share: Double) in values.sorted()[max(0, Int((share * Double(values.count)).rounded(.up)) - 1)] }
    var best: (total: [Double], tracking: [Double], worst: Double)?
    for round in 1...budgetRounds {
      guard let measured = visionRound(device: device) else { return }
      if best == nil || rank(measured.total, 0.95) < rank(best!.total, 0.95) { best = measured }
      if rank(best!.total, 0.95) <= ciLimitMs || round == budgetRounds {
        let (total, tracking, worst) = best!
        let p95 = rank(total, 0.95)
        print(String(format: "Per-frame budget: target %.1f ms on a device (tracking, judging and the pass); measured here %.2f ms median, %.2f ms p95, %.2f ms worst (best of %d round%@); tracking alone %.2f ms p95; near and far within %.2f mm%@",
                     deviceBudgetMs, rank(total, 0.5), p95, total.max() ?? 0, round, round == 1 ? "" : "s", rank(tracking, 0.95), worst,
                     device == nil ? " (no Metal device: tracking only)" : ""))
        expect(p95 <= ciLimitMs, "p95 \(p95) ms is over one 30 Hz period (\(ciLimitMs) ms)")
        return
      }
    }
  }

  /// One measured pass over a sliding, turning sheet; nil once a check has failed.
  static func visionRound(device: MTLDevice?) -> (total: [Double], tracking: [Double], worst: Double)? {
    let tracker = TraceBuddyVisionPageTracker()
    let base = sheet
    var judge = Judge(corners: base, page: page, started: t0)
    let renderer = device.flatMap { try? TraceBuddyUprightRenderer(device: $0) }
    let rect = CGRect(x: 0, y: 0, width: 216, height: 279.4)
    let target: MTLTexture? = device.map { device in
      let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: 648, height: 838, mipmapped: false)
      descriptor.usage = [.renderTarget, .shaderRead]
      descriptor.storageMode = .private
      return device.makeTexture(descriptor: descriptor)!
    }
    let fish = device.flatMap { TraceBuddyGuideLayer.make(TraceBuddyGuideShape(encoded: [[4, 0.4, 0.45, 0.6, 0.45, 0.6, 0.55, 0.4, 0.55]])!, width: 648, height: 838, device: $0) }
    var total: [Double] = [], tracking: [Double] = []
    var worst = 0.0
    let frames = 45
    for index in 0...frames {
      let t = Double(index) / Double(frames)
      let truth = seen(base: base, turn: 6 * smooth(t), slide: CGPoint(x: 40 * smooth(t), y: -15 * smooth(t)))
      let picture = frame(truth, desk: true, spots: false)
      let captured = t0 + ms(Double(index) * 1000 / 30)
      let start = DispatchTime.now().uptimeNanoseconds
      let found = tracker.track(picture, from: judge.corners)
      let tracked = DispatchTime.now().uptimeNanoseconds
      let verdict = judge.judge(TraceBuddyPageObservation(corners: found?.corners, confidence: found?.confidence ?? 0, captured: captured),
                                expectedAt: captured + ms(20))
      guard case .show(let fitted) = verdict else {
        expect(false, "Vision, frame \(index): \(verdict), confidence \(found?.confidence ?? -1)")
        return nil
      }
      if let renderer, let target, let fish {
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = target
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        let done = DispatchSemaphore(value: 0)
        expect(renderer.draw(picture, page: TraceBuddyUprightPage(rect: rect, rowMajor: Judge.unitToPicture(fitted)!)!, pass: pass, drawable: nil,
                             guide: TraceBuddyGuidePass(layer: fish, ink: SIMD3(1, 0, 0), fade: 1)) { drew in
          expect(drew, "the GPU drew the followed pass")
          done.signal()
        }, "the pass was sent")
        done.wait()
        renderer.flush()
      }
      let end = DispatchTime.now().uptimeNanoseconds
      _ = judge.presented(captured: captured, expectedAt: captured + ms(20), at: captured + ms(20))
      // The first frames warm Vision and the GPU up.
      if index >= 3 {
        total.append(Double(end - start) / 1e6)
        tracking.append(Double(tracked - start) / 1e6)
      }
      for point in [near, far] { worst = max(worst, offMm(point, fitted: fitted, truth: truth)) }
    }
    tracker.stop()
    expect(judge.phase == .following, "Vision follows a sliding, turning sheet without a loss or a jump")
    expect(worst < 2, "Vision keeps near and far within 2 mm on synthetic frames: \(worst) mm")
    return total.isEmpty ? nil : (total, tracking, worst)
  }

  static func shapes() {
    expect(TraceBuddyGuideShape(encoded: [[3, 0, 0, 1, 0, 1, 1]]) != nil, "a triangle")
    expect(TraceBuddyGuideShape(encoded: [[3, 0, 0, 1, 0, 1, 1, 4, 0, 0, 1, 0, 1, 1, 0, 1], []]) != nil, "two outlines in one path, and an empty path")
    for (name, bad) in [("empty", [] as [[Double]]), ("only empty paths", [[]]), ("too few points", [[2, 0, 0, 1, 1]]), ("cut short", [[4, 0, 0, 1, 0, 1, 1]]),
                        ("not a count", [[3.5, 0, 0, 1, 0, 1, 1]]), ("not a number", [[3, 0, 0, Double.nan, 0, 1, 1]]), ("negative", [[-3, 0, 0]])] {
      expect(TraceBuddyGuideShape(encoded: bad) == nil, "\(name) is refused")
    }
  }

  static func main() {
    shapes()
    rules()
    motions()
    let device = MTLCreateSystemDefaultDevice()
    if let device {
      print("Metal device: \(device.name)")
      gpu(device: device)
    } else {
      expect(ProcessInfo.processInfo.environment["TRACEBUDDY_NATIVE_STRICT"] != "1", "no Metal device: the GPU follow checks can't run (TRACEBUDDY_NATIVE_STRICT=1)")
      print("SKIP: follow checks on the GPU: no Metal device on this machine")
    }
    vision(device: device)
    print("Page follow checks passed")
  }
}
