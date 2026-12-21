import CoreGraphics
import Foundation
import simd

// Following a moving page (#119), as rules over numbers: no frame, no Metal, no Vision, so tests/PageFollowCheck.swift
// drives every timing case through this exact code on a Mac. The upright pipeline asks it, frame by frame, whether the
// sheet the tracker saw in a frame may be shown with the Fish on it, and tells it when the screen really showed one.
//
// The Fish is drawn in the same GPU pass as the frame it was fit to (TraceBuddyUprightRenderer), so a guide and a
// frame are always the same frame. What these rules decide is whether that pair may be shown at all, and whether the
// tracking is still continuous: spec.md, "During actual tracking" to "A delivery gap with no adverse evidence".

/// The limits, from the spec. Times are on the host clock that stamps camera frames and the screen's presentations.
enum TraceBuddyFollowLimits {
  /// The matched-pair rate declared for every run (the spec asks for at least 30 Hz).
  static let targetHz = 30.0
  /// A pair older than this when the screen shows it is never shown with the Fish. Exactly 100 ms is allowed.
  static let maxAgeMs = 100.0
  /// An update is missed at one and a half target periods since the last trusted presentation: 50 ms at 30 Hz. From
  /// then the Fish is hidden until a fresh pair is shown.
  static let missMs = 1.5 * 1000 / targetHz
  /// The one threshold for recovering without a grown-up. A delivery gap strictly shorter than this, with nothing else
  /// wrong, may show the Fish again on its own; at or past it, even if a pair arrives at the deadline, tracing pauses
  /// for a grown-up. It lets a single missed update at a steady 30 fps (66.7 ms between pairs) recover.
  static let selfRecoveryMs = 75.0
  /// A pose correction beyond this at any of nine points on the page, after the predicted motion, is a jump.
  static let jumpMm = 3.0
  /// Exactly `jumpMm` is not a jump: this much over it is floating-point roundoff in the nine-point measure, a
  /// millionth of a millimetre, never a real correction.
  static let jumpRoundoffMm = 1e-6
  /// A presentation counts only if the screen showed it at most half a target period after it was expected.
  static let lateMs = 0.5 * 1000 / targetHz
  /// The tracker's own confidence below this is a loss.
  static let minConfidence = 0.5
  /// The first pair after following starts must be shown within this, or the start counts as a loss. Not a recovery:
  /// nothing was being followed yet, and no Fish shows meanwhile.
  static let startMs = 1000.0
  /// Each corner must be this far inside the picture: a sheet running off it is cut off, never followed.
  static let edgeMargin = 0.005
  /// The sheet must cover at least this much of the picture.
  static let minArea = 0.02
}

/// Why following ended. Each one needs a grown-up (#215's protected pause).
enum TraceBuddyFollowLoss: String, Sendable {
  /// The tracker lost the sheet, or wasn't sure of it.
  case loss
  /// What the tracker saw can't be this sheet: cut off, folded over, turned inside out or too small.
  case invalid
  /// The sheet moved further than any smooth motion explains.
  case jump
  /// No trusted pair was shown for `selfRecoveryMs`.
  case gap
  /// No pair was shown in the first `startMs`.
  case start
}

enum TraceBuddyFollowPhase: Equatable, Sendable {
  /// Following began, and no pair has been shown yet: no Fish.
  case starting
  /// The last pair was shown on time: tracking is continuous and the Fish shows on the page.
  case following
  /// An update was missed: the Fish is hidden until a fresh pair, which may come only before `selfRecoveryMs`.
  case held
  /// Over until a grown-up checks the page again.
  case lost(TraceBuddyFollowLoss)

  var name: String {
    switch self {
    case .starting: return "starting"
    case .following: return "following"
    case .held: return "held"
    case .lost: return "lost"
    }
  }

  var isLost: Bool {
    if case .lost = self { return true }
    return false
  }
}

