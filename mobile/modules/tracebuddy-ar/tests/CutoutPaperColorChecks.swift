import Foundation

/// The same seed and labels are used to compare builds of the real extractor.
enum CutoutPaperColorChecks {
  private static let width = 824, height = 606
  private typealias RGB = SIMD3<Double>

  private enum Ruling { case none, ruled, graph }
  private enum Label: Int, CaseIterable { case paper, wash, washFringe, shade, rule, shadedRule, marker, greyWash }

  private struct Scene {
    var name: String
    var seed: UInt64
    var stock: RGB
    var pigment = RGB(74, 223, 190)
    var opacity: Double = 0
    var feather: Double = 16
    var depth: Double = 0
    var penumbra: Double = 2
    var ruling: Ruling = .none
    var jpeg = false
    var greyWash = false
    var washCenter: SIMD2<Double>?
  }

  static func run() {
    let scenes = [
      Scene(name: "seafoam", seed: 123_491, stock: RGB(233, 238, 227), pigment: RGB(62, 214, 164), opacity: 0.22, feather: 17),
      Scene(name: "orchid", seed: 596_003, stock: RGB(238, 231, 220), pigment: RGB(198, 74, 212), opacity: 0.32, feather: 33),
      Scene(name: "amber", seed: 2_137_031, stock: RGB(235, 242, 240), pigment: RGB(252, 198, 66), opacity: 0.43, feather: 47),
      Scene(name: "soft grey", seed: 440_026, stock: RGB(227, 235, 224), greyWash: true),
      Scene(name: "5% narrow", seed: 919_011, stock: RGB(235, 229, 223), depth: 0.05, penumbra: 2),
      Scene(name: "5% broad", seed: 861_479, stock: RGB(241, 227, 232), depth: 0.05, penumbra: 24),
      Scene(name: "9% broad", seed: 863_448, stock: RGB(229, 237, 245), depth: 0.09, penumbra: 20),
      Scene(name: "14% narrow", seed: 728_115, stock: RGB(228, 240, 228), depth: 0.14, penumbra: 2),
      Scene(name: "21% broad", seed: 2_374_078, stock: RGB(240, 235, 228), depth: 0.21, penumbra: 25),
      Scene(name: "28% narrow", seed: 6_631_455, stock: RGB(228, 240, 228), depth: 0.28, penumbra: 2),
      Scene(name: "40% narrow", seed: 452_839, stock: RGB(232, 230, 239), depth: 0.40, penumbra: 3),
      Scene(name: "40% broad", seed: 1_985_407, stock: RGB(239, 233, 222), depth: 0.40, penumbra: 28),
      Scene(name: "ruled and shadow", seed: 300_853, stock: RGB(226, 238, 245), depth: 0.16, penumbra: 7, ruling: .ruled),
      Scene(name: "graph and shadow", seed: 406_293, stock: RGB(236, 240, 229), depth: 0.23, penumbra: 14, ruling: .graph, jpeg: true),
      Scene(name: "wash at shadow edge", seed: 981_708, stock: RGB(234, 225, 233), pigment: RGB(81, 172, 206),
            opacity: 0.29, feather: 26, depth: 0.19, penumbra: 15),
      Scene(name: "wash across corner shadow", seed: 268_551, stock: RGB(244, 237, 229), pigment: RGB(185, 143, 59),
            opacity: 0.53, feather: 21, depth: 0.16, penumbra: 7, washCenter: SIMD2(648, 150)),
    ]
    for scene in scenes { verify(scene) }
  }

  private static func smooth(_ value: Double) -> Double {
    let t = max(0, min(1, value))
    return t * t * (3 - 2 * t)
  }

