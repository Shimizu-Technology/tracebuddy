import Foundation

enum CutoutIlluminationChecks {
  private static let width = 780, height = 600
  private typealias RGB = SIMD3<Double>

  private enum Edge: CaseIterable { case left, right, top, bottom }
  private enum Mark {
    case block, crayon, wash, band, greyBand, zigzag, hatching, lightGrey, road
    case pencilName, pencilHatch, clippedMidGrey, clippedLightGrey, clippedWash, clippedHatch
  }
  private enum Shade { case side, arm, diffuse, hand }
  private enum Label: Int, CaseIterable { case other, paperInShade, rule, shadedRule, ink, litInk, shadeInk, pencil }

  private enum ShadowExpectation {
    case keepAmbiguous, bestEffort
  }

  private struct Scene {
    var name: String
    var seed: UInt64
    var stock: RGB
    var mark: Mark = .block
    var shadeFrom: Edge = .left
    var shade: Shade = .side
    var armCenter: Double = 260
    var textured = false
    var depth: Double = 0
    var shadowWidth: Double = 14
    var dividedAt: Double?
    var clipped = false
    var blur: Double = 0.7
    var tilt: Double = 0
    var bow: Double = 0
    var keystone: Double = 0
    var graph = false
    var ruled = false
    var jpeg = false
    var marginPosition: Double?
    var shadowExpectation: ShadowExpectation = .bestEffort
  }

  static func run() {
    let lilac = RGB(237, 229, 239), oat = RGB(240, 226, 213), cool = RGB(221, 233, 240)
    let scenes: [Scene] = [
      .init(name: "rule tilt 0.1", seed: 630_027, stock: oat, tilt: 0.1, ruled: true),
      .init(name: "rule tilt 0.5", seed: 789_131, stock: lilac, tilt: 0.5, ruled: true, jpeg: true),
      .init(name: "rule tilt 1.0", seed: 922_389, stock: cool, tilt: 1, ruled: true),
      .init(name: "rule tilt 2.0", seed: 280_033, stock: oat, tilt: 2, ruled: true),
      .init(name: "rule bow 1", seed: 210_127, stock: cool, bow: 1, ruled: true, jpeg: true),
      .init(name: "rule bow 2", seed: 783_179, stock: lilac, bow: 2, ruled: true),
      .init(name: "rule bow 3", seed: 908_219, stock: oat, bow: 3, ruled: true),
      .init(name: "graph keystone", seed: 837_233, stock: RGB(224, 238, 230), mark: .wash,
            tilt: 0.85, bow: 2, keystone: 0.09, graph: true, ruled: true, jpeg: true),
      .init(name: "ochre marker in 22% shade", seed: 721_031, stock: cool, depth: 0.22),
      .init(name: "berry crayon in 33% shade", seed: 823_123, stock: oat, mark: .crayon, shadeFrom: .bottom, depth: 0.33),
      .init(name: "blue wash in 27% shade", seed: 927_171, stock: lilac, mark: .wash, shadeFrom: .right, depth: 0.27, jpeg: true),
      .init(name: "left shade under cross-page band", seed: 488_149, stock: lilac, depth: 0.24, dividedAt: 143),
      .init(name: "right shade under cross-page band", seed: 461_051, stock: cool, shadeFrom: .right, depth: 0.28,
            shadowWidth: 19, dividedAt: 195),
      .init(name: "top shade under cross-page band", seed: 503_621, stock: oat, shadeFrom: .top, depth: 0.26,
            shadowWidth: 16, dividedAt: 122),
      .init(name: "bottom shade under cross-page band", seed: 861_587, stock: lilac, shadeFrom: .bottom, depth: 0.31,
            shadowWidth: 11, dividedAt: 147, jpeg: true),
      .init(name: "black band sigma 0.3", seed: 331_013, stock: oat, mark: .band, clipped: true, blur: 0.3),
      .init(name: "black band sigma 1.5", seed: 591_007, stock: cool, mark: .band, clipped: true, blur: 1.5),
      .init(name: "grey band sigma 1.5", seed: 217_665, stock: lilac, mark: .greyBand, clipped: true, blur: 1.5),
      .init(name: "grey zigzag sigma 0.55", seed: 779_033, stock: lilac, mark: .zigzag, clipped: true, blur: 0.55),
      .init(name: "grey zigzag sigma 1.2", seed: 391_043, stock: oat, mark: .zigzag, clipped: true, blur: 1.2),
      .init(name: "grey hatching sigma 0.8", seed: 619_098, stock: cool, mark: .hatching, clipped: true, blur: 0.8),
      .init(name: "grey hatching sigma 1.5", seed: 542_333, stock: lilac, mark: .hatching, clipped: true, blur: 1.5),
    ]
    for scene in scenes { verify(scene) }
    for (paper, stock) in [("white", RGB(246, 247, 246)), ("cream", RGB(246, 237, 213)),
                           ("sage construction", RGB(187, 222, 194))] {
      for (side, edge) in Edge.allCases.enumerated() {
        for (pattern, spread) in [("sharp", Double(1 + side % 3) / 2), ("soft", 19.0)] {
          verify(.init(name: "\(paper) \(edge) \(pattern) phone", seed: UInt64(201_989 + side * 39 + paper.count * 51),
                       stock: stock, shadeFrom: edge, textured: true, depth: 0.16 + 0.038 * Double(side),
                       shadowWidth: spread, jpeg: side.isMultiple(of: 2),
                       shadowExpectation: .keepAmbiguous))
        }
      }
    }
    for scene in [
      Scene(name: "arm across art on white", seed: 150_033, stock: RGB(243, 245, 246), mark: .crayon,
            shade: .arm, textured: true, depth: 0.28, shadowWidth: 15, jpeg: true),
      Scene(name: "curve of diffuse top shade across ochre marker", seed: 679_391, stock: RGB(247, 238, 220), shadeFrom: .top,
            shade: .diffuse, textured: true, depth: 0.23, shadowWidth: 69),
      Scene(name: "slanted graph across sharp shade", seed: 397_941, stock: RGB(238, 231, 223), shadeFrom: .left,
            textured: true, depth: 0.23, shadowWidth: 0.8, tilt: 0.5, graph: true, ruled: true, jpeg: true,
            shadowExpectation: .keepAmbiguous),
      Scene(name: "interior grey stroke under side shade", seed: 617_861, stock: RGB(177, 211, 231), mark: .road,
            shadeFrom: .right, textured: true, depth: 0.22, shadowWidth: 26, jpeg: true),
      Scene(name: "medium grey band with pigment texture", seed: 482_351, stock: RGB(238, 242, 241),
            mark: .lightGrey, textured: true, clipped: true, blur: 0.8),
    ] { verify(scene) }
    artPreservation()
  }