/// What the tracker saw in one frame: corners clockwise from the page's top left, 0 to 1 across and down the picture
/// as it is shown, or nil when it lost the sheet.
struct TraceBuddyPageObservation: Sendable {
  let corners: [CGPoint]?
  let confidence: Double
  /// The frame's capture time on the host clock, in nanoseconds, or nil if it couldn't be read on that clock: such a
  /// frame's age is unknown, so it is never shown with the Fish.
  let captured: UInt64?
}

/// What to do with one frame.
enum TraceBuddyFollowVerdict: Equatable, Sendable {
  /// Show the frame with the Fish laid through these corners, which were fit to this same frame.
  case show([CGPoint])
  /// Don't show it. A delivery fault only: the clock keeps running and nothing else changes.
  case skip(TraceBuddyFollowSkip)
  /// Following is over.
  case lose(TraceBuddyFollowLoss)
  /// Following was already over.
  case ignore
}

enum TraceBuddyFollowSkip: String, Sendable {
  /// Captured no later than a pair already taken: replayed or out of order.
  case replayed
  /// It would be over `maxAgeMs` old when shown, or the clock can't be trusted.
  case overAge
  /// Its capture time couldn't be read on the display's clock.
  case untimed
  /// It couldn't reach the screen before the recovery limit (or the start limit). Only an estimate says so: the
  /// deadline itself ends following, on the clock, when it comes (#218 review).
  case tooLate
}

/// For the checks, and the record a device run keeps: never pixels.
struct TraceBuddyFollowCounts: Equatable, Sendable {
  var shown = 0
  var missed = 0
  var replayed = 0
  var overAge = 0
  var untimed = 0
  /// Expected on the screen only at or past the recovery or start limit: never drawn.
  var tooLate = 0
  /// Shown later than expected, or over age when shown: never counted as continuous.
  var late = 0
  /// Never shown by the screen at all.
  var unshown = 0
}

/// One run of following, from the confirmed fit to a loss. Not thread-safe: the pipeline keeps it on its own queue.
struct TraceBuddyFollowJudge {
  typealias Limits = TraceBuddyFollowLimits

  /// The sheet's size in millimetres, for the nine points.
  let page: CGSize
  let started: UInt64
  private(set) var phase = TraceBuddyFollowPhase.starting
  private(set) var counts = TraceBuddyFollowCounts()
  /// The latest pair taken, and the one before it, for the predicted motion. The confirmed fit counts as the first.
  private(set) var trusted: (corners: [CGPoint], captured: UInt64)
  private var previous: (corners: [CGPoint], captured: UInt64)?
  /// When the screen last showed a trusted pair on time: the delivery clock runs from here, never from a capture.
  private(set) var lastShown: UInt64?

  /// `corners`: the fit the grown-up confirmed. If it can't be a sheet, following is over before it starts.
  init(corners: [CGPoint], page: CGSize, started: UInt64) {
    self.page = page
    self.started = started
    trusted = (corners, 0)
    if Self.problem(corners) != nil || !(page.width > 0 && page.height > 0) { phase = .lost(.invalid) }
  }

  var lost: Bool { phase.isLost }

  /// The corners to start the tracker from: the last ones taken.
  var corners: [CGPoint] { trusted.corners }

