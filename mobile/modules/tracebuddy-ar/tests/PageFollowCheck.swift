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
    // A pair arriving exactly at the miss boundary still scores the miss, whether the deadline ran first or not.
    do {
      var (judge, last) = following()
      let (_, change) = pair(&judge, captured: last + ms(20), shown: last + ms(50), corners: sheet)
      expect(change == nil && judge.counts.missed == 1 && judge.phase == .following, "a pair at 50 ms before the deadline ran: a miss is scored, and it shows")
      var (timed, at) = following()
      expect(timed.tick(now: at + ms(50)) == .held, "the deadline at 50 ms")
      let (_, back) = pair(&timed, captured: at + ms(20), shown: at + ms(50), corners: sheet)
      expect(back == .following && timed.counts.missed == 1, "then the pair at 50 ms shows the new place: one miss, not two")
    }
    // Judging a pair never changes the phase for a miss: only the deadline does, so a pair judged past the miss and
    // then never shown can't swallow the hide (#119 review).
    do {
      var (judge, last) = following()
      let verdict = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: last + ms(30)), expectedAt: last + ms(55))
      expect(verdict == .show(sheet) && judge.phase == .following && judge.counts.missed == 0, "a pair expected at 55 ms is taken, and nothing is hidden yet")
      expect(judge.tick(now: last + ms(50)) == .held, "the deadline at 50 ms still hides the Fish")
      expect(judge.presented(captured: last + ms(30), expectedAt: last + ms(55), at: nil) == nil && judge.phase == .held, "and the pair never shown leaves it hidden")
      expect(judge.tick(now: last + ms(75)) == .lost(.gap), "until 75 ms")
    }
    // A pair the screen showed late, or over age, was on the screen with its Fish all the same: never continuous, so
    // the Fish goes at once (#119 review).
    do {
      var (judge, last) = following()
      _ = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: last + ms(10)), expectedAt: last + ms(20))
      expect(judge.presented(captured: last + ms(10), expectedAt: last + ms(20), at: last + ms(20 + Limits.lateMs + 1)) == .held,
             "shown late, before any miss: hidden at once")
      expect(judge.lastShown == last && judge.counts.late == 1, "and the clock still runs from the last pair counted")
      var (aged, at) = following()
      _ = aged.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: at + ms(1)), expectedAt: at + ms(30))
      expect(aged.presented(captured: at + ms(1), expectedAt: at + ms(30), at: at + ms(40)) == nil, "on time and young: counted")
      _ = aged.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: at + ms(2)), expectedAt: at + ms(45))
      expect(aged.presented(captured: at + ms(2), expectedAt: at + ms(45), at: at + ms(2) + ms(100.5)) == .held, "100.5 ms old when shown: hidden at once")
    }
    // An answer about an older presentation than one already counted says nothing, even one that would be late: the
    // screen has already moved past it (#218 review).
    do {
      var (judge, last) = following()
      let look = { (captured: UInt64) in TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: captured) }
      _ = judge.judge(look(last + ms(1)), expectedAt: last + ms(18))
      _ = judge.judge(look(last + ms(15)), expectedAt: last + ms(39))
      expect(judge.presented(captured: last + ms(15), expectedAt: last + ms(39), at: last + ms(40)) == nil && judge.lastShown == last + ms(40),
             "the newer presentation answered first: counted")
      expect(judge.presented(captured: last + ms(1), expectedAt: last + ms(18), at: last + ms(36)) == nil && judge.phase == .following
             && judge.counts.late == 0 && judge.lastShown == last + ms(40), "then the older one, late as it was, says nothing")
    }
    // At or past 75 ms: a grown-up, even for a good pair at the deadline.
    do {
      var (judge, last) = following()
      _ = judge.tick(now: last + ms(50))
      // Only expected at 75 ms: skipped, and held until the deadline ends it on the clock (#218 review).
      expect(pair(&judge, captured: last + ms(60), shown: last + ms(75), corners: sheet).verdict == .skip(.tooLate) && judge.phase == .held,
             "a pair expected at exactly 75 ms is skipped, never a loss from an estimate")
      expect(judge.counts.tooLate == 1 && judge.tick(now: last + ms(75)) == .lost(.gap), "the deadline at 75 ms ends it")
      var (shownLate, then) = following()
      _ = shownLate.tick(now: then + ms(50))
      expect(shownLate.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: then + ms(55)), expectedAt: then + ms(70)) == .show(sheet),
             "expected at 70 ms: drawn")
      expect(shownLate.presented(captured: then + ms(55), expectedAt: then + ms(70), at: then + ms(75)) == .lost(.gap),
             "but really shown at exactly 75 ms: a grown-up, on the screen's own clock")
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
      expect(judge.presented(captured: last + ms(10), expectedAt: expected, at: expected + ms(Limits.lateMs + 0.1)) == .held && judge.lastShown == last,
             "shown more than half a period late: not counted, and the Fish goes")
      expect(judge.counts.late == 1, "and recorded")
      _ = judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: last + ms(15)), expectedAt: last + ms(40))
      expect(judge.presented(captured: last + ms(15), expectedAt: last + ms(40), at: nil) == nil && judge.counts.unshown == 1, "never shown")
      expect(judge.tick(now: last + ms(75)) == .lost(.gap), "so the screen's delay runs on to the gap")
      var (unseen, when0) = following()
      _ = unseen.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: when0 + ms(15)), expectedAt: when0 + ms(40))
      expect(unseen.presented(captured: when0 + ms(15), expectedAt: when0 + ms(40), at: nil) == nil && unseen.tick(now: when0 + ms(50)) == .held,
             "a pair never shown is a miss at 50 ms")
      var (aged, at) = following()
      _ = aged.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: at - ms(60)), expectedAt: at + ms(30))
      expect(aged.presented(captured: at - ms(60), expectedAt: at + ms(30), at: at + ms(41)) == .held && aged.lastShown == at,
             "on time by its tolerance, but 101 ms old when shown: not counted, and the Fish goes")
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
    // Exactly 3 mm is not a jump, even where the nine-point measure rounds it a hair over; 3.01 mm is (#119 review).
    do {
      let wide = CGSize(width: 216, height: 279.4)
      let rest = [CGPoint(x: 0.23, y: 0.2), CGPoint(x: 0.78, y: 0.2), CGPoint(x: 0.78, y: 0.8), CGPoint(x: 0.23, y: 0.8)]
      let slid = { (mm: Double) in rest.map { CGPoint(x: $0.x + mm / 216 * 0.55, y: $0.y) } }
      expect(Judge.shiftMm(rest, slid(3), page: wide) > 3, "the measure rounds exactly 3 mm up here: \(Judge.shiftMm(rest, slid(3), page: wide))")
      for (mm, followed) in [(3.0, true), (3.01, false)] {
        var judge = Judge(corners: rest, page: wide, started: t0)
        for frame in 0..<3 {
          let shown = t0 + ms(200 + Double(frame) * 1000 / 30)
          _ = judge.judge(TraceBuddyPageObservation(corners: rest, confidence: 1, captured: shown - ms(20)), expectedAt: shown)
          _ = judge.presented(captured: shown - ms(20), expectedAt: shown, at: shown)
        }
        let shown = t0 + ms(300)
        let verdict = judge.judge(TraceBuddyPageObservation(corners: slid(mm), confidence: 1, captured: shown - ms(20)), expectedAt: shown)
        expect(followed ? verdict == .show(slid(mm)) : verdict == .lose(.jump), "\(mm) mm from rest: \(verdict)")
      }
    }
    // A frame whose capture time couldn't be read on the screen's clock: never shown with the Fish, and the clock runs on.
    do {
      var (judge, last) = following()
      expect(judge.judge(TraceBuddyPageObservation(corners: sheet, confidence: 1, captured: nil), expectedAt: last + ms(20)) == .skip(.untimed),
             "an untimed frame is skipped")
      expect(judge.counts.untimed == 1 && judge.lastShown == last, "counted, the clock not reset")
      expect(judge.judge(TraceBuddyPageObservation(corners: nil, confidence: 0, captured: nil), expectedAt: last + ms(20)) == .lose(.loss),
             "but a loss is a loss, whenever it was seen")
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

  /// The screen: each pass waits here until the check says when it was shown, or that it never was.
  final class Screen: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [(fish: Bool, report: @Sendable (UInt64?) -> Void)] = []
    private var displayed: (time: UInt64, fish: Bool)?
    /// What the fake screen showed, independently of the pipeline's interpretation of the callback.
    var displayedFish: Bool { lock.withLock { displayed?.fish == true } }
    func add(fish: Bool, _ report: @escaping @Sendable (UInt64?) -> Void) { lock.withLock { waiting.append((fish, report)) } }
    /// Passes with the Fish waiting.
    var count: Int { lock.withLock { waiting.filter(\.fish).count } }
    /// Passes without it waiting.
    var plainCount: Int { lock.withLock { waiting.filter { !$0.fish }.count } }
    /// Reports the oldest matching pass by default. Reporting a newer pass first lets callbacks arrive out of order.
    func show(at time: UInt64?, fish: Bool = true, newest: Bool = false) {
      let report = lock.withLock { () -> (@Sendable (UInt64?) -> Void)? in
        let index = newest ? waiting.lastIndex(where: { $0.fish == fish }) : waiting.firstIndex(where: { $0.fish == fish })
        guard let index else { return nil }
        if let time, time > (displayed?.time ?? 0) { displayed = (time, fish) }
        return waiting.remove(at: index).report
      }
      guard let report else { return expect(false, "a pass \(fish ? "with" : "without") the Fish waits for the screen") }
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
    var veils: [Bool] {
      events.compactMap { event in
        guard case .veil(let on) = event else { return nil }
        return on
      }
    }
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
    private var counts: [String: Int] = [:]
    func see(_ point: TraceBuddyUprightProbe) {
      lock.withLock { counts["\(point)", default: 0] += 1 }
      semaphore(point).signal()
    }
    func count(_ point: TraceBuddyUprightProbe) -> Int { lock.withLock { counts["\(point)", default: 0] } }
    func wait(_ point: TraceBuddyUprightProbe, _ message: String) {
      expect(semaphore(point).wait(timeout: .now() + 5) == .success, "\(message): reached \(point)")
    }
  }

  /// A one-shot barrier after an in-flight callback reads the showing, with both pipeline locks free.
  final class ShowingReadBarrier: @unchecked Sendable {
    private let lock = NSLock()
    private var armed = false
    private let read = DispatchSemaphore(value: 0)
    private let resume = DispatchSemaphore(value: 0)

    func arm() { lock.withLock { armed = true } }

    func holdIfArmed() {
      let hold = lock.withLock {
        defer { armed = false }
        return armed
      }
      guard hold else { return }
      read.signal()
      expect(resume.wait(timeout: .now() + 5) == .success, "the test released the held presentation callback")
    }

    func whileHeld(_ change: () -> Void) {
      expect(read.wait(timeout: .now() + 5) == .success, "the presentation callback read its showing before the change")
      change()
      resume.signal()
    }
  }

  /// What passes draw into. `stall` makes the next ask wait, as a layer with no drawable free does, until `release`.
  final class Target: TraceBuddyUprightTarget, @unchecked Sendable {
    private let lock = NSLock()
    let texture: MTLTexture
    private var asked = 0
    private var held: DispatchSemaphore?
    /// Signalled when an ask starts waiting.
    let waiting = DispatchSemaphore(value: 0)
    init(_ texture: MTLTexture) { self.texture = texture }
    var count: Int { lock.withLock { asked } }
    func stall() { lock.withLock { held = DispatchSemaphore(value: 0) } }
    func release() {
      let gate = lock.withLock { () -> DispatchSemaphore? in
        defer { held = nil }
        return held
      }
      gate?.signal()
    }
    func nextTarget() -> TraceBuddyUprightTargetTexture? {
      let gate = lock.withLock { () -> DispatchSemaphore? in
        asked += 1
        return held
      }
      if let gate {
        waiting.signal()
        gate.wait()
      }
      return TraceBuddyUprightTargetTexture(texture: texture, drawable: nil)
    }
  }

  static let frameWidth = 1080, frameHeight = 1440

  /// A camera frame: a grey desk, the sheet on it, and a white spot at its near and far points. `desk` adds grain.
  /// `tone`: the sheet's grey, to tell one frame from another on the screen.
  static func frame(_ corners: [CGPoint], desk grain: Bool = false, spots: Bool = true, tone: Double = 0.35) -> CVPixelBuffer {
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
    context.setFillColor(CGColor(red: grain ? 0.96 : tone, green: grain ? 0.95 : tone, blue: grain ? 0.92 : tone, alpha: 1))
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

  /// How many pixels of a cover picture the Fish colours, and how many are the white spots on the page.
  static func coverPixels(_ picture: CGImage) -> (fish: Int, white: Int) {
    guard let data = picture.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return (0, 0) }
    var fish = 0, white = 0
    for row in 0..<picture.height {
      for column in 0..<picture.width {
        let at = row * picture.bytesPerRow + column * 4
        let (blue, green, red) = (bytes[at], bytes[at + 1], bytes[at + 2])
        if red > 200, green > 200, blue > 200 { white += 1 } else if red > 180, green < 80, blue < 80 { fish += 1 }
      }
    }
    return (fish, white)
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
                                             clock: { clock.now }, display: { _, fish, report in screen.add(fish: fish, report) },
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
    pipeline.settle()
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

    // A missed update: the deadline hides the Fish by drawing again the page the screen last showed, without it.
    let passes = target.count
    clock.set(recorder.due!)
    pipeline.tickFollow()
    probe.wait(.followTimed, "the miss")
    probe.wait(.finished, "the Fish taken away")
    var seenNow = readBack(target.texture)
    expect(recorder.follows.last == "held" && target.count == passes + 1, "held, with one pass to hide the Fish: \(recorder.follows)")
    expect(seenNow.fish == 0, "no Fish after a missed update")
    attached(seenNow, "the last page shown, still where its own frame put it")
    expect(screen.count == 0 && screen.plainCount == 1, "a redraw is never a new pair for the screen to count")
    expect(pipeline.followScreen == (fish: true, veiled: false), "the Fish is on the screen until that pass shows")
    // On the first refresh after the miss, and before the recovery pair drawn after it: the screen shows passes in the
    // order they were committed.
    screen.show(at: lastShown + ms(55), fish: false)
    probe.wait(.screened, "the pass without the Fish shown")
    expect(pipeline.followScreen == (fish: false, veiled: false), "then it is gone")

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
    let committedBefore = probe.count(.committed)
    clock.set(lastShown + ms(20))
    pipeline.feed.offer(frame(seen(base: sheet, turn: 10, slide: CGPoint(x: 62, y: 0))), turn: turn, captured: lastShown + ms(20) + refresh - ms(101))
    probe.wait(.followed, "an old frame")
    expect(probe.count(.committed) == committedBefore && screen.count == 0, "an over-age frame is skipped, nothing drawn")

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
    pipeline.settle()
    pipeline.tickFollow()
    probe.wait(.followTimed, "an early tick")
    expect(recorder.events.last == .follow(session: 2, phase: .starting), "run 2 starts: \(recorder.events.last.map { "\($0)" } ?? "none")")
    pipeline.follow(nil)
    pipeline.settle()
    expect(pipeline.followJudge() == nil && tracker.stopped >= 2, "stopping ends the run and lets go of the tracker")
    // Back to the fixed page: no Fish of its own (the screen draws it), and nothing waits for the screen.
    tracker.next = sheet
    pipeline.feed.offer(frame(sheet), turn: turn, captured: lastShown + ms(100))
    probe.wait(.finished, "a fixed frame")
    expect(readBack(target.texture).fish == 0 && screen.count == 0, "a fixed page draws no Fish natively")
    pipeline.close(keepLast: false)
    pipeline.settle()
    print("Follow on the GPU passed: \(frames + 1) frames attached within \(String(format: "%.2f", worst)) mm near and far, the Fish in its own frame's pass")
  }

  // MARK: Faults on the GPU (#119 review)

  /// Whether anything still holds a camera frame's pixels: the GPU's texture of it keeps its surface in use, which is
  /// also what keeps the camera's small pool from handing that buffer out again. The buffer object itself goes at once.
  static func held(_ surface: IOSurfaceRef, by pipeline: TraceBuddyUprightPipeline) -> Bool {
    let deadline = Date().addingTimeInterval(2)
    while IOSurfaceIsInUse(surface), Date() < deadline {
      pipeline.settle()
      Thread.sleep(forTimeInterval: 0.01)
    }
    return IOSurfaceIsInUse(surface)
  }

  /// A pipeline following the sheet through fakes, a pair at a time.
  final class Rig {
    let target: Target
    let clock = Clock(), tracker = Tracker(), screen = Screen(), recorder = Recorder(), probe = Probe()
    let queue = DispatchQueue(label: "page-follow-rig")
    let pipeline: TraceBuddyUprightPipeline
    let refresh: UInt64
    let rect = CGRect(x: 0, y: 0, width: 216, height: 279.4)
    let turn = AVCaptureVideoOrientation.portrait
    /// When the screen showed the last pair counted.
    var lastShown: UInt64 = 0
    /// The pixels of the last frame offered.
    var surface: IOSurfaceRef?
    var next: UInt64 = t0 + ms(10)

    init(device: MTLDevice, refreshRate: Double = 60, showingRead: ShowingReadBarrier? = nil,
         beforeFollowCommit: (@Sendable (Clock) -> Void)? = nil) {
      let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: TraceBuddyUprightRenderer.pixelFormat, width: 432, height: 559, mipmapped: false)
      descriptor.usage = [.renderTarget, .shaderRead]
      descriptor.storageMode = .shared
      let target = Target(device.makeTexture(descriptor: descriptor)!)
      let (clock, tracker, screen, recorder, probe) = (self.clock, self.tracker, self.screen, self.recorder, self.probe)
      self.target = target
      refresh = ms(1000 / refreshRate)
      pipeline = TraceBuddyUprightPipeline(target: target, queue: queue, probe: { point, _ in
        if point == .followShowingRead { showingRead?.holdIfArmed() }
        if point == .beforeFollowCommit { beforeFollowCommit?(clock) }
        probe.see(point)
      }, tracker: { tracker },
                                           clock: { clock.now }, display: { _, fish, report in screen.add(fish: fish, report) },
                                           timer: { recorder.schedule($0) }) { recorder.add($0) }
      let built = DispatchSemaphore(value: 0)
      pipeline.build(device: device) { ok in
        expect(ok, "the shader compiles")
        built.signal()
      }
      built.wait()
      pipeline.setRefresh(nanoseconds: refresh)
    }

    var page: TraceBuddyUprightPage { TraceBuddyUprightPage(rect: rect, rowMajor: Judge.unitToPicture(sheet)!)! }

    func request(_ session: Int) -> TraceBuddyFollowRequest {
      TraceBuddyFollowRequest(session: session, corners: sheet, page: PageFollowCheck.page,
                              guide: TraceBuddyGuideShape(encoded: [[4, 0.4, 0.45, 0.6, 0.45, 0.6, 0.55, 0.4, 0.55]])!, fade: 1, ink: SIMD3(1, 0, 0))
    }

    /// Opens showing `ticket` and starts run 1.
    func start(ticket: Int = 1) {
      pipeline.show(page, turn: turn, ticket: ticket)
      pipeline.feed.open(for: turn)
      pipeline.follow(request(1))
      pipeline.settle()
    }

    /// Every pass committed so far has been finished by the GPU and the queue.
    func drain(_ message: String) {
      let deadline = Date().addingTimeInterval(5)
      repeat {
        pipeline.settle()
        if probe.count(.finished) >= probe.count(.committed) { return }
        Thread.sleep(forTimeInterval: 0.002)
      } while Date() < deadline
      expect(false, "\(message): every pass finished")
    }

    /// One frame of the sheet, captured at `captured` and judged with the clock at `at`, so it is expected a refresh
    /// later. Waits until it has been judged and, if drawn, finished.
    func offer(_ corners: [CGPoint] = sheet, captured: UInt64?, at now: UInt64, tone: Double = 0.35,
               orientation: AVCaptureVideoOrientation? = nil) {
      clock.set(now)
      tracker.next = corners
      let committed = probe.count(.committed)
      autoreleasepool {
        let buffer = frame(corners, tone: tone)
        surface = CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue()
        pipeline.feed.offer(buffer, turn: orientation ?? turn, captured: captured)
      }
      probe.wait(.followed, "a frame judged")
      if probe.count(.committed) > committed { drain("a followed pass") }
    }

    /// A pair drawn and shown on time, a refresh after it was drawn.
    func pair(tone: Double = 0.35) {
      let captured = next
      offer(captured: captured, at: captured + ms(2), tone: tone)
      expect(screen.count == 1, "a pair waits for the screen")
      lastShown = captured + ms(2) + refresh
      screen.show(at: lastShown)
      probe.wait(.followTimed, "a pair shown")
      next = captured + ms(1000.0 / 30)
    }

    /// Run 1 following, its last pair shown at `lastShown`.
    func following(pairs: Int = 3) {
      start()
      for _ in 0..<pairs { pair() }
      pipeline.settle()
      expect(recorder.follows == ["starting", "following"], "following: \(recorder.follows)")
    }

    func tick(at now: UInt64, _ message: String) {
      clock.set(now)
      pipeline.tickFollow()
      probe.wait(.followTimed, message)
    }

    func showPlainIfQueued(at time: UInt64) {
      guard screen.plainCount > 0 else { return }
      screen.show(at: time, fish: false)
      probe.wait(.screened, "a guide-free pass shown")
    }

    /// Whether a Fish shows on the screen as the pipeline knows it: on the newest pass shown, and not covered.
    var visibleFish: Bool {
      let screen = pipeline.followScreen
      return screen.fish && !screen.veiled
    }

    /// What the fake compositor displays, including the cover delivered to the view.
    var displayedFish: Bool { screen.displayedFish && recorder.veils.last != true }

    /// The sheet's grey on the page as last drawn, from a point clear of the Fish and the spots: a sheet of 0.6 reads
    /// above a half, one of 0.35 below.
    var tone: Double {
      let texture = target.texture
      var pixel = [UInt8](repeating: 0, count: 4)
      texture.getBytes(&pixel, bytesPerRow: texture.width * 4, from: MTLRegionMake2D(texture.width / 4, texture.height / 2, 1, 1), mipmapLevel: 0)
      return Double(pixel[2]) / 255
    }
  }

  static func faults(device: MTLDevice) {
    // A layer with no drawable free: drawing waits, the deadlines don't. The miss hides at 50 ms and the gap pauses at
    // 75 ms on time, the Fish still on the screen is covered, and the frame that waited is never shown with a Fish.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.target.stall()
      rig.clock.set(last + ms(12))
      rig.tracker.next = sheet
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: last + ms(10))
      expect(rig.target.waiting.wait(timeout: .now() + 5) == .success, "the pass waits for a drawable")
      rig.tick(at: last + ms(50), "the miss while drawing waits")
      expect(rig.recorder.follows.last == "held", "held at 50 ms while drawing waits: \(rig.recorder.follows)")
      expect(rig.visibleFish, "the old Fish is still on the screen: nothing could be drawn")
      expect(rig.recorder.due == last + ms(75), "the gap is due at 75 ms")
      rig.tick(at: last + ms(75), "the gap while drawing waits")
      expect(rig.recorder.follows.last == "lost(gap)", "a grown-up at 75 ms, on time: \(rig.recorder.follows)")
      let covered = last + ms(50) + 2 * rig.refresh
      expect(rig.recorder.due == covered, "covered two refreshes after the Fish had to go")
      rig.tick(at: covered, "the cover")
      expect(rig.recorder.veils == [true] && !rig.visibleFish, "the page is covered: no Fish shows")
      // Covered with the last page the screen showed, without the Fish, read without a drawable: never black when
      // there is one (#218 review).
      if let picture = rig.pipeline.coverPicture() {
        let seen = coverPixels(picture)
        expect(picture.width == rig.target.texture.width && picture.height == rig.target.texture.height, "the cover is the page's size")
        expect(seen.fish == 0 && seen.white > 50, "the cover is the page without the Fish: \(seen)")
      } else {
        expect(false, "a page the screen showed without the Fish covers it, not black")
      }
      let committed = rig.probe.count(.committed)
      rig.target.release()
      rig.probe.wait(.followed, "the waiting frame judged")
      rig.drain("the hide drawn")
      expect(rig.screen.count == 0, "the frame that waited is never drawn with a Fish")
      expect(rig.probe.count(.committed) == committed + 1 && rig.screen.plainCount == 1, "only the page without the Fish is drawn")
      expect(readBack(rig.target.texture).fish == 0, "and it has none")
      rig.screen.show(at: covered + rig.refresh, fish: false)
      rig.probe.wait(.screened, "the hide shown")
      expect(rig.recorder.veils == [true, false] && !rig.visibleFish, "once it shows, the cover goes")
    }
    // A wait for a drawable counts in the frame's age: a frame that would be 101 ms old by the time it can be shown is
    // never drawn with a Fish.
    do {
      let rig = Rig(device: device)
      rig.start()
      rig.target.stall()
      rig.clock.set(t0 + ms(6))
      rig.tracker.next = sheet
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0 + ms(5))
      expect(rig.target.waiting.wait(timeout: .now() + 5) == .success, "the pass waits for a drawable")
      rig.clock.set(t0 + ms(89.4))
      rig.target.release()
      rig.probe.wait(.followed, "judged once the drawable came")
      rig.pipeline.settle()
      expect(rig.pipeline.followJudge()?.counts.overAge == 1 && rig.screen.count == 0 && rig.probe.count(.committed) == 0,
             "101 ms old by its refresh: skipped, never drawn")
      expect(rig.pipeline.coverPicture() == nil, "no page shown without the Fish yet: a cover would be black")
    }
    // A pair the screen showed late: the Fish goes at once, drawn again without it from that same page.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(10), at: last + ms(12), tone: 0.6)
      let expected = last + ms(12) + rig.refresh
      rig.screen.show(at: expected + ms(Limits.lateMs + 1))
      rig.probe.wait(.followTimed, "the late pair")
      rig.drain("the Fish taken away")
      expect(rig.recorder.follows.last == "held" && rig.pipeline.followJudge()?.counts.late == 1, "shown late: held at once: \(rig.recorder.follows)")
      expect(rig.screen.plainCount == 1 && readBack(rig.target.texture).fish == 0, "the page drawn again without the Fish")
      expect(rig.tone > 0.5, "the page the screen showed, late as it was: \(rig.tone)")
      expect(rig.pipeline.followJudge()?.lastShown == last, "and the clock still runs from the last pair counted")
    }
    // A pair already on its way when the miss comes: the miss still hides at 50 ms, whatever becomes of the pair.
    for shown in [nil, ms(55)] as [UInt64?] {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(30), at: last + ms(55) - rig.refresh, tone: 0.6)
      expect(rig.screen.count == 1, "a pair expected at 55 ms waits for the screen")
      let drawn = rig.probe.count(.committed)
      rig.tick(at: last + ms(50), "the miss")
      rig.pipeline.settle()
      expect(rig.recorder.follows.last == "held", "held at 50 ms with a pair on its way: \(rig.recorder.follows)")
      expect(rig.probe.count(.committed) == drawn, "no old page drawn over the pair on its way")
      rig.screen.show(at: shown.map { last + $0 })
      rig.probe.wait(.followTimed, "the pair answered for")
      rig.drain("after the answer")
      if shown == nil {
        expect(rig.recorder.follows.last == "held" && rig.probe.count(.committed) == drawn + 1, "never shown: the Fish goes: \(rig.recorder.follows)")
        expect(readBack(rig.target.texture).fish == 0 && rig.tone < 0.5, "the last page the screen showed, without the Fish")
      } else {
        expect(rig.recorder.follows.suffix(2) == ["held", "following"], "shown on the first missed refresh: following again: \(rig.recorder.follows)")
        expect(rig.probe.count(.committed) == drawn && readBack(rig.target.texture).fish > 1000, "only the newly checked place shows, never an old page")
      }
    }
    // A pass is the showing's that drew it: closed and opened again, an old answer counts for nothing.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(10), at: last + ms(12))
      rig.pipeline.close(keepLast: true)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 2)
      rig.pipeline.settle()
      expect(rig.recorder.follows.last == "held", "the page left the screen, and its Fish with it: \(rig.recorder.follows)")
      rig.screen.show(at: last + ms(12) + rig.refresh)
      rig.probe.wait(.followTimed, "the old showing's answer")
      expect(rig.pipeline.followJudge()?.lastShown == last && rig.recorder.follows.last == "held", "the old showing's pass counts for nothing in the new one")
    }
    // Only a page the screen really showed is kept: a newer pass it never showed is never drawn again.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(seen(base: sheet, slide: CGPoint(x: 1, y: 0)), captured: last + ms(10), at: last + ms(12), tone: 0.6)
      expect(rig.tone > 0.5, "the newer pass was drawn")
      rig.screen.show(at: nil)
      rig.probe.wait(.followTimed, "never shown")
      rig.tick(at: last + ms(50), "the miss")
      rig.drain("the Fish taken away")
      expect(readBack(rig.target.texture).fish == 0 && rig.tone < 0.5, "the page drawn again is the one the screen showed: \(rig.tone)")
    }
    // A loss draws the page again without the Fish at once, even with a pair on its way: that pair shows first, and the
    // hide drawn after it covers it, so its answer neither counts nor replaces the page kept for drawing again.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(seen(base: sheet, slide: CGPoint(x: 1, y: 0)), captured: last + ms(10), at: last + ms(12), tone: 0.6)
      rig.tracker.next = nil
      rig.clock.set(last + ms(40))
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: last + ms(38))
      rig.probe.wait(.followed, "the loss")
      rig.drain("the hide at the loss")
      expect(rig.recorder.follows.last == "lost(loss)" && rig.screen.plainCount == 1, "lost, the page drawn again at once: \(rig.recorder.follows)")
      rig.screen.show(at: last + ms(12) + rig.refresh)
      rig.probe.wait(.followTimed, "the pair sent before the hide, shown")
      rig.pipeline.redraw()
      rig.drain("drawn again")
      expect(rig.tone < 0.5 && readBack(rig.target.texture).fish == 0, "drawn again: the page the hide showed, never the pair it covered: \(rig.tone)")
    }
    // Drawing again (a new size) is never a new pair: the Fish goes, and the words say so.
    do {
      let rig = Rig(device: device)
      rig.following()
      rig.pipeline.redraw()
      rig.drain("drawn again")
      expect(rig.recorder.follows.last == "held", "held: \(rig.recorder.follows)")
      expect(rig.screen.plainCount == 1 && readBack(rig.target.texture).fish == 0, "drawn again without the Fish")
    }
    // Pause (or Unlock, or a loss) ends the run while its Fish is on the screen: the page, standing still from here, is
    // drawn again without it at once.
    do {
      let rig = Rig(device: device)
      rig.following()
      rig.pipeline.follow(nil)
      rig.drain("the run ended")
      expect(rig.screen.plainCount == 1 && readBack(rig.target.texture).fish == 0, "the page drawn again without the Fish")
      expect(rig.visibleFish, "the Fish is on the screen until that shows")
      rig.screen.show(at: rig.lastShown + rig.refresh, fish: false)
      rig.probe.wait(.screened, "shown")
      expect(!rig.visibleFish && rig.recorder.veils.isEmpty, "then it is gone, with no cover needed")
    }
    // An untimed frame: never shown with a Fish.
    do {
      let rig = Rig(device: device)
      rig.following()
      rig.offer(captured: nil, at: rig.lastShown + ms(12))
      expect(rig.pipeline.followJudge()?.counts.untimed == 1 && rig.screen.count == 0, "an untimed frame is never drawn")
    }
    // No camera buffer outlives its pass while following, even with the camera stopped and the page kept for Pause: not
    // the fixed page's kept frame once following starts, and not a followed frame.
    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      var fixed: IOSurfaceRef?
      autoreleasepool {
        let buffer = frame(sheet)
        fixed = CVPixelBufferGetIOSurface(buffer)?.takeUnretainedValue()
        rig.pipeline.feed.offer(buffer, turn: rig.turn, captured: t0)
      }
      rig.probe.wait(.finished, "a fixed frame")
      rig.drain("a fixed frame")
      expect(IOSurfaceIsInUse(fixed!), "the fixed page keeps its last camera frame, for Pause (#182)")
      rig.start()
      expect(!held(fixed!, by: rig.pipeline), "that frame is let go as following starts, before any pair shows")
      rig.following()
      rig.pair(tone: 0.6)
      let followed = rig.surface!
      rig.pipeline.close(keepLast: true)
      rig.drain("paused")
      expect(!held(followed, by: rig.pipeline), "a followed frame is let go once its pass has run, with the page kept for Pause")
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 2)
      rig.pipeline.redraw()
      rig.drain("back from Pause")
      expect(rig.tone > 0.5 && readBack(rig.target.texture).fish == 0, "the kept page, without the camera's frame or the Fish")
    }
    print("Follow faults passed: a stalled drawable covered with the kept page, a late screen, a pair on its way at the miss, an old showing's answer, a pair covered by a loss, a redraw, Pause, an untimed frame, and no camera buffer kept")
  }

  /// A switch the checks arm once, from any thread.
  final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var armed = false
    func arm() { lock.withLock { armed = true } }
    func take() -> Bool {
      lock.withLock {
        defer { armed = false }
        return armed
      }
    }
  }

  /// The cover and the pages kept for it (#218 review), beyond Codex's reproductions.
  static func coverChecks(device: MTLDevice) {
    // The view's layers: the kept page over the Metal layer while a cover is asked for and there is one; black before
    // the showing's first frame, and for a cover with no page to show.
    let table: [(uncovered: Bool, veiled: Bool, picture: Bool, page: Bool, black: Bool)] = [
      (false, false, false, false, true), (false, true, true, false, true), (true, false, true, false, false),
      (true, false, false, false, false), (true, true, true, true, false), (true, true, false, false, true),
    ]
    for row in table {
      let layers = traceBuddyCoverLayers(uncovered: row.uncovered, veiled: row.veiled, picture: row.picture)
      expect(layers.page == row.page && layers.black == row.black, "the view's cover layers for \(row): \(layers)")
    }
    // The view's cover update (#218 re-check 4): what it holds after reading the pipeline's state.
    do {
      let portrait = TraceBuddyDisplayOwner(ticket: 1, closes: 0, turn: .portrait, turns: 0)
      let landscape = TraceBuddyDisplayOwner(ticket: 1, closes: 0, turn: .landscapeRight, turns: 1)
      let back = TraceBuddyDisplayOwner(ticket: 1, closes: 0, turn: .portrait, turns: 2)
      let reopened = TraceBuddyDisplayOwner(ticket: 2, closes: 1, turn: .portrait, turns: 2)
      typealias Row = (name: String, held: (TraceBuddyDisplayOwner?, String?), now: (Bool, String?, TraceBuddyDisplayOwner?),
                       veiled: Bool, picture: String?)
      let table: [Row] = [
        ("a page becomes available under the cover", (portrait, nil), (true, "page", portrait), true, "page"),
        ("a newer page replaces the one held", (portrait, "old"), (true, "new", portrait), true, "new"),
        ("the same owner, nothing new: the page held stays", (portrait, "page"), (true, nil, portrait), true, "page"),
        ("after a turn, nothing new: black, never the old turn's page", (portrait, "page"), (true, nil, landscape), true, nil),
        ("turned away and back: black, never the page from before", (portrait, "page"), (true, nil, back), true, nil),
        ("a new showing: black, never the last showing's page", (portrait, "page"), (true, nil, reopened), true, nil),
        ("closed: black, nothing held", (portrait, "page"), (true, nil, nil), true, nil),
        ("the cover lifts: nothing held", (portrait, "page"), (false, "page", portrait), false, nil),
      ]
      for row in table {
        let next = traceBuddyCoverUpdate(held: (owner: row.held.0, picture: row.held.1),
                                         now: (covered: row.now.0, picture: row.now.1, owner: row.now.2))
        expect(next.veiled == row.veiled && next.picture == row.picture && next.owner == row.now.2,
               "the view's cover update, \(row.name): \(next)")
      }
    }
    // A fresh pair lifts the cover where it is counted: here, the cover raised at the miss with that pair on its way.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(30), at: last + ms(55) - rig.refresh)
      rig.tick(at: last + ms(50), "the miss with a pair on its way")
      expect(rig.recorder.veils == [true], "covered at the miss: \(rig.recorder.veils)")
      rig.clock.set(last + ms(55))
      rig.screen.show(at: last + ms(55))
      rig.probe.wait(.followTimed, "the pair shown on time")
      expect(rig.recorder.veils == [true, false] && rig.recorder.follows.last == "following", "the fresh pair lifts the cover: \(rig.recorder.veils)")
      // The page leaving the screen takes any cover with it.
      rig.offer(captured: last + ms(60), at: last + ms(85) - rig.refresh)
      rig.tick(at: last + ms(55) + ms(50), "a second miss with a pair on its way")
      expect(rig.recorder.veils == [true, false, true], "covered again: \(rig.recorder.veils)")
      rig.pipeline.close(keepLast: true)
      expect(rig.recorder.veils.last == false, "closing takes the cover down: \(rig.recorder.veils)")
    }
    // A guide-free pass the screen dropped is drawn again while the Fish it was to take away still shows: after Pause
    // no camera frame will replace it.
    do {
      let rig = Rig(device: device)
      rig.following()
      rig.pipeline.feed.close()
      rig.pipeline.follow(nil)
      rig.drain("paused")
      expect(rig.screen.plainCount == 1, "the page drawn again without the Fish")
      rig.screen.show(at: nil, fish: false)
      rig.probe.wait(.screened, "that pass dropped")
      rig.drain("drawn again")
      expect(rig.screen.plainCount == 1, "a dropped guide-free pass is drawn again")
      rig.showPlainIfQueued(at: rig.lastShown + 2 * rig.refresh)
      expect(!rig.visibleFish && rig.recorder.veils.isEmpty, "then the Fish is gone, with no cover")
    }
    // Judged again at commit: a pair that by then could reach the screen only at or past 75 ms is never drawn.
    do {
      let late = Once()
      let rig = Rig(device: device, beforeFollowCommit: { clock in if late.take() { clock.set(clock.now + ms(3)) } })
      rig.following()
      let last = rig.lastShown
      rig.tick(at: last + ms(50), "the miss")
      rig.drain("the hide")
      late.arm()
      rig.offer(captured: last + ms(52), at: last + ms(57))
      expect(rig.screen.count == 0 && rig.pipeline.followJudge()?.counts.tooLate == 1,
             "expected at 73.7 ms when judged and 76.7 ms at commit: not drawn with the Fish")
    }
    // Only a fixed page the screen confirmed covers once following starts. With no run and no cover, nothing readable
    // is kept; a new run makes the kept page readable again for its own cover.
    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "a fixed page")
      rig.drain("the fixed page")
      rig.screen.show(at: nil, fish: false)
      rig.probe.wait(.screened, "the fixed page dropped")
      rig.start()
      rig.pipeline.settle()
      expect(rig.pipeline.coverPicture() == nil, "a fixed page the screen never showed doesn't cover")
      rig.following(pairs: 1)
      rig.pipeline.follow(nil)
      rig.drain("paused")
      rig.showPlainIfQueued(at: rig.lastShown + rig.refresh)
      rig.pipeline.settle()
      expect(rig.pipeline.coverPicture() == nil, "paused, with no cover: nothing readable")
      rig.pipeline.follow(rig.request(2))
      rig.pipeline.settle()
      if let picture = rig.pipeline.coverPicture() {
        let seen = coverPixels(picture)
        expect(seen.fish == 0 && seen.white > 50, "a new run covers with the page kept from the last: \(seen)")
      } else {
        expect(false, "a new run makes the kept page readable again for its cover")
      }
    }
    // A page handed out before the pool is purged never comes back to it, even when let go afterwards.
    do {
      let pages = TraceBuddyPlainPages()
      var held = pages.take(width: 8, height: 8, device: device)
      let kept = pages.take(width: 8, height: 8, device: device)
      expect(held != nil && kept != nil, "two pages from the pool")
      pages.purge()
      held = nil
      expect(pages.returnedTexturesForPageFollowCheck().isEmpty, "a page let go after a purge isn't pooled again")
      withExtendedLifetime((held, kept)) {}
    }
    // The page leaving the screen takes its Fish with it: nothing covers the next showing for it.
    do {
      let rig = Rig(device: device)
      rig.following()
      rig.pipeline.close(keepLast: true)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 2)
      rig.pipeline.settle()
      rig.tick(at: rig.lastShown + 3 * rig.refresh, "well past the backstop, in the new showing")
      expect(rig.recorder.veils.isEmpty, "no cover in the new showing for the old one's Fish: \(rig.recorder.veils)")
    }
    // Pause with the first Fish on its way: the page it showed is readable only while a cover needs it.
    for overAge in [true, false] {
      let rig = Rig(device: device)
      rig.start()
      let capture = t0 + ms(10)
      rig.offer(captured: capture, at: capture + ms(overAge ? 99 : 20) - rig.refresh)
      rig.pipeline.feed.close()
      rig.pipeline.follow(nil)
      rig.pipeline.settle()
      let shown = capture + ms(overAge ? 101 : 20)
      rig.clock.set(shown)
      rig.screen.show(at: shown)
      rig.probe.wait(.followTimed, "the first Fish answered for after Pause")
      rig.drain("its page kept and drawn again without the Fish")
      if overAge {
        expect(rig.recorder.veils.last == true && rig.pipeline.coverPicture() != nil, "over age: covered with its page, readable while covered")
        rig.showPlainIfQueued(at: shown + rig.refresh)
        rig.pipeline.settle()
        expect(rig.recorder.veils.last == false && rig.pipeline.coverPicture() == nil, "the cover lifts, and nothing readable stays")
      } else {
        expect(rig.recorder.veils.isEmpty && rig.pipeline.coverPicture() == nil, "on time, no cover: its page is kept, but not readable")
      }
    }
    print("Cover checks passed: the view's layers and its cover update, a fresh pair lifting it, close, a dropped redraw drawn again, the age judged at commit, and readable pages only while a run or a cover needs them")
  }

  /// The cover's owner (#218, fix round 4): every step that can change the cover is for the showing and turn on screen,
  /// and nothing the processor can read outlives its need however late the render queue runs.
  static func ownershipChecks(device: MTLDevice) {
    func holdQueue(_ rig: Rig) -> DispatchSemaphore {
      let parked = DispatchSemaphore(value: 0), resume = DispatchSemaphore(value: 0)
      rig.queue.async {
        parked.signal()
        expect(resume.wait(timeout: .now() + 5) == .success, "the check releases the render queue")
      }
      expect(parked.wait(timeout: .now() + 5) == .success, "the render queue is held")
      return resume
    }
    func readableKept(_ rig: Rig) -> Bool {
      let textures = rig.pipeline.pageTexturesForPageFollowCheck()
      return rig.pipeline.coverPicture() != nil || !textures.pooled.isEmpty || textures.retained.contains { $0.storageMode != .private }
    }
    // A showing opened while the last one's Fish is on its way starts covered, and the old showing's page without the
    // Fish, shown after it, lifts nothing in the new one.
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(10), at: last + ms(12))
      rig.pipeline.follow(nil)
      rig.drain("the hide at Pause")
      expect(rig.screen.count == 1 && rig.screen.plainCount == 1, "a Fish and the hide behind it are on their way")
      rig.pipeline.close(keepLast: true)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 2)
      expect(rig.recorder.veils == [true], "the new showing starts covered: \(rig.recorder.veils)")
      rig.showPlainIfQueued(at: last + ms(12) + rig.refresh)
      expect(rig.recorder.veils == [true], "the old showing's page without the Fish lifts nothing: \(rig.recorder.veils)")
      rig.clock.set(last + ms(120))
      rig.screen.show(at: last + ms(120))
      rig.probe.wait(.followTimed, "the old showing's Fish, over age")
      expect(rig.recorder.veils == [true], "and its Fish shows under the cover: \(rig.recorder.veils)")
    }
    // A fixed page the screen confirms after a newer one was drawn is still the cover's page: the newer one was dropped.
    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "fixed page A")
      rig.drain("fixed page A")
      rig.pipeline.feed.offer(frame(sheet, spots: false, tone: 0.7), turn: rig.turn, captured: t0 + ms(2))
      rig.probe.wait(.committed, "fixed page B")
      rig.drain("fixed page B")
      rig.showPlainIfQueued(at: t0 + ms(17))
      rig.screen.show(at: nil, fish: false)
      rig.probe.wait(.screened, "B dropped")
      rig.start()
      let kept = rig.pipeline.coverPicture().map(coverPixels)
      expect(kept.map { $0.fish == 0 && $0.white > 50 } == true, "A, confirmed after B was drawn, covers: \(String(describing: kept))")
      rig.pipeline.close(keepLast: false)
    }
    // A fixed page drawn before following starts and confirmed after it: its camera frame is let go at the start, and
    // the page it showed still covers.
    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "a fixed page")
      rig.drain("a fixed page")
      rig.start()
      expect(rig.pipeline.coverPicture() == nil, "nothing confirmed yet: a cover would be black")
      rig.showPlainIfQueued(at: t0 + ms(17))
      rig.pipeline.settle()
      let kept = rig.pipeline.coverPicture().map(coverPixels)
      expect(kept.map { $0.fish == 0 && $0.white > 50 } == true, "confirmed once following started, it covers: \(String(describing: kept))")
      rig.pipeline.close(keepLast: false)
    }
    // A hide that finds nothing to draw (the page turned meanwhile) is the last thing that needed a readable page.
    do {
      let rig = Rig(device: device)
      rig.following(pairs: 1)
      let resume = holdQueue(rig)
      rig.pipeline.show(rig.page, turn: .landscapeRight, ticket: 1)
      rig.tick(at: rig.lastShown + ms(50), "the miss after the turn")
      rig.pipeline.follow(nil)
      rig.pipeline.settleFollowForSequenceCheck()
      resume.signal()
      rig.drain("the late hide")
      rig.pipeline.settle()
      expect(!readableKept(rig), "Pause settled with nothing readable after a hide with nothing to draw")
    }
    // A run that starts and is paused before the render queue gets to it: what its start made readable is let go.
    do {
      let rig = Rig(device: device)
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "a fixed page")
      rig.drain("a fixed page")
      rig.showPlainIfQueued(at: t0 + ms(17))
      let resume = holdQueue(rig)
      rig.pipeline.follow(rig.request(1))
      rig.pipeline.settleFollowForSequenceCheck()
      rig.pipeline.follow(nil)
      rig.pipeline.settleFollowForSequenceCheck()
      resume.signal()
      rig.pipeline.settle()
      expect(!readableKept(rig), "Pause settled with nothing readable after a late start")
    }
    // A pair encoded before the page turns away and back is never committed: the page is a new turn's.
    do {
      final class Turner: @unchecked Sendable {
        var pipeline: TraceBuddyUprightPipeline?
        var page: TraceBuddyUprightPage?
      }
      let turner = Turner()
      let rig = Rig(device: device, beforeFollowCommit: { _ in
        guard let pipeline = turner.pipeline, let page = turner.page else { return }
        pipeline.show(page, turn: .landscapeRight, ticket: 1)
        pipeline.show(page, turn: .portrait, ticket: 1)
      })
      turner.pipeline = rig.pipeline
      turner.page = rig.page
      rig.start()
      rig.offer(captured: t0 + ms(10), at: t0 + ms(12))
      expect(rig.screen.count == 0, "a pair drawn before the turn away and back isn't committed")
    }
    print("Cover owner checks passed: a new showing covered for the old one's Fish, old answers lifting nothing, pages confirmed after newer ones and after following starts, nothing readable after a late hide or start, and a pair from before a turn away and back")
  }

  /// Holds the next pass with the Fish just before its commit decision, until the check lets it go.
  final class CommitPark: @unchecked Sendable {
    private let lock = NSLock()
    private var armed = false
    let parked = DispatchSemaphore(value: 0), resume = DispatchSemaphore(value: 0)
    func arm() { lock.withLock { armed = true } }
    func holdIfArmed() {
      let hold = lock.withLock {
        defer { armed = false }
        return armed
      }
      guard hold else { return }
      parked.signal()
      expect(resume.wait(timeout: .now() + 5) == .success, "the check releases the parked commit")
    }
  }

  /// A Fish encoded before Pause, Unlock, a new run or going to the background, and committed after it, while the
  /// follow queue is still busy with an earlier report: the run it was drawn for is no longer the one asked for, so it
  /// never reaches the screen (Codex's re-check 4 on #218).
  static func stopRaces(device: MTLDevice) {
    for action in ["Pause", "Unlock", "a new run", "background"] {
      let park = CommitPark(), barrier = ShowingReadBarrier()
      let rig = Rig(device: device, showingRead: barrier, beforeFollowCommit: { _ in park.holdIfArmed() })
      rig.following()
      let last = rig.lastShown
      // The first Fish waits for the screen.
      rig.offer(captured: last + ms(10), at: last + ms(12))
      expect(rig.screen.count == 1, "\(action): the first Fish waits for the screen")
      // The second is encoded and parked just before its commit.
      park.arm()
      let followed = rig.probe.count(.followed)
      rig.clock.set(last + ms(14))
      rig.tracker.next = sheet
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: last + ms(13))
      expect(park.parked.wait(timeout: .now() + 5) == .success, "\(action): the second Fish is parked before its commit")
      // The screen drops the first; the follow queue is held on that report while the page stops.
      barrier.arm()
      rig.screen.show(at: nil)
      barrier.whileHeld {
        switch action {
        case "Pause":
          rig.pipeline.feed.close()
          rig.pipeline.follow(nil)
        case "Unlock":
          rig.pipeline.follow(nil)
        case "a new run":
          rig.pipeline.follow(rig.request(2))
        default:
          rig.pipeline.close(keepLast: traceBuddyUprightKeepsLast(frozen: true, visible: false, page: true, failed: false))
          rig.pipeline.follow(nil)
        }
        park.resume.signal()
        let deadline = Date().addingTimeInterval(5)
        while rig.probe.count(.followed) == followed, Date() < deadline { Thread.sleep(forTimeInterval: 0.002) }
        expect(rig.probe.count(.followed) > followed, "\(action): the parked pass reached its commit decision")
      }
      rig.probe.wait(.followTimed, "\(action): the dropped report completed")
      rig.drain("\(action): every committed pass")
      rig.pipeline.settle()
      expect(rig.screen.count == 0, "\(action): no Fish is committed after the page stopped following")
      // A page that stays open takes its Fish away with a page drawn without it. A closed one draws nothing more: the
      // view is gone with it.
      guard action != "background" else { continue }
      rig.showPlainIfQueued(at: last + ms(14) + rig.refresh)
      rig.pipeline.settle()
      expect(!rig.displayedFish, "\(action): no Fish shows once it settles")
    }
    print("Stop races passed: a Fish parked before its commit is never committed after Pause, Unlock, a new run or the background")
  }

  // MARK: PR #218 presentation regressions

  /// Assertion failures are collected so a single run reports every independent regression.
  struct RegressionResults {
    private(set) var count = 0
    private(set) var failures = 0

    mutating func check(_ name: String, _ condition: Bool, _ detail: String) {
      count += 1
      guard !condition else { return }
      failures += 1
      FileHandle.standardError.write(Data("FAILED [\(name)]: \(detail)\n".utf8))
    }
  }

  static func latePresentations(device: MTLDevice, results: inout RegressionResults) {
    for alreadyFollowing in [false, true] {
      let rig = Rig(device: device)
      rig.start()
      if alreadyFollowing {
        // A valid preceding pair with a long capture-to-screen delay lets the candidate be 99 ms old and still
        // inside the 75 ms recovery window. Its capture must be newer than that of the preceding pair.
        let capture = t0 + ms(1), onScreen = t0 + ms(91)
        rig.offer(captured: capture, at: onScreen - rig.refresh)
        rig.screen.show(at: onScreen)
        rig.probe.wait(.followTimed, "the on-time seed pair")
        expect(rig.pipeline.followJudge()?.lastShown == onScreen, "the seed pair started following")
      }
      let phase = alreadyFollowing ? "following" : "starting"
      let lastShown = rig.pipeline.followJudge()?.lastShown
      let capture = t0 + ms(10)
      rig.offer(captured: capture, at: capture + ms(99) - rig.refresh)

      // A renderer can reject a borderline pair before committing the Fish. If it commits it, the screen slips
      // until the capture is 101 ms old. Withhold any guide-free redraw past the next refresh to exercise suppression.
      let committedFish = rig.screen.count > 0
      let fishPixels = committedFish ? readBack(rig.target.texture).fish : 0
      let shown = capture + ms(101)
      if committedFish {
        rig.clock.set(shown)
        rig.screen.show(at: shown)
        rig.probe.wait(.followTimed, "the 101 ms presentation report")
        rig.drain("after the late report")
        rig.tick(at: shown + rig.refresh, "the first refresh after the late report")
      }
      let unchangedClock = rig.pipeline.followJudge()?.lastShown == lastShown
      let lateFishVisible = fishPixels > 0 && rig.displayedFish
      results.check("post-commit slippage while \(phase)", unchangedClock && !lateFishVisible,
        "a pair estimated at 99 ms and presented at 101 ms must earn no clock credit and be guide-free by the next refresh after its report. Fish pixels in the late drawable: \(fishPixels), late Fish still visible: \(lateFishVisible), guide-free passes queued: \(rig.screen.plainCount), clock unchanged: \(unchangedClock)")
    }
  }

  static func missDeadlines(device: MTLDevice, results: inout RegressionResults) {
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(30), at: last + ms(55) - rig.refresh)
      expect(rig.screen.count == 1, "a candidate expected at +55 ms is in flight at the miss")
      rig.tick(at: last + ms(50), "the miss with that candidate pending")
      rig.drain("the +50 ms redraw")
      rig.showPlainIfQueued(at: last + ms(50))
      let hiddenAtMiss = !rig.displayedFish
      let heldAtMiss = rig.pipeline.followJudge()?.phase == .held
      rig.clock.set(last + ms(55))
      rig.screen.show(at: nil)
      rig.probe.wait(.followTimed, "the pending candidate was dropped")
      results.check("50 ms hide with a pending candidate", heldAtMiss && hiddenAtMiss && rig.pipeline.followJudge()?.lastShown == last,
        "at +50 ms the Fish must be hidden while the +55 ms candidate is pending. The later nil report must give no credit. Held at +50 ms: \(heldAtMiss), hidden at +50 ms: \(hiddenAtMiss)")
    }
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.tick(at: last + ms(50), "the miss before the recovery boundary")
      rig.drain("the hide before the recovery boundary")
      rig.offer(captured: last + ms(51), at: last + ms(60))
      let phaseAt60 = rig.pipeline.followJudge()?.phase
      let stateAt60 = rig.recorder.follows.last ?? "none"
      rig.tick(at: last + ms(75), "the actual pause deadline without a presentation")
      let phaseAt75 = rig.pipeline.followJudge()?.phase
      let stateAt75 = rig.recorder.follows.last ?? "none"
      results.check("75 ms pause uses the actual clock", phaseAt60 == .held && phaseAt75 == .lost(.gap),
        "a candidate judged at +60 ms and estimated to show after +75 ms may be skipped, but the run must stay Held until the actual +75 ms deadline. Observed +60 ms: \(stateAt60), +75 ms: \(stateAt75)")
    }
  }

  static func presentationOwnership(device: MTLDevice, results: inout RegressionResults) {
    for changeShowing in [true, false] {
      let barrier = ShowingReadBarrier()
      let rig = Rig(device: device, showingRead: barrier)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(10), at: last + ms(12))
      let shown = last + ms(12) + rig.refresh
      rig.clock.set(shown)
      barrier.arm()
      rig.screen.show(at: shown)
      barrier.whileHeld {
        if changeShowing {
          rig.pipeline.close(keepLast: true)
          rig.pipeline.show(rig.page, turn: rig.turn, ticket: 2)
        } else {
          rig.pipeline.show(rig.page, turn: .landscapeRight, ticket: 1)
        }
      }
      rig.probe.wait(.followTimed, "the old presentation report completed")
      rig.pipeline.settle()
      let after = rig.pipeline.followJudge()?.lastShown
      let change = changeShowing ? "close and reopen" : "a turn change"
      results.check("stale callback across \(change)", after == last,
        "a callback held after reading the showing must leave lastShown unchanged across \(change). Before: \(last) ns, after: \(after.map(String.init) ?? "nil") ns")
    }
    do {
      let barrier = ShowingReadBarrier()
      let rig = Rig(device: device, showingRead: barrier)
      rig.start()
      rig.offer(captured: t0 + ms(10), at: t0 + ms(12))
      let shown = t0 + ms(12) + rig.refresh
      rig.clock.set(shown)
      barrier.arm()
      rig.screen.show(at: shown)
      // The request changes immediately. Its queue work is behind the held callback.
      barrier.whileHeld { rig.pipeline.follow(rig.request(2)) }
      rig.probe.wait(.followTimed, "the superseded run's report completed")
      rig.pipeline.settle()
      let oldRunFollowed = rig.recorder.events.contains(.follow(session: 1, phase: .following))
      let newRunStarted = rig.recorder.events.last == .follow(session: 2, phase: .starting)
      results.check("stale callback across a run change", !oldRunFollowed && newRunStarted && rig.pipeline.followJudge()?.lastShown == nil,
        "once run 2 is requested, run 1's held callback must not publish Following or advance the replacement run's clock. Follow phases: \(rig.recorder.follows)")
    }
    do {
      let rig = Rig(device: device)
      rig.following()
      let last = rig.lastShown
      rig.offer(captured: last + ms(1), at: last + ms(2))
      rig.offer(captured: last + ms(15), at: last + ms(23))
      let newestShown = last + ms(40)
      rig.clock.set(newestShown)
      rig.screen.show(at: newestShown, newest: true)
      rig.probe.wait(.followTimed, "the newer presentation reported first")
      rig.screen.show(at: last + ms(36))
      rig.probe.wait(.followTimed, "the older presentation reported second")
      rig.drain("after both presentation callbacks")
      results.check("older presentation reported after a newer one",
        rig.pipeline.followJudge()?.lastShown == newestShown && rig.pipeline.followJudge()?.phase == .following && rig.screen.plainCount == 0,
        "a late report about +36 ms must not hide the valid pair already reported at +40 ms. Follow phases: \(rig.recorder.follows), guide-free passes queued: \(rig.screen.plainCount)")
    }
  }

  static func stoppedOrCovered(device: MTLDevice, results: inout RegressionResults) {
    for pause in [true, false] {
      let rig = Rig(device: device)
      let action = pause ? "Pause" : "Unlock"
      // Enter following from an upright page the screen already displayed, as the protected tracing controls do.
      rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
      rig.pipeline.feed.open(for: rig.turn)
      rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
      rig.probe.wait(.committed, "the fixed page committed before tracing")
      rig.drain("the fixed page before tracing")
      rig.screen.show(at: t0 + ms(1), fish: false)
      rig.probe.wait(.screened, "the fixed page presented before tracing")
      rig.start()
      rig.offer(captured: t0 + ms(10), at: t0 + ms(12))
      expect(rig.screen.count == 1 && rig.pipeline.followJudge()?.lastShown == nil, "the first Fish pass is in flight")

      // Pause freezes the camera feed. Unlock can leave it live, but a new camera frame may still be delayed.
      if pause { rig.pipeline.feed.close() }
      rig.pipeline.follow(nil)
      rig.pipeline.settle()
      let shown = t0 + ms(12) + rig.refresh
      rig.clock.set(shown)
      rig.screen.show(at: shown)
      rig.probe.wait(.followTimed, "the first committed pass presented after \(action)")
      rig.drain("redraw after the in-flight report")
      rig.showPlainIfQueued(at: shown + rig.refresh)
      rig.tick(at: shown + 2 * rig.refresh, "the cover deadline after \(action)")
      rig.drain("after the cover deadline")
      rig.showPlainIfQueued(at: shown + 3 * rig.refresh)
      let covered = rig.recorder.veils.last == true
      results.check("\(action) with the first Fish pass in flight", !rig.displayedFish && !covered,
        "\(action) must leave the page guide-free without a stuck black cover when that pass presents after stopping. Fish visible: \(rig.displayedFish), cover events: \(rig.recorder.veils)")
    }
    do {
      let rig = Rig(device: device, refreshRate: 120)
      rig.following()
      let last = rig.lastShown
      rig.tick(at: last + ms(50), "the miss on a 120 Hz screen")
      rig.drain("the guide-free redraw, delayed by the screen")
      // The fake screen withholds the guide-free pass. A new pair is already on its way to show at +70 ms.
      rig.offer(captured: last + ms(48), at: last + ms(60))
      rig.tick(at: last + ms(50) + 2 * rig.refresh, "two 120 Hz refreshes after the miss")
      rig.clock.set(last + ms(70))
      rig.screen.show(at: last + ms(70))
      rig.probe.wait(.followTimed, "a valid recovery before the pause deadline")
      results.check("120 Hz delayed guide-free pass", !rig.recorder.veils.contains(true) && rig.pipeline.followJudge()?.phase == .following,
        "a recoverable miss at +50 ms with a fresh pair at +70 ms must not flash a black cover at +66.7 ms. Cover events: \(rig.recorder.veils), follow phases: \(rig.recorder.follows)")
    }
  }

  /// Delivers cover events as the view does. A readback after the fact doesn't replace the image already on screen.
  struct CoverViewProbe {
    private var received = 0
    private(set) var visible = false
    private var image: CGImage?

    var hasGuideFreePage: Bool {
      guard let image else { return false }
      let pixels = coverPixels(image)
      return pixels.fish == 0 && pixels.white > 50
    }

    func pageIsVisible(in rig: Rig) -> Bool {
      visible ? hasGuideFreePage : !rig.screen.displayedFish
    }

    mutating func receive(from rig: Rig) {
      let events = rig.recorder.veils
      for on in events.dropFirst(received) {
        visible = on
        if on {
          if let picture = rig.pipeline.coverPicture() { image = picture }
        } else {
          image = nil
        }
      }
      received = events.count
    }
  }

  static func pauseCoverRecovery(device: MTLDevice, results: inout RegressionResults) {
    let rig = Rig(device: device)
    rig.start()
    let capture = t0 + ms(10), shown = capture + ms(101)
    rig.offer(captured: capture, at: capture + ms(99) - rig.refresh)
    expect(rig.screen.count == 1, "the first Fish is in flight before Pause")
    rig.pipeline.feed.close()
    rig.pipeline.follow(nil)
    rig.pipeline.settle()

    let parked = DispatchSemaphore(value: 0), resume = DispatchSemaphore(value: 0)
    rig.queue.async {
      parked.signal()
      expect(resume.wait(timeout: .now() + 5) == .success, "the test releases the render queue")
    }
    expect(parked.wait(timeout: .now() + 5) == .success, "the render queue cannot install the plain copy yet")
    rig.clock.set(shown)
    rig.screen.show(at: shown)
    rig.probe.wait(.followTimed, "the first Fish reported late after Pause")
    var cover = CoverViewProbe()
    cover.receive(from: rig)
    resume.signal()
    rig.drain("the paused page is ready without the Fish")
    cover.receive(from: rig)
    results.check("Pause cover picks up a newly available page", cover.pageIsVisible(in: rig),
      "once the plain page is ready, the cover should show it while the Metal redraw is still waiting. Events: \(rig.recorder.veils), image on cover: \(cover.hasGuideFreePage), image available for readback: \(rig.pipeline.coverPicture() != nil)")

    // The GPU finished the redraw, but the screen can still drop its drawable. The frozen feed supplies no next frame.
    if rig.screen.plainCount > 0 {
      rig.screen.show(at: nil, fish: false)
      rig.probe.wait(.screened, "the only guide-free redraw was dropped")
    }
    rig.tick(at: shown + ms(1_000), "allow Pause to recover without a camera frame")
    rig.drain("any replacement after the dropped redraw")
    let retryCount = rig.screen.plainCount
    rig.showPlainIfQueued(at: shown + ms(1_000) + rig.refresh)
    cover.receive(from: rig)
    results.check("Pause recovers when its guide-free redraw is dropped", cover.pageIsVisible(in: rig),
      "retry the dropped redraw or keep the guide-free page visible through the cover without another camera frame. After one second: cover events \(rig.recorder.veils), image on cover: \(cover.hasGuideFreePage), queued retries: \(retryCount)")
  }

  static func coverFromFixedPage(device: MTLDevice, results: inout RegressionResults) {
    let rig = Rig(device: device)
    rig.pipeline.show(rig.page, turn: rig.turn, ticket: 1)
    rig.pipeline.feed.open(for: rig.turn)
    rig.pipeline.feed.offer(frame(sheet), turn: rig.turn, captured: t0)
    rig.probe.wait(.committed, "a fixed guide-free page committed")
    rig.drain("the fixed page before following")
    expect(rig.screen.plainCount == 1, "the fixed page can be confirmed on screen")
    rig.showPlainIfQueued(at: t0 + ms(1))
    rig.start()

    let capture = t0 + ms(10), shown = capture + ms(101)
    rig.offer(captured: capture, at: capture + ms(99) - rig.refresh)
    expect(rig.screen.count == 1, "the first Fish committed after the fixed page")
    // Leave the render queue blocked when the cover is applied. The fixed page is the only earlier confirmed page.
    let parked = DispatchSemaphore(value: 0), resume = DispatchSemaphore(value: 0)
    rig.queue.async {
      parked.signal()
      expect(resume.wait(timeout: .now() + 5) == .success, "the test releases the render queue")
    }
    expect(parked.wait(timeout: .now() + 5) == .success, "the replacement cannot draw yet")
    rig.clock.set(shown)
    rig.screen.show(at: shown)
    rig.probe.wait(.followTimed, "the first Fish reported late")
    var cover = CoverViewProbe()
    cover.receive(from: rig)
    resume.signal()
    rig.drain("the render queue was released after the cover event")
    results.check("first late Fish can cover with the confirmed fixed page", cover.pageIsVisible(in: rig),
      "a confirmed fixed page from the same showing and turn should remain available as a guide-free fallback. Black cover: \(cover.visible && !cover.hasGuideFreePage)")
  }

  static func coverAcrossTurns(device: MTLDevice, results: inout RegressionResults) {
    for turnBack in [false, true] {
      let rig = Rig(device: device)
      rig.start()
      let seed = t0 + ms(91), staleCapture = t0 + ms(10), staleShown = staleCapture + ms(101)
      rig.offer(captured: t0 + ms(1), at: seed - rig.refresh)
      rig.screen.show(at: seed)
      rig.probe.wait(.followTimed, "the original portrait pair was trusted")
      rig.pipeline.settle()
      let landscape = AVCaptureVideoOrientation.landscapeRight
      let staleTurn = turnBack ? landscape : rig.turn
      let currentTurn = turnBack ? rig.turn : landscape
      if turnBack {
        rig.pipeline.show(rig.page, turn: landscape, ticket: 1)
        rig.pipeline.feed.open(for: landscape)
      }
      rig.offer(captured: staleCapture, at: staleCapture + ms(99) - rig.refresh, orientation: staleTurn)
      expect(rig.screen.count == 1, "the Fish is still in flight when the turn changes")
      rig.pipeline.show(rig.page, turn: currentTurn, ticket: 1)
      rig.pipeline.feed.open(for: currentTurn)
      rig.clock.set(staleShown)
      rig.screen.show(at: staleShown)
      rig.probe.wait(.followTimed, "the obsolete turn's drawable reported late")
      var cover = CoverViewProbe()
      cover.receive(from: rig)
      let obscuredByOldReport = cover.visible

      if !turnBack {
        results.check("obsolete portrait report cannot raise a landscape cover",
          !obscuredByOldReport && rig.pipeline.followJudge()?.lastShown == seed,
          "the old turn cannot affect cover or tracking for the current turn. Veil events: \(rig.recorder.veils)")
      }
      rig.drain("any plain replacement committed after the obsolete report")
      if rig.screen.plainCount > 0 {
        rig.screen.show(at: nil, fish: false)
        rig.probe.wait(.screened, "the obsolete report's plain replacement was dropped")
      }
      let fresh = seed + ms(25)
      rig.offer(captured: fresh - ms(20), at: fresh - rig.refresh, tone: 0.7, orientation: currentTurn)
      expect(rig.screen.count == 1, "a fresh current-turn pair reached the screen")
      rig.clock.set(fresh)
      rig.screen.show(at: fresh)
      rig.probe.wait(.followTimed, "the fresh pair was presented in the current turn")
      cover.receive(from: rig)
      let counted = rig.pipeline.followJudge()?.lastShown == fresh
      let scenario = turnBack ? "fresh portrait lifts a stale page after turning back and dropping the plain replacement" :
        "fresh landscape lifts a cover without a phase change"
      results.check(scenario, counted && !cover.visible,
        "a fresh trusted pair must clear any cover even when the judge was already Following. Pair counted: \(counted), old report raised cover: \(obscuredByOldReport), cover still visible: \(cover.visible), phases: \(rig.recorder.follows)")
    }
  }

  static func ageAtCommit(device: MTLDevice, results: inout RegressionResults) {
    let rig = Rig(device: device, beforeFollowCommit: { clock in clock.set(clock.now + ms(2)) })
    rig.start()
    let capture = t0 + ms(10)
    rig.offer(captured: capture, at: capture + ms(99) - rig.refresh)
    expect(rig.probe.count(.beforeFollowCommit) == 1, "clock advanced once after encoding and before the commit decision")
    results.check("Fish cannot commit after its estimate crosses 100 ms during encoding", rig.screen.count == 0,
      "the pair was estimated to reach the screen at 99 ms during judgment and 101 ms just before commit. Fish drawables submitted: \(rig.screen.count)")
  }

  static func releaseReadablePages(device: MTLDevice, results: inout RegressionResults) {
    for action in ["Pause", "Unlock", "background"] {
      let rig = Rig(device: device)
      rig.following(pairs: 1)
      if action == "background" {
        // The same close used when camera visibility goes false on resigning active.
        let keep = traceBuddyUprightKeepsLast(frozen: true, visible: false, page: true, failed: false)
        rig.pipeline.close(keepLast: keep)
      } else {
        if action == "Pause" { rig.pipeline.feed.close() }
        rig.pipeline.follow(nil)
        rig.drain("\(action) with no new camera frame")
        rig.showPlainIfQueued(at: rig.lastShown + rig.refresh)
      }
      rig.pipeline.settle()

      let textures = rig.pipeline.pageTexturesForPageFollowCheck()
      func hasOldMarkers(_ texture: MTLTexture) -> Bool {
        guard texture.storageMode == .shared || texture.storageMode == .managed else { return false }
        guard texture.width == rig.target.texture.width, texture.height == rig.target.texture.height else { return false }
        let markers = readBack(texture)
        return markers.near != nil || markers.far != nil
      }
      let retainedWithMarkers = textures.retained.filter(hasOldMarkers).count
      let pooledWithMarkers = textures.pooled.filter(hasOldMarkers).count
      let coverReadable = rig.pipeline.coverPicture() != nil
      results.check("\(action) releases CPU-readable page pixels", !coverReadable && retainedWithMarkers == 0 && pooledWithMarkers == 0,
        "no readable page may survive once the transition settles. Image available: \(coverReadable), retained textures with old markers: \(retainedWithMarkers), same-size pooled textures with old markers: \(pooledWithMarkers)")
    }
  }

  // MARK: Vision and the per-frame budget

  /// The budget per followed frame on a device: tracking, judging and the pass within one 60 Hz refresh, so a pair
  /// reaches the screen's next refresh and stays well inside the 100 ms age limit, and the queue is free again long
  /// before the next frame at 30 Hz.
  static let deviceBudgetMs = 1000.0 / 60
  /// What this check fails above on a machine known to hold its speed (TRACEBUDDY_FOLLOW_BUDGET=stable): one 30 Hz
  /// period. Slower than that, no rate of 30 matched pairs a second is possible on that machine.
  static let stableLimitMs = 1000 / Limits.targetHz
  /// Anywhere else (a shared CI runner, a Mac busy with other work), the time is measured and reported, and fails only
  /// when the 75th percentile is over the age limit itself: past that, a quarter of the pairs could never be shown, on
  /// any machine. A hard gate on time needs a machine whose speed holds still (#119 review). The p95 is reported but
  /// not gated here: on a shared runner it measures the runner's stalls, not this code (one failed at 131 ms, #253).
  /// The p75 leaves room for ten stalled frames of the 43 measured a round, and fails at eleven or more. A slowdown
  /// that recurs, such as 110 ms more every fourth frame, fails in the phases that stall eleven frames; the median
  /// let it through (#260 review).
  static let sharedLimitMs = Limits.maxAgeMs

  /// A busy machine can stall any one round, so the budget is measured up to three times and the best round's gated
  /// figure (the p75 when shared, the p95 when stable) is the one gated. Every round must still follow the sheet
  /// within 2 mm.
  static let budgetRounds = 3

  static var shared: Bool { ProcessInfo.processInfo.environment["TRACEBUDDY_FOLLOW_BUDGET"] != "stable" }

  static func vision(device: MTLDevice?) {
    let rank = { (values: [Double], share: Double) in values.sorted()[max(0, Int((share * Double(values.count)).rounded(.up)) - 1)] }
    let limit = shared ? sharedLimitMs : stableLimitMs
    let share = shared ? 0.75 : 0.95, gated = shared ? "p75" : "p95"
    var best: (total: [Double], tracking: [Double], worst: Double)?
    for round in 1...budgetRounds {
      guard let measured = visionRound(device: device) else { return }
      if best == nil || rank(measured.total, share) < rank(best!.total, share) { best = measured }
      if rank(best!.total, share) <= limit || round == budgetRounds {
        let (total, tracking, worst) = best!
        let figure = rank(total, share)
        print(String(format: "Per-frame budget: target %.1f ms on a device (tracking, judging and the two-target pass); measured here %.2f ms median, %.2f ms p75, %.2f ms p95, %.2f ms worst (best of %d round%@); tracking alone %.2f ms p95; near and far within %.2f mm%@; gate %.1f ms %@ (%@)",
                     deviceBudgetMs, rank(total, 0.5), rank(total, 0.75), rank(total, 0.95), total.max() ?? 0, round, round == 1 ? "" : "s", rank(tracking, 0.95), worst,
                     device == nil ? " (no Metal device: tracking only)" : "", limit, gated, shared ? "the age limit; TRACEBUDDY_FOLLOW_BUDGET=stable for p95 within one 30 Hz period" : "a stable machine: one 30 Hz period"))
        expect(figure <= limit, "\(gated) \(figure) ms is over \(limit) ms")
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
    // Under TRACEBUDDY_NATIVE_STRICT=1 the whole path is timed or the check fails: never tracking alone (#119 review).
    if device != nil || ProcessInfo.processInfo.environment["TRACEBUDDY_NATIVE_STRICT"] == "1" {
      guard renderer != nil, target != nil, fish != nil else {
        expect(false, "the timed path draws every pass: a renderer, a target and the Fish")
        return nil
      }
    }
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
        // The app's own pass: the page with its Fish, and the page kept without it.
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = target
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].storeAction = .store
        let done = DispatchSemaphore(value: 0)
        guard let wrapped = renderer.picture(of: picture), let plain = renderer.plainPages.take(width: 648, height: 838, device: renderer.device),
              let commands = renderer.encode(wrapped, page: TraceBuddyUprightPage(rect: rect, rowMajor: Judge.unitToPicture(fitted)!)!, pass: pass, drawable: nil,
                                             guide: TraceBuddyGuidePass(layer: fish, ink: SIMD3(1, 0, 0), fade: 1), plain: plain, finished: { drew in
                expect(drew, "the GPU drew the followed pass")
                done.signal()
              }) else {
          expect(false, "the followed pass was encoded")
          return nil
        }
        commands.commit()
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

  // MARK: Clocks

  /// How far a converted time may sit outside the host times read just before and just after its stamp: rounding
  /// between clock units, never scheduling. A stamp 1000 s off misses by a million times as much.
  static let clockSlack = ms(1)
  /// How far a stamp on the anchored session clock may convert from its known host time: rounding through the host's
  /// ticks (about 42 ns each on Apple silicon), so a dropped offset of a millisecond or more always shows.
  static let exactSlack: UInt64 = 1_000

  static func exact(_ time: UInt64?, _ expected: UInt64) -> Bool {
    guard let time else { return false }
    return max(time, expected) - min(time, expected) <= exactSlack
  }

  /// Whether `time` is host time between `before` (read just before its stamp) and `after` (read once it is converted
  /// or delivered), within `clockSlack`. A busy machine can stall anywhere between the two and it still holds (#253).
  static func between(_ time: UInt64?, _ before: UInt64, _ after: UInt64) -> Bool {
    guard let time else { return false }
    return time + clockSlack >= before && time <= after + clockSlack
  }

  /// The capture session stamps frames on its own synchronization clock; following compares them with the screen's
  /// presentation times, on the host clock. A stamp is converted between the two, never read as host time (#119 review).
  static func clocks() {
    let host = CMClockGetHostTimeClock()
    let now = TraceBuddyUprightPipeline.hostNanos()
    let onHost = TraceBuddyUprightPipeline.hostNanos(of: CMClockGetTime(host), on: host)
    let then = TraceBuddyUprightPipeline.hostNanos()
    guard let onHost else { return expect(false, "the host clock's own time") }
    expect(between(onHost, now, then), "the host clock's own time is host time: \(Double(onHost) - Double(now)) ns after the read before it, \(Double(then - now) / 1e6) ms between the reads")
    // A session clock exactly 1000 seconds ahead of the host clock, as any other clock may be. It is anchored to a known
    // host time, so every stamp on it has one exact host time, however late the stamp is converted: the brackets below
    // are only a sanity bound, and a busy machine that widens them can't hide a few dropped milliseconds (#260 review).
    var made: CMTimebase?
    expect(CMTimebaseCreateWithSourceClock(allocator: nil, sourceClock: host, timebaseOut: &made) == noErr, "a timebase")
    let session = made!
    let anchor = TraceBuddyUprightPipeline.hostNanos()
    let hostAnchor = CMTime(value: CMTimeValue(anchor), timescale: 1_000_000_000)
    let sessionAnchor = CMTimeAdd(hostAnchor, CMTime(seconds: 1000, preferredTimescale: 1_000_000_000))
    expect(CMTimebaseSetRateAndAnchorTime(session, rate: 1, anchorTime: sessionAnchor, immediateSourceTime: hostAnchor) == noErr,
           "the session clock anchored 1000 s ahead of a known host time")
    /// The session's stamp `offset` ms after the anchor, and the host time it is.
    func stamped(_ offset: Double) -> (stamp: CMTime, host: UInt64) {
      (CMTimeAdd(sessionAnchor, CMTime(value: CMTimeValue(ms(offset)), timescale: 1_000_000_000)), anchor + ms(offset))
    }
    for offset in [0, 6, 37.5] {
      let (stamp, expected) = stamped(offset)
      let converted = TraceBuddyUprightPipeline.hostNanos(of: stamp, on: session)
      let off = converted.map { String((Double($0) - Double(expected)) / 1e6) } ?? "none"
      expect(exact(converted, expected), "a stamp \(offset) ms after the anchor on a clock 1000 s ahead is exactly that host time: off by \(off) ms")
    }
    let before = TraceBuddyUprightPipeline.hostNanos()
    let stamp = CMTimebaseGetTime(session)
    let converted = TraceBuddyUprightPipeline.hostNanos(of: stamp, on: session)
    let after = TraceBuddyUprightPipeline.hostNanos()
    guard let converted else { return expect(false, "a stamp on the session's clock") }
    expect(between(converted, before, after), "a stamp on a clock 1000 s ahead is now on the host clock: \((Double(converted) - Double(before)) / 1e6) ms from the read before it, \(Double(after - before) / 1e6) ms between the reads")
    for (name, bad) in [("invalid", CMTime.invalid), ("indefinite", CMTime.indefinite), ("infinite", CMTime.positiveInfinity)] {
      expect(TraceBuddyUprightPipeline.hostNanos(of: bad, on: session) == nil, "an \(name) stamp has no time")
    }
    expect(TraceBuddyUprightPipeline.hostNanos(of: stamp, on: nil) == nil, "no clock, no time")
    // Through the feed, as the camera delivers it.
    let feed = TraceBuddyUprightFeed {}
    feed.open(for: .portrait)
    let buffer = frame(sheet)
    var format: CMVideoFormatDescription?
    expect(CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: buffer, formatDescriptionOut: &format) == noErr, "a format")
    for (name, timed) in [("stamped", true), ("unstamped", false)] {
      // The stamp is the anchor's own, so its capture time is known exactly. As a sanity bound it must also fall between
      // the anchor and the host time read once the frame is delivered, however long making the sample and offering it
      // takes (#253).
      let (time, expected): (CMTime, UInt64) = timed ? stamped(0) : (CMTime.invalid, 0)
      var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: time, decodeTimeStamp: .invalid)
      var sample: CMSampleBuffer?
      expect(CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: buffer, formatDescription: format!, sampleTiming: &timing, sampleBufferOut: &sample) == noErr,
             "a sample")
      feed.offer(sample!, turn: .portrait, clock: session)
      let captured = feed.nextFrame()?.captured
      let after = TraceBuddyUprightPipeline.hostNanos()
      if timed {
        expect(exact(captured, expected) && between(captured, anchor, after),
               "\(name): captured at the stamp's own host time, not 1000 s ahead: \(captured.map(String.init) ?? "none"), expected \(expected), between \(anchor) and \(after)")
      } else {
        expect(captured == nil, "\(name): no capture time, never one made up from its arrival")
      }
    }
    print("Clocks passed: capture stamps converted from the session's clock to the screen's, and an unreadable one has no time")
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
    clocks()
    motions()
    let device = MTLCreateSystemDefaultDevice()
    if let device {
      print("Metal device: \(device.name)")
      gpu(device: device)
      faults(device: device)
      coverChecks(device: device)
      ownershipChecks(device: device)
      stopRaces(device: device)
    } else {
      expect(ProcessInfo.processInfo.environment["TRACEBUDDY_NATIVE_STRICT"] != "1", "no Metal device: the GPU follow checks can't run (TRACEBUDDY_NATIVE_STRICT=1)")
      print("SKIP: follow checks on the GPU: no Metal device on this machine")
    }
    vision(device: device)
    if let device {
      print("Existing page follow checks passed")
      var results = RegressionResults()
      latePresentations(device: device, results: &results)
      missDeadlines(device: device, results: &results)
      presentationOwnership(device: device, results: &results)
      stoppedOrCovered(device: device, results: &results)
      print("Page follow presentation regressions: \(results.count - results.failures) passed, \(results.failures) failed (\(results.count) total)")
      var coverResults = RegressionResults()
      pauseCoverRecovery(device: device, results: &coverResults)
      coverFromFixedPage(device: device, results: &coverResults)
      coverAcrossTurns(device: device, results: &coverResults)
      ageAtCommit(device: device, results: &coverResults)
      releaseReadablePages(device: device, results: &coverResults)
      print("Page follow cover and lifetime regressions: \(coverResults.count - coverResults.failures) passed, \(coverResults.failures) failed (\(coverResults.count) total)")
      let deferred = deferredCoverRegressions(device: device)
      let failingSeeds = followSequences(device: device)
      if results.failures > 0 || coverResults.failures > 0 || deferred.failures > 0 || failingSeeds > 0 { exit(1) }
    }
    print("Page follow checks passed")
  }
}
