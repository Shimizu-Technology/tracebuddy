import Foundation
import UniformTypeIdentifiers

enum CutoutWarmStockChecks {
  private typealias RGB = SIMD3<Double>
  private typealias Point = SIMD2<Double>
  private static let width = 652, height = 486
  private enum Mark: Int, CaseIterable { case paper, marker, crayon, pencil, ruling }
  private enum Capture: String, CaseIterable {
    case heic, jpeg
    var scale: Double { self == .heic ? 1.65 : 2.15 }
    var codec: UTType { self == .heic ? .heic : .jpeg }
    var quality: Double { self == .heic ? 0.74 : 0.84 }
  }

  static func run(allCaptures: Bool = false) {
    CutoutChecks.check(cutoutRuleContrast(SIMD3(0, 0, 60), paper: SIMD3(233, 118, 44)) == 0,
                       "a low-signal channel is not evidence for a rule")
    CutoutChecks.check(abs(cutoutRuleContrast(SIMD3(36, 12, 9), paper: SIMD3(115, 130, 120)) - (6780.0 / 705.0)) < 0.01,
                       "a rule ridge is measured in camera units")
    let stocks = [
      ("orange", RGB(232, 137, 66)), ("tangerine", RGB(244, 113, 51)), ("gold", RGB(240, 174, 55)),
      ("red-orange", RGB(232, 91, 57)), ("red", RGB(221, 56, 53)),
    ]
    for (stock, entry) in stocks.enumerated() {
      for warmth in 0..<4 {
        // Pair every paper and illumination with a codec in the native gate.
        // The full replay crosses both codecs with every paper and light.
        let captures = allCaptures ? Capture.allCases : [Capture.allCases[(stock + warmth) % 2]]
        for capture in captures {
          measure(name: entry.0, stock: entry.1, warmth: warmth, capture: capture,
                  seed: UInt64(3_976_483 + stock * 6_907 + warmth * 269), graph: false)
        }
      }
    }
    for capture in Capture.allCases {
      measure(name: "graph12", stock: RGB(243, 245, 239), warmth: 0, capture: capture, seed: 39_521, graph: true)
    }
  }

  private static let house: [[Point]] = [
    [Point(417, 375), Point(461, 335), Point(508, 378), Point(418, 378), Point(426, 428),
     Point(501, 426), Point(503, 378)],
    [Point(451, 427), Point(450, 400), Point(472, 399), Point(472, 427)],
    [Point(478, 390), Point(489, 389), Point(489, 399), Point(478, 401), Point(478, 390)],
  ]
  private static let name: [[Point]] = [
    [Point(284, 372), Point(288, 354), Point(298, 374)],
    [Point(286, 365), Point(295, 364)],
    [Point(302, 373), Point(305, 356), Point(313, 356), Point(316, 359), Point(312, 364), Point(305, 364), Point(315, 373)],
    [Point(324, 357), Point(323, 373)],
    [Point(319, 357), Point(329, 358)],
    [Point(319, 373), Point(328, 374)],
  ]

  private static func distance(_ p: Point, from a: Point, to b: Point) -> Double {
    let v = b - a, w = p - a
    let t = min(1, max(0, (v * w).sum() / (v * v).sum()))
    let d = w - v * t
    return (d * d).sum().squareRoot()
  }

  private static func render(_ p: Point, stock: RGB, graph: Bool) -> (RGB, Mark) {
    let x = p.x, y = p.y
    let d = hypot((x - 224) / 102, (y - 222) / 60)
    let tail = x > 310 && x < 373 && abs(y - 222) < (x - 298) * 0.56
    if d < 1 || tail {
      if d > 0.92 && !tail || hypot(x - 166, y - 207) < 7 {
        return (RGB(32, 38, 41), .marker)
      }
      return (RGB(37, 100 + 12 * cos(x / 12), 115), .marker)
    }
    if !graph && x > 438 && x < 566 && y > 74 && y < 184 {
      let u = x - 500, v = y - 131
      let radius = hypot(u, v)
      if radius < 31 || (radius > 36 && radius < 52 && abs(sin(atan2(v, u) * 7)) < 0.16) {
        let wax = 0.62 + 0.23 * sin(3.4 * x + cos(1.3 * y)) * sin(0.7 * x - 3.9 * y)
        let pigment = RGB(148, 55, 138)
        return (stock * (1 - wax) + pigment * wax, .crayon)
      }
    }
    let printed = graph && (abs((x - 4).remainder(dividingBy: 12)) < 0.70
      || abs((y - 7).remainder(dividingBy: 12)) < 0.70)
    let paper = printed ? stock * RGB(0.90, 0.92, 0.95) : stock
    if (graph ? (278...336).contains(x) && (349...380).contains(y) :
          (409...514).contains(x) && (328...435).contains(y)) {
      let paths = graph ? name : house
      var nearest = 5.0
      for stroke in paths {
        for (a, b) in zip(stroke, stroke.dropFirst()) { nearest = min(nearest, distance(p, from: a, to: b)) }
      }
      let coverage = min(1, max(0, 2.1 - nearest))
      return (paper * (1 - 0.30 * coverage) + RGB(29, 26, 31) * (0.30 * coverage),
              coverage >= 0.95 ? .pencil : printed ? .ruling : .paper)
    }
    return (paper, printed ? .ruling : .paper)
  }