  /// One frame the tracker has looked at, `expectedAt` the screen's next refresh after it would be drawn: estimated
  /// with the drawable already in hand, so a wait for one counts in the frame's age.
  ///
  /// Judging never changes the phase for a miss: only the deadline itself does (`tick`), so a pair judged past the
  /// miss and then never shown can't swallow the hide.
  mutating func judge(_ seen: TraceBuddyPageObservation, expectedAt: UInt64) -> TraceBuddyFollowVerdict {
    guard !lost else { return .ignore }
    // Late, replayed or out of order: discarded, and the delivery clock isn't reset.
    if let captured = seen.captured, trusted.captured > 0, captured <= trusted.captured {
      counts.replayed += 1
      return .skip(.replayed)
    }
    // An explicit loss comes before any delivery grace, and an observation that can't be this sheet is a loss, never a
    // delivery gap.
    guard let found = seen.corners, seen.confidence >= Limits.minConfidence else { return lose(.loss) }
    guard let corners = Self.inPageOrder(found, like: trusted.corners), Self.problem(corners) == nil else { return lose(.invalid) }
    guard let captured = seen.captured else {
      counts.untimed += 1
      return .skip(.untimed)
    }
    // A clock that says a frame was captured after it would be shown can't be trusted.
    guard expectedAt >= captured, Self.ms(captured, expectedAt) <= Limits.maxAgeMs else {
      counts.overAge += 1
      return .skip(.overAge)
    }
    // Expected at or past the recovery limit: too late to show, even for a good pair. Not a loss yet: that comes on
    // the clock, at the deadline itself, never from an estimate (#218 review).
    if lossDue(at: expectedAt) != nil {
      counts.tooLate += 1
      return .skip(.tooLate)
    }
    if Self.shiftMm(predicted(at: captured), corners, page: page) > Limits.jumpMm + Limits.jumpRoundoffMm { return lose(.jump) }
    previous = trusted
    trusted = (corners, captured)
    return .show(corners)
  }

  /// The screen's answer for a pair that was drawn: when it was shown, or nil if it never was. A pair counts as a
  /// new trusted presentation only if it was shown on time and no older than `maxAgeMs`. Returns the new phase if
  /// it changed.
  ///
  /// A pair shown late, or over age, was on the screen with its Fish all the same: following stops being continuous
  /// at once (`held`), so the pipeline takes the Fish away, and the clock runs on from the last pair counted.
  ///
  /// An answer about a presentation older than one already counted, from a handler that ran out of order, says
  /// nothing: the screen has already moved past it (#218 review).
  mutating func presented(captured: UInt64, expectedAt: UInt64, at shown: UInt64?) -> TraceBuddyFollowPhase? {
    guard !lost else { return nil }
    guard let shown else {
      counts.unshown += 1
      return nil
    }
    if let lastShown, shown <= lastShown { return nil }
    // A delayed screen update, or a pair too old by the time it showed: never continuous tracking.
    if (shown > expectedAt && Self.ms(expectedAt, shown) > Limits.lateMs) || Self.overAge(captured: captured, shown: shown) {
      counts.late += 1
      return hide()
    }
    if let why = lossDue(at: shown) { return lose(why).phase }
    // A pair arriving exactly at the miss boundary still scores the miss, if the deadline hasn't already.
    if phase == .following, let lastShown, Self.ms(lastShown, shown) >= Limits.missMs { counts.missed += 1 }
    lastShown = shown
    counts.shown += 1
    guard phase != .following else { return nil }
    phase = .following
    return phase
  }

  /// A pair already taken, judged again on a newer estimate just before it is committed with the Fish: false, counted,
  /// if by then it would be over age, or reach the screen at or past the recovery or start limit (#218 review).
  mutating func commits(captured: UInt64, expectedAt: UInt64) -> Bool {
    guard !lost else { return false }
    if Self.overAge(captured: captured, shown: expectedAt) {
      counts.overAge += 1
      return false
    }
    if lossDue(at: expectedAt) != nil {
      counts.tooLate += 1
      return false
    }
    return true
  }

  /// The Fish has been taken off the screen for a reason that isn't a deadline (a redraw, the page leaving the screen):
  /// following isn't continuous until a fresh pair is shown. Returns the new phase if it changed.
  mutating func hide() -> TraceBuddyFollowPhase? {
    guard phase == .following else { return nil }
    phase = .held
    return phase
  }

  /// Time passing with nothing shown. Returns the new phase if it changed.
  mutating func tick(now: UInt64) -> TraceBuddyFollowPhase? {
    guard !lost else { return nil }
    return deadline(at: now)
  }

