import Foundation

enum CutoutEdgePaperChecks {
  private static let width = 716, height = 552
  private typealias RGB = SIMD3<Double>
  private enum Edge { case top, right, bottom, left }
  private enum Mark { case ring, cropMarker, cropWash, cropHatching, wideMarker, skyWash, coolWash, warmWash, mint }
  private enum Rule { case none, ruled, graph }
  private enum Label: Int, CaseIterable { case blank, art, shade, rule, greyWash }

  private struct Scene {
    var name: String
    var seed: UInt64
    var stock: RGB
    var mark: Mark = .ring
    var rule: Rule = .none
    var edge: Edge = .top
    var depth: Double = 0
    var penumbra: Double = 7
    var cover: Double = 0.7
    var tint = RGB(repeating: 1)
    var warmLamp = false
    var jpeg = false
  }

  static func run() {
    let scenes: [Scene] = [
      .init(name: "top phone 11%", seed: 182_287, stock: RGB(234, 224, 218), edge: .top, depth: 0.11, penumbra: 4),
      .init(name: "left hand 24%", seed: 174_421, stock: RGB(222, 232, 244), edge: .left, depth: 0.24, penumbra: 17),
      .init(name: "right phone 38%, crosses ink", seed: 199_721, stock: RGB(242, 237, 221), edge: .right, depth: 0.38, penumbra: 5),
      .init(name: "bottom hand 31%, ruled", seed: 182_329, stock: RGB(236, 242, 225), rule: .ruled, edge: .bottom,
            depth: 0.31, penumbra: 26, tint: RGB(1.10, 1.04, 0.87), jpeg: true),
      .init(name: "bottom soft 37%", seed: 198_289, stock: RGB(232, 227, 216), edge: .bottom, depth: 0.37, penumbra: 38),
      .init(name: "clipped grey marker", seed: 918_199, stock: RGB(232, 241, 229), mark: .cropMarker, edge: .left),
      .init(name: "clipped grey wash", seed: 918_289, stock: RGB(238, 233, 225), mark: .cropWash, edge: .top),
      .init(name: "clipped pencil hatch", seed: 919_009, stock: RGB(237, 225, 226), mark: .cropHatching, edge: .bottom),
      .init(name: "ruled width 40%", seed: 225_307, stock: RGB(230, 241, 239), mark: .wideMarker, rule: .ruled, cover: 0.40),
      .init(name: "ruled width 65%", seed: 325_309, stock: RGB(239, 224, 214), mark: .wideMarker, rule: .ruled, cover: 0.65),
      .init(name: "ruled width 76%", seed: 425_321, stock: RGB(236, 232, 243), mark: .wideMarker, rule: .ruled, cover: 0.76),
      .init(name: "ruled width 90%", seed: 525_329, stock: RGB(234, 238, 220), mark: .wideMarker, rule: .ruled, cover: 0.90, jpeg: true),
      .init(name: "graph with cloud wash", seed: 519_151, stock: RGB(240, 232, 224), mark: .skyWash, rule: .graph, jpeg: true),
      .init(name: "cool hand and blue wash", seed: 821_611, stock: RGB(234, 226, 221), mark: .coolWash, edge: .right,
            depth: 0.26, penumbra: 18, tint: RGB(1.21, 1.01, 0.78), jpeg: true),
      .init(name: "warm lamp and apricot wash", seed: 626_117, stock: RGB(238, 234, 226), mark: .warmWash, warmLamp: true),
      .init(name: "mint under cool margin", seed: 718_151, stock: RGB(229, 239, 230), mark: .mint, edge: .left,
            depth: 0.17, penumbra: 26, tint: RGB(1.07, 0.86, 0.98), jpeg: true),
    ]
    for scene in scenes { verify(scene) }
  }

  private static func smooth(_ t: Double) -> Double {
    let x = max(0, min(1, t))
    return x * x * (3 - 2 * x)
  }

  private static func edgeDistance(_ side: Edge, _ x: Double, _ y: Double) -> (along: Double, inward: Double) {
    switch side {
    case .top: ((x - 306) / 165, y)
    case .bottom: ((x - 345) / 205, Double(height - 1) - y)
    case .left: ((y - 306) / 151, x)
    case .right: ((y - 240) / 160, Double(width - 1) - x)
    }
  }