  private static func artPreservation() {
    let locations: [(String, Edge, Double)] = [
      ("left", .left, 0.53), ("right", .right, 0.51), ("top", .top, 0.47), ("bottom", .bottom, 0.56),
      ("top left", .left, 0.04), ("top right", .right, 0.04),
      ("bottom left", .left, 0.96), ("bottom right", .right, 0.96),
    ]
    let pigments: [(String, Mark)] = [
      ("mid-grey marker", .clippedMidGrey), ("light-grey marker", .clippedLightGrey),
      ("grey wash", .clippedWash), ("grey hatching", .clippedHatch),
    ]
    for (i, (name, edge, position)) in locations.enumerated() {
      for (j, (medium, mark)) in pigments.enumerated() {
        verify(.init(name: "\(medium) clipped at \(name)", seed: UInt64(894_001 + 59 * i + j * 307),
                     stock: i.isMultiple(of: 2) ? RGB(242, 240, 236) : RGB(242, 232, 213),
                     mark: mark, shadeFrom: edge, textured: true, clipped: true, blur: 0.65,
                     jpeg: i.isMultiple(of: 2), marginPosition: position))
      }
    }
    for (i, (name, mark)) in [("pencil name", Mark.pencilName), ("pencil hatching", .pencilHatch)].enumerated() {
      // The shadow covers and crosses the same artwork at every width.
      for penumbra in [0.0, 3, 6, 12, 20] {
        verify(.init(name: "\(name), \(penumbra) px hand penumbra", seed: UInt64(509_927 + i * 119),
                     stock: RGB(237, 234, 225), mark: mark, shadeFrom: .bottom, shade: .hand,
                     textured: true, depth: penumbra == 0 ? 0 : 0.27,
                     shadowWidth: penumbra / 2, jpeg: i == 0, shadowExpectation: .bestEffort))
      }
      verify(.init(name: "\(name), 8 px cross-page arm", seed: UInt64(690_133 + i * 653),
                   stock: RGB(239, 239, 232), mark: mark, shade: .arm, armCenter: 320,
                   textured: true, depth: 0.24, shadowWidth: 4, ruled: i == 1, jpeg: true))
    }
  }