  /// When `tick` must run next, or nil once following is over.
  var nextDeadline: UInt64? {
    switch phase {
    case .lost: return nil
    case .starting: return started &+ Self.nanos(Limits.startMs)
    case .following: return lastShown.map { $0 &+ Self.nanos(Limits.missMs) }
    case .held: return lastShown.map { $0 &+ Self.nanos(Limits.selfRecoveryMs) }
    }
  }

  // MARK: Rules

  /// What ends following at `now`, if anything: the recovery limit, or the start limit before any pair showed.
  /// Changes nothing.
  private func lossDue(at now: UInt64) -> TraceBuddyFollowLoss? {
    guard let lastShown else { return now >= started && Self.ms(started, now) >= Limits.startMs ? .start : nil }
    return now > lastShown && Self.ms(lastShown, now) >= Limits.selfRecoveryMs ? .gap : nil
  }

  /// The deadlines at `now`: a miss hides the Fish, and the recovery limit (or the start limit) ends following.
  private mutating func deadline(at now: UInt64) -> TraceBuddyFollowPhase? {
    if let why = lossDue(at: now) { return lose(why).phase }
    guard let lastShown else { return nil }
    // At exactly the boundary it is a miss.
    if now > lastShown, Self.ms(lastShown, now) >= Limits.missMs, phase == .following {
      phase = .held
      counts.missed += 1
      return phase
    }
    return nil
  }

  private mutating func lose(_ why: TraceBuddyFollowLoss) -> TraceBuddyFollowVerdict {
    phase = .lost(why)
    return .lose(why)
  }

  /// Where the corners would be at `captured` if the sheet kept moving as it did between the last two pairs. The
  /// motion is the whole step from one fit to the next, so a steady slide, turn or tilt is predicted exactly, and a
  /// frame or two left out is that step taken again.
  private func predicted(at captured: UInt64) -> [CGPoint] {
    guard let previous, trusted.captured > previous.captured, captured > trusted.captured,
          let now = Self.unitToPicture(trusted.corners), let before = Self.unitToPicture(previous.corners) else { return trusted.corners }
    let step = Self.matrix(now) * Self.matrix(before).inverse
    let ahead = min(4, Double(captured - trusted.captured) / Double(trusted.captured - previous.captured))
    let whole = floor(ahead), part = ahead - whole
    let moved = { (times: Int) -> [CGPoint] in
      trusted.corners.map { corner in
        var point = SIMD3(Double(corner.x), Double(corner.y), 1)
        for _ in 0..<times { point = step * point }
        return CGPoint(x: point.x / point.z, y: point.y / point.z)
      }
    }
    let low = moved(Int(whole)), high = part > 0 ? moved(Int(whole) + 1) : low
    return zip(low, high).map { CGPoint(x: $0.x + ($1.x - $0.x) * part, y: $0.y + ($1.y - $0.y) * part) }
  }

  // MARK: Geometry

  /// Whether a pair captured at `captured` is too old to carry the Fish when shown at `shown`, or the clock can't be
  /// trusted (shown before it was captured).
  static func overAge(captured: UInt64, shown: UInt64) -> Bool {
    shown < captured || ms(captured, shown) > Limits.maxAgeMs
  }

  static func ms(_ from: UInt64, _ to: UInt64) -> Double {
    to >= from ? Double(to - from) / 1e6 : -Double(from - to) / 1e6
  }

  static func nanos(_ ms: Double) -> UInt64 {
    UInt64((ms * 1e6).rounded(.up))
  }

  /// The tracker's corners turned to start where the page's top left was last time: the closest of the four turns. A
  /// sheet turning past any angle keeps its own corners, never the picture's top left (the angle wrap).
  static func inPageOrder(_ corners: [CGPoint], like before: [CGPoint]) -> [CGPoint]? {
    guard corners.count == 4, before.count == 4 else { return nil }
    let turns = (0..<4).map { start in (0..<4).map { corners[(start + $0) % 4] } }
    return turns.min { furthest($0, before) < furthest($1, before) }
  }