  private static func pigment(_ scene: Scene, _ x: Double, _ y: Double, along: Double,
                              inward: Double) -> (RGB, Label)? {
    let one = RGB(repeating: 1)
    let ring = abs(hypot((x - 490) * 1.06, y - 290) - 59) < 2.6
    if ring { return (RGB(0.22, 0.27, 0.34), .art) }

    switch scene.mark {
    case .ring:
      return nil
    case .cropMarker:
      return abs(along) < 0.61 && inward < 97 ? (RGB(repeating: 0.67), .art) : nil
    case .cropHatching:
      return abs(along) < 0.77 && inward < 89
        && (inward + along * 68 + 100).truncatingRemainder(dividingBy: 10) < 2
        ? (RGB(repeating: 0.62), .art) : nil
    case .cropWash:
      let amount = 0.17 * exp(-4.0 * along * along - pow(inward / 83, 2))
      return (one * (1 - amount), amount > 0.09 ? .greyWash : .blank)
    case .wideMarker:
      let within = abs(x - Double(width) * 0.51) < Double(width) * scene.cover / 2
      return within && (124...379).contains(y) ? (RGB(0.85, 0.58, 0.33), .art) : nil
    case .skyWash, .coolWash, .warmWash, .mint:
      let broad = scene.mark == .skyWash
      let radius = hypot((x - (broad ? 356 : 296)) / (broad ? 326 : 154),
                         (y - (broad ? 167 : 305) - 12 * sin(x / 61)) / (broad ? 119 : 128))
      guard radius < 1 else { return nil }
      let edge = scene.mark == .mint ? 1 : smooth((1 - radius) / 0.25)
      let loss: RGB = switch scene.mark {
      case .warmWash: RGB(0.018, 0.105, 0.155)
      case .mint: RGB(0.13, 0.045, 0.09)
      default: RGB(0.17, 0.09, 0.035)
      }
      return (one - loss * edge, edge >= 1 ? .art : .blank)
    }
  }

  private static func verify(_ scene: Scene) {
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    var labels = [Label](repeating: .blank, count: width * height)
    var shadedArt = [Bool](repeating: false, count: width * height)
    var crossing = 0
    var noise = RealisticCutoutChecks.Noise(seed: scene.seed)
    for y in 0..<height {
      for x in 0..<width {
        let fx = Double(x), fy = Double(y)
        let i = y * width + x
        let (along, inward) = edgeDistance(scene.edge, fx, fy)
        let profile = 182 - 165 * along * along + 23 * along
        let shadow = 1 - smooth((inward - profile + scene.penumbra) / (2 * scene.penumbra))
        var color = scene.stock * (0.96 - fx * 0.00004 + fy * 0.000045)
        color += 1.7 * sin(fx / 37 - fy / 62)
        if scene.warmLamp {
          let distance = hypot(fx - 35, fy - 95) / Double(width)
          color *= RGB(0.99 - 0.23 * distance, 0.95 - 0.17 * distance, 0.88 - 0.11 * distance)
        }
        color *= 1 - scene.tint * (scene.depth * shadow)
        if scene.depth > 0 && shadow >= 0.55 { labels[i] = .shade }
        if scene.rule != .none && ((y + 5) % 27 < 2 || scene.rule == .graph && (x + 2) % 23 < 2) {
          color *= RGB(0.83, 0.89, 0.95)
          labels[i] = .rule
        }
        if let (gain, label) = pigment(scene, fx, fy, along: along, inward: inward) {
          color *= gain
          labels[i] = label
          if label == .art && scene.depth > 0 && shadow >= 0.55 {
            shadedArt[i] = true
            crossing += 1
          }
        }
        let grain = 3.5 * noise.gaussian()
        for c in 0..<3 {
          pixels[i * 4 + c] = UInt8(min(255, max(0, color[c] + grain + 1.6 * noise.gaussian())).rounded())
        }
      }
    }
    let photo = scene.jpeg ? RealisticCutoutChecks.jpegRoundTrip(pixels, width: width, height: height, quality: 0.78) : pixels
    let sheet = TraceBuddyPaperPixels(width: width, height: height) { out, _ in
      for i in photo.indices { out[i] = photo[i] }
      return true
    }!
    guard let picture = sheet.cutout(sensitivity: 1, ticket: TraceBuddyPaperCropTicket()).picture else {
      CutoutChecks.check(false, "\(scene.name): expected artwork")
      return
    }
    var totals = [Int](repeating: 0, count: Label.allCases.count)
    var kept = totals
    var crossingKept = 0
    for label in labels { totals[label.rawValue] += 1 }
    picture.pixels.withPixels { bytes in
      for y in 0..<picture.pixels.height {
        for x in 0..<picture.pixels.width where bytes[(y * picture.pixels.width + x) * 4 + 3] == 255 {
          let i = (y + picture.top) * width + x + picture.left
          kept[labels[i].rawValue] += 1
          if shadedArt[i] { crossingKept += 1 }
        }
      }
    }
    func rate(_ label: Label) -> Double { 100 * Double(kept[label.rawValue]) / Double(max(1, totals[label.rawValue])) }
    print(String(format: "edge %@: art %.2f%%, shade %.2f%%, rule %.2f%%, grey %.2f%%, box %dx%d", scene.name,
                 rate(.art), rate(.shade), rate(.rule), rate(.greyWash), picture.pixels.width, picture.pixels.height))
    CutoutChecks.check(rate(.art) >= 98, "\(scene.name): preserve clipped ink, crossing ink and tinted washes")
    CutoutChecks.check(crossingKept * 100 >= crossing * 98, "\(scene.name): preserve the part of the art under the shadow")
    CutoutChecks.check(rate(.shade) <= 2, "\(scene.name): remove exposed paper within a side shadow")
    CutoutChecks.check(rate(.rule) <= 3, "\(scene.name): remove exposed ruling even where ink covers most of a line")
    CutoutChecks.check(rate(.greyWash) <= 2, "\(scene.name): smooth grey falloff is treated as illumination")
  }
}