  private static func measure(name: String, stock: RGB, warmth: Int, capture: Capture, seed: UInt64, graph: Bool) {
    let lamp = [RGB(1, 0.99, 0.95), RGB(1, 0.94, 0.79), RGB(0.99, 0.90, 0.64), RGB(0.98, 0.86, 0.50)][warmth]
    // Encode above crop resolution, off the codec's block grid, and then sample
    // the developed frame back onto the paper plane.
    let scale = capture.scale, margin = Point(15, 21)
    let sensorWidth = Int((Double(width) * scale).rounded(.up)) + 36
    let sensorHeight = Int((Double(height) * scale).rounded(.up)) + 46
    var sensor = [UInt8](repeating: 255, count: sensorWidth * sensorHeight * 4)
    var noise = RealisticCutoutChecks.Noise(seed: seed)
    for y in 0..<sensorHeight {
      for x in 0..<sensorWidth {
        let p = (Point(Double(x), Double(y)) - margin) / scale
        let exposure = 1.03 - 0.18 * hypot((p.x - 405) / 760, (p.y - 41) / 690)
        let grain = noise.gaussian() * 3.9
        let chroma = RGB(noise.gaussian() * 1.8, noise.gaussian() * 2.1, noise.gaussian() * 4.5)
        let observed = render(p, stock: stock, graph: graph).0 * lamp * exposure + grain + chroma
        let i = (y * sensorWidth + x) * 4
        for c in 0..<3 { sensor[i + c] = UInt8(clamping: Int(observed[c].rounded())) }
      }
    }
    let decoded = RealisticCutoutChecks.codecRoundTrip(sensor, width: sensorWidth, height: sensorHeight,
                                                     codec: capture.codec, quality: capture.quality)
    var labels = [Mark](repeating: .paper, count: width * height)
    var totals = [Int](repeating: 0, count: Mark.allCases.count)
    let page = TraceBuddyPaperPixels(width: width, height: height) { out, row in
      for y in 0..<height {
        for x in 0..<width {
          let source = Point(Double(x), Double(y)) * scale + margin
          let left = Int(source.x), top = Int(source.y)
          let u = source.x - Double(left), v = source.y - Double(top)
          let a = (top * sensorWidth + left) * 4, b = a + sensorWidth * 4
          for c in 0..<3 {
            let upper = Double(decoded[a + c]) * (1 - u) + Double(decoded[a + c + 4]) * u
            let lower = Double(decoded[b + c]) * (1 - u) + Double(decoded[b + c + 4]) * u
            out[y * row + x * 4 + c] = UInt8(clamping: Int((upper * (1 - v) + lower * v).rounded()))
          }
          out[y * row + x * 4 + 3] = 255
          let label = render(Point(Double(x), Double(y)), stock: stock, graph: graph).1
          labels[y * width + x] = label
          totals[label.rawValue] += 1
        }
      }
      return true
    }!
    // Count exposed blank paper independently of the normal anti-aliased
    // skirt around the original drawing.
    let art: [Mark] = [.marker, .crayon, .pencil]
    var nearArt = [Bool](repeating: false, count: labels.count)
    for i in labels.indices where art.contains(labels[i]) {
      let x = i % width, y = i / width
      for row in max(0, y - 4)...min(height - 1, y + 4) {
        for column in max(0, x - 4)...min(width - 1, x + 4) { nearArt[row * width + column] = true }
      }
    }
    totals[Mark.paper.rawValue] -= labels.indices.count { labels[$0] == .paper && nearArt[$0] }
    for level in [1, 2] {
      let description = "\(name) w\(warmth) \(capture.rawValue) detail \(level)"
      var kept = [Int](repeating: 0, count: totals.count)
      if let cutout = page.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()).picture {
        cutout.pixels.withPixels { pixels in
          for y in 0..<cutout.pixels.height {
            for x in 0..<cutout.pixels.width where pixels[(y * cutout.pixels.width + x) * 4 + 3] != 0 {
              let i = (y + cutout.top) * width + x + cutout.left
              if labels[i] != .paper || !nearArt[i] { kept[labels[i].rawValue] += 1 }
            }
          }
        }
      }
      func percent(_ label: Mark) -> Double { 100 * Double(kept[label.rawValue]) / Double(max(1, totals[label.rawValue])) }
      let artPercent = 100 * Double(art.reduce(0) { $0 + kept[$1.rawValue] }) / Double(art.reduce(0) { $0 + totals[$1.rawValue] })
      print(String(format: "warm %@: art %.3f crayon %.3f pencil %.3f paper %.3f rule %.3f",
                   description, artPercent, percent(.crayon), percent(.pencil), percent(.paper), percent(.ruling)))
      CutoutChecks.check(artPercent >= 98 && percent(.pencil) >= 98, "\(description): keep the drawing and its isolated pencil")
      if !graph { CutoutChecks.check(percent(.crayon) >= 98, "\(description): keep the separate crayon sun") }
      CutoutChecks.check(percent(.paper) <= 2 && percent(.ruling) <= 2, "\(description): drop the blank paper and ruling")
    }
  }
}