  private static func furthest(_ a: [CGPoint], _ b: [CGPoint]) -> Double {
    zip(a, b).map { Double(hypot($0.x - $1.x, $0.y - $1.y)) }.max() ?? .infinity
  }

  /// Why four corners can't be the sheet, or nil if they can.
  static func problem(_ corners: [CGPoint]) -> TraceBuddyFollowLoss? {
    guard corners.count == 4, corners.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { return .invalid }
    let inside = { (value: CGFloat) in Double(value) >= Limits.edgeMargin && Double(value) <= 1 - Limits.edgeMargin }
    guard corners.allSatisfy({ inside($0.x) && inside($0.y) }) else { return .invalid }
    // Clockwise as shown, and convex: every turn the same way. A crossed or mirrored quadrilateral isn't the sheet.
    var area = 0.0
    for index in 0..<4 {
      let a = corners[index], b = corners[(index + 1) % 4], c = corners[(index + 2) % 4]
      let turn = Double((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x))
      guard turn > 0 else { return .invalid }
      area += Double(a.x * b.y - b.x * a.y) / 2
    }
    guard area >= Limits.minArea, unitToPicture(corners) != nil else { return .invalid }
    return nil
  }

  /// The page, 0 to 1 across and down, to the picture through four corners clockwise from its top left: the same
  /// transform uprightGeometry.ts's unitToFrame makes. Row-major. Nil if it can't be a page seen from in front.
  static func unitToPicture(_ corners: [CGPoint]) -> [Double]? {
    guard corners.count == 4 else { return nil }
    let (x0, y0, x1, y1) = (Double(corners[0].x), Double(corners[0].y), Double(corners[1].x), Double(corners[1].y))
    let (x2, y2, x3, y3) = (Double(corners[2].x), Double(corners[2].y), Double(corners[3].x), Double(corners[3].y))
    let dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3
    let dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3
    let under = dx1 * dy2 - dx2 * dy1
    guard abs(under) > 1e-12 else { return nil }
    let g = (dx3 * dy2 - dx2 * dy3) / under
    let h = (dx1 * dy3 - dx3 * dy1) / under
    let m = [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1]
    guard m.allSatisfy(\.isFinite) else { return nil }
    let depths = [m[8], m[6] + m[8], m[7] + m[8], m[6] + m[7] + m[8]]
    let determinant = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6])
    guard depths.allSatisfy({ $0 > 1e-6 }), determinant > 1e-9 else { return nil }
    return m
  }

  /// The nine points on a page, 0 to 1: corners, edge middles and centre.
  static let ninePoints: [SIMD2<Double>] = [0, 0.5, 1].flatMap { v in [0, 0.5, 1].map { u in SIMD2(u, v) } }

  /// How far the sheet moved from `before` to `after`, at the worst of nine points, in millimetres on the paper: the
  /// same measure as pageCheck.ts's shiftMm.
  static func matrix(_ m: [Double]) -> simd_double3x3 {
    simd_double3x3(rows: [SIMD3(m[0], m[1], m[2]), SIMD3(m[3], m[4], m[5]), SIMD3(m[6], m[7], m[8])])
  }

  static func shiftMm(_ before: [CGPoint], _ after: [CGPoint], page: CGSize) -> Double {
    guard let from = unitToPicture(before), let to = unitToPicture(after) else { return .infinity }
    let back = matrix(from).inverse, ahead = matrix(to)
    return ninePoints.map { point in
      let moved = back * (ahead * SIMD3(point.x, point.y, 1))
      return hypot((moved.x / moved.z - point.x) * Double(page.width), (moved.y / moved.z - point.y) * Double(page.height))
    }.max() ?? .infinity
  }
}

private extension TraceBuddyFollowVerdict {
  var phase: TraceBuddyFollowPhase? {
    if case .lose(let why) = self { return .lost(why) }
    return nil
  }
}