  private static func smooth(_ t: Double) -> Double {
    let x = min(1, max(0, t))
    return x * x * (3 - 2 * x)
  }

  private static func axes(_ edge: Edge, _ x: Double, _ y: Double) -> (Double, Double, Double) {
    switch edge {
    case .left: (x, y, Double(width))
    case .right: (Double(width - 1) - x, y, Double(width))
    case .top: (y, x, Double(height))
    case .bottom: (Double(height - 1) - y, x, Double(height))
    }
  }

  private static func lab(_ rgb: RGB) -> RGB {
    let v = (0..<3).map { i -> Double in
      let c = max(0, min(1, rgb[i] / 255))
      return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }
    func f(_ t: Double) -> Double { t > 0.008856 ? pow(t, 1 / 3.0) : 7.787 * t + 16 / 116.0 }
    let x = f((0.4124 * v[0] + 0.3576 * v[1] + 0.1805 * v[2]) / 0.95047)
    let y = f(0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2])
    let z = f((0.0193 * v[0] + 0.1192 * v[1] + 0.9505 * v[2]) / 1.08883)
    return RGB(116 * y - 16, 500 * (x - y), 200 * (y - z))
  }

  private static func pigments(_ scene: Scene, x: Double, y: Double) -> (RGB, Double) {
    if let position = scene.marginPosition {
      let (p, q, _) = axes(scene.shadeFrom, x, y)
      let along = Double(scene.shadeFrom == .left || scene.shadeFrom == .right ? height : width)
      let center = position * along
      let radius = hypot((p - 38) / 124, (q - center + 0.14 * p) / 104)
      let edge = (1 - radius) * 105
      let ridge = abs((p + 0.33 * q).truncatingRemainder(dividingBy: 12) - 6)
      let opacity: Double
      let gray: Double
      switch scene.mark {
      case .clippedMidGrey: opacity = 0.83 * smooth(0.5 + edge / 1.4); gray = 133
      case .clippedLightGrey: opacity = 0.69 * smooth(0.5 + edge / 1.4); gray = 180
      case .clippedWash:
        opacity = 0.49 * smooth(edge / (2.6 + 0.8 * sin(q / 21)))
        gray = 144
      default: opacity = 0.61 * smooth(edge) * smooth(2.3 - ridge); gray = 117
      }
      if opacity > 0.005 { return (RGB(gray, gray, gray + 2), opacity) }
    } else if scene.clipped {
      let distance: Double
      let color: RGB
      switch scene.mark {
      case .band, .greyBand, .lightGrey:
        distance = 82 + 0.07 * x - y
        let pigment = scene.mark == .lightGrey ? 183 + 8 * sin(x * 0.48 + y * 0.021) : 147
        color = scene.mark == .band ? RGB(32, 30, 35) : RGB(repeating: pigment)
      case .zigzag:
        let phase = (x / 96).truncatingRemainder(dividingBy: 1)
        distance = min(15 - abs(y - (565 + 68 * abs(2 * phase - 1))), 169 - abs(x - 315))
        color = RGB(131, 131, 131)
      default:
        let ridge = abs((y * 0.81 + x * 0.64).truncatingRemainder(dividingBy: 10) - 5)
        distance = min(2.5 - ridge, min(x - 663, 135 - abs(y - 351)))
        color = RGB(112, 111, 115)
      }
      let opacity = 0.5 * (1 + erf(distance / (sqrt(2) * scene.blur)))
      if opacity > 0.01 { return (color, opacity) }
    }
    if scene.mark == .pencilName || scene.mark == .pencilHatch {
      if hypot(x - 215, y - 176) < 85 { return (RGB(167, 52, 103), 0.91) }
      guard (99...690).contains(x) else { return (.zero, 0) }
      if scene.mark == .pencilName {
        let f = x / 9.8
        let center = 434 + 9 * sin(f) + 4 * sin(x / 5)
        let slope = 9 * cos(f) / 9.8 + 4 * cos(x / 5) / 5
        let distance = abs(y - center) / hypot(1, slope)
        let breakInLine = x.truncatingRemainder(dividingBy: 41) > 35
        return (RGB(73, 74, 79), breakInLine ? 0 : 0.37 * smooth((2.25 - distance) / 1.1))
      }
      guard (394...478).contains(y) else { return (.zero, 0) }
      let ridge = abs((x + 0.56 * y).truncatingRemainder(dividingBy: 14) - 7)
      return (RGB(84, 83, 86), 0.44 * smooth(2.5 - ridge))
    }
    if scene.mark == .road {
      let distance = hypot(max(0, abs(x - 384) - 267), (y - 346) - 0.068 * (x - 384))
      let opacity = 0.8 * smooth((24 - distance) / 2.4)
      return (RGB(123, 125, 132), opacity)
    }
    if let boundary = scene.dividedAt {
      let (p, q, _) = axes(scene.shadeFrom, x, y)
      let distance = abs(p - boundary + 5 * sin(q / 111))
      if distance < 23 { return (RGB(81, 169, 94), 0.91) }
    }
    let ellipse = hypot((x - 390) / 208, (y - 292) / 127)
    switch scene.mark {
    case .wash:
      let amount = 0.37 * smooth((1 - ellipse + 0.029 * sin(x / 29)) * 8)
      return (RGB(124, 151, 226), amount)
    case .crayon:
      let grain = cos(x * 0.53) * sin(y * 0.55)
      return (RGB(143, 40, 129), ellipse < 1 ? 0.80 + 0.13 * grain : 0)
    default:
      return (RGB(224, 130, 45), ellipse < (scene.clipped ? 0.47 : 1) ? 0.91 : 0)
    }
  }

  private static func verify(_ scene: Scene) {
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    var labels = [Label](repeating: .other, count: width * height)
    var totals = [Int](repeating: 0, count: Label.allCases.count)
    var noise = RealisticCutoutChecks.Noise(seed: scene.seed)
    let one = RGB(repeating: 1)
    let slope = tan(scene.tilt * .pi / 180)
    for y in 0..<height {
      for x in 0..<width {
        let fx = Double(x), fy = Double(y), i = y * width + x
        let (p, q, across) = axes(scene.shadeFrom, fx, fy)
        let edge = scene.dividedAt.map { $0 + 94 - 0.0024 * pow(q - 309, 2) } ?? (across * 0.49 + 0.08 * (q - 320))
        let distance: Double
        switch scene.shade {
        case .side:
          let along = Double(scene.shadeFrom == .left || scene.shadeFrom == .right ? height : width)
          distance = scene.textured ? max(p - edge, abs(q - 0.53 * along) - 0.34 * along) : p - edge
        case .arm: distance = abs(fy - scene.armCenter - 0.11 * fx) - 59
        case .diffuse: distance = (hypot((fx - 343) / 386, (fy + 98) / 435) - 1) * 386
        case .hand:
          var nearest = max(p - 139 + 0.13 * (q - 392), abs(q - 390) - 180)
          for finger in 0..<4 {
            let u = q - (256 + Double(finger) * 68) - 0.16 * (p - 140)
            let v = max(0, p - 194 - 9 * Double(finger))
            nearest = min(nearest, hypot(u, v) - 21)
          }
          distance = nearest
        }
        let shade = scene.depth == 0 ? 0 : 1 - smooth(0.5 + distance / (2 * scene.shadowWidth))
        let tint = scene.shade == .diffuse ? RGB(1.14, 1, 0.84) : RGB(1.02, 1.00, 0.93)
        let gain = one - tint * (scene.depth * shade)
        let texture = scene.textured
          ? 1.3 * sin(fx / 1.8 + fy / 2.4) + 1.7 * cos(fy / 2.8 - fx / 4.0) + 0.9 * sin((fx - fy) / 1.3)
          : 0
        var color = scene.stock * (0.978 - fx * 0.000033 + fy * 0.000038) + 1.45 * cos(fx / 54 + fy / 47) + texture

        let gy = (fy - 8 - slope * fx - scene.bow * sin(fx / Double(width) * .pi)) /
          (1 + scene.keystone * (fx / Double(width) - 0.5))
        let gx = (fx - 6 + slope * fy - scene.bow * sin(fy / Double(height) * .pi)) /
          (1 - scene.keystone * (fy / Double(height) - 0.5))
        let row = abs(gy - (gy / 28).rounded() * 28)
        let column = abs(gx - (gx / 19).rounded() * 19)
        let line = scene.graph ? min(row, column) : row
        if (scene.ruled || scene.graph) && line < 1.9 {
          color *= one - RGB(0.15, 0.10, 0.045) * smooth((1.9 - line) / 0.95)
          if line < 0.95 { labels[i] = shade > 0.15 ? .shadedRule : .rule }
        }

        let (pigment, opacity) = pigments(scene, x: fx, y: fy)
        if scene.mark == .lightGrey && opacity > 0 {
          color = color * (1 - opacity) + pigment * opacity
        } else {
          color *= one - opacity * (one - pigment / 255)
        }
        let pencil = (scene.mark == .pencilName || scene.mark == .pencilHatch) && opacity < 0.80
        let clipCore: Double = scene.mark == .clippedWash ? 0.29 : 0.45
        if pencil && opacity >= 0.24 {
          labels[i] = .pencil
        } else if opacity >= (scene.marginPosition != nil ? clipCore : (scene.clipped ? 0.5 : 0.34)) {
          if scene.depth > 0 && scene.dividedAt == nil && shade > 0.94 { labels[i] = .shadeInk }
          else if scene.depth > 0 && scene.dividedAt == nil && shade < 0.06 { labels[i] = .litInk }
          else { labels[i] = .ink }
        } else if opacity > 0.01 {
          labels[i] = .other
        } else if scene.depth > 0 && shade > 0.6 && labels[i] == .other {
          labels[i] = .paperInShade
        }
        color *= gain
        totals[labels[i].rawValue] += 1
        let grain = 3.3 * noise.gaussian()
        for c in 0..<3 {
          pixels[i * 4 + c] = UInt8(min(255, max(0, color[c] + grain + 1.4 * noise.gaussian())).rounded())
        }
      }
    }
    let photo = scene.jpeg ? RealisticCutoutChecks.jpegRoundTrip(pixels, width: width, height: height, quality: 0.79) : pixels
    let page = TraceBuddyPaperPixels(width: width, height: height) { target, _ in
      for i in photo.indices { target[i] = photo[i] }
      return true
    }!
    let inkLabels: [Label] = [.ink, .litInk, .shadeInk]
    for level in scene.clipped || totals[Label.pencil.rawValue] > 0 ? [0, 1, 2] : [1] {
      guard let picture = page.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()).picture else {
        CutoutChecks.check(false, "\(scene.name): expected drawing at detail \(level)")
        continue
      }
      var kept = [Int](repeating: 0, count: Label.allCases.count)
      var sums = [RGB](repeating: .zero, count: Label.allCases.count)
      picture.pixels.withPixels { bytes in
        for y in 0..<picture.pixels.height {
          for x in 0..<picture.pixels.width where bytes[(y * picture.pixels.width + x) * 4 + 3] == 255 {
            let i = (y + picture.top) * width + x + picture.left
            let c = labels[i].rawValue, k = (y * picture.pixels.width + x) * 4
            kept[c] += 1
            sums[c] += RGB(Double(bytes[k]), Double(bytes[k + 1]), Double(bytes[k + 2]))
          }
        }
      }
      func percent(_ k: Label) -> Double { 100 * Double(kept[k.rawValue]) / Double(max(1, totals[k.rawValue])) }
      let art = 100 * Double(inkLabels.reduce(0) { $0 + kept[$1.rawValue] }) /
        Double(max(1, inkLabels.reduce(0) { $0 + totals[$1.rawValue] }))
      func color(_ k: Label) -> RGB { sums[k.rawValue] / Double(max(1, kept[k.rawValue])) }
      let seam = lab(color(.litInk)) - lab(color(.shadeInk))
      let delta = kept[Label.shadeInk.rawValue] == 0 || kept[Label.litInk.rawValue] == 0 ? 0 : (seam * seam).sum().squareRoot()
      print(String(format: "field %@ level %d: art %.2f%%, shade %.2f%%, rule %.2f%%, seam %.2f, box %dx%d",
                   scene.name, level, art, percent(.paperInShade), percent(.rule), delta, picture.pixels.width, picture.pixels.height))
      CutoutChecks.check(art >= 97, "\(scene.name): keep artwork, including at a soft crop edge")
      if totals[Label.pencil.rawValue] > 0 {
        print(String(format: "pencil %@ level %d: %.2f%%", scene.name, level, percent(.pencil)))
        CutoutChecks.check(percent(.pencil) >= 98, "\(scene.name): keep pencil through the hand shadow")
      }
      if scene.shadowExpectation == .keepAmbiguous {
        CutoutChecks.check(percent(.paperInShade) >= 90, "\(scene.name): keep a patch without independent paper evidence")
      }
      CutoutChecks.check(percent(.rule) <= 5, "\(scene.name): follow the warped rule")
    }
  }
}