  private static func verify(_ scene: Scene) {
    var image = [UInt8](repeating: 255, count: width * height * 4)
    var labels = [Label](repeating: .paper, count: width * height)
    var noise = RealisticCutoutChecks.Noise(seed: scene.seed)
    for y in 0..<height {
      for x in 0..<width {
        let fx = Double(x), fy = Double(y)
        let i = y * width + x
        // An oblique lamplight ramp and a gently rounded diagonal edge.
        // The shadow reaches two sides of the crop.
        let u = (Double(width - x) * 0.69 + fy * 1.12 - 240)
        let distance = u + 0.00016 * pow(fy - 80, 2)
        let shade = 1 - smooth((distance + scene.penumbra) / (2 * scene.penumbra))
        var color = scene.stock * (0.985 - 0.055 * fy / Double(height) - 0.028 * fx / Double(width))
        color += 1.2 * sin(fx / 79 + fy / 42)
        color *= 1 - scene.depth * shade
        if scene.depth > 0 && shade > 0.18 { labels[i] = .shade }

        if scene.ruling != .none && ((y + 4) % 23 == 0 || scene.ruling == .graph && (x + 9) % 19 == 0) {
          color *= RGB(0.84, 0.90, 0.96)
          labels[i] = labels[i] == .shade ? .shadedRule : .rule
        }
        let center = scene.washCenter ?? (scene.depth == 0 ? SIMD2(345, 257) : SIMD2(610, 272))
        let dx = fx - center.x, dy = fy - center.y - 0.19 * dx
        let theta = atan2(dy, dx)
        let radial = pow(pow(abs(dx / 159), 2.7) + pow(abs(dy / 114), 2.7), 1 / 2.7)
        let edge = (1 - radial) * 112 + 8 * sin(5 * theta) + 3 * cos(11 * theta)
        if scene.opacity > 0 && edge > 0 {
          color *= 1 - scene.opacity * smooth(edge / scene.feather) * (1 - scene.pigment / 255)
          labels[i] = edge >= scene.feather ? .wash : .washFringe
        }
        if scene.greyWash {
          let grey = 0.085 * exp(-3.4 * radial * radial)
          color *= 1 - grey
          if radial <= 0.55 { labels[i] = .greyWash }
        }
        if abs(hypot((fx - 318) * 1.18, fy - 437) - 61) < 2.4 {
          color *= 0.25
          labels[i] = .marker
        }
        let grain = 3.8 * noise.gaussian()
        for c in 0..<3 {
          image[i * 4 + c] = UInt8(min(255, max(0, color[c] + grain + 1.7 * noise.gaussian())).rounded())
        }
      }
    }

    let photo = scene.jpeg ? RealisticCutoutChecks.jpegRoundTrip(image, width: width, height: height) : image
    let page = TraceBuddyPaperPixels(width: width, height: height) { out, _ in
      for i in photo.indices { out[i] = photo[i] }
      return true
    }!
    guard let result = page.cutout(sensitivity: 1, ticket: TraceBuddyPaperCropTicket()).picture else {
      CutoutChecks.check(false, "\(scene.name): missing drawing")
      return
    }
    var totals = [Int](repeating: 0, count: Label.allCases.count)
    var kept = totals
    for label in labels { totals[label.rawValue] += 1 }
    result.pixels.withPixels { bytes in
      for y in 0..<result.pixels.height {
        for x in 0..<result.pixels.width where bytes[(y * result.pixels.width + x) * 4 + 3] == 255 {
          let i = (y + result.top) * width + x + result.left
          kept[labels[i].rawValue] += 1
        }
      }
    }
    func percent(_ label: Label) -> Double {
      100 * Double(kept[label.rawValue]) / Double(max(1, totals[label.rawValue]))
    }
    print(String(format: "%@: wash %.2f%%, shade %.2f%%, rules %.2f%%, grey %.2f%%, marker %.2f%%, box %dx%d",
                 scene.name, percent(.wash), percent(.shade), percent(.rule), percent(.greyWash), percent(.marker),
                 result.pixels.width, result.pixels.height))
    CutoutChecks.check(scene.opacity == 0 || percent(.wash) >= 98, "\(scene.name): wash must stay in the drawing")
    // A local neutral exposure change can be pigment. Keep the artwork
    // and evaluate ruling only on independently exposed paper.
    CutoutChecks.check(percent(.rule) <= 3, "\(scene.name): remove exposed ruling")
    CutoutChecks.check(!scene.greyWash || percent(.greyWash) >= 85, "\(scene.name): preserve the wash under a soft edge")
    CutoutChecks.check(percent(.marker) >= 98, "\(scene.name): keep the marker")
  }
}
