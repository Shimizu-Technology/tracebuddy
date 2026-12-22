import Foundation

enum CutoutIlluminationChecks {
  private static let width = 780, height = 600
  private typealias RGB = SIMD3<Double>

  private enum Edge { case left, right, top, bottom }
  private enum Mark { case block, crayon, wash, band, greyBand, zigzag, hatching }
  private enum Label: Int, CaseIterable { case other, paperInShade, rule, ink, litInk, shadeInk }

  private struct Scene {
    var name: String
    var seed: UInt64
    var stock: RGB
    var mark: Mark = .block
    var shadeFrom: Edge = .left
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
    if scene.clipped {
      let distance: Double
      let color: RGB
      switch scene.mark {
      case .band, .greyBand:
        distance = 82 + 0.07 * x - y
        color = scene.mark == .band ? RGB(32, 30, 35) : RGB(147, 147, 147)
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
        let shade = 1 - smooth(0.5 + (p - edge) / (2 * scene.shadowWidth))
        let gain = one - RGB(1.02, 1.00, 0.93) * (scene.depth * shade)
        var color = scene.stock * (0.978 - fx * 0.000033 + fy * 0.000038) + 1.45 * cos(fx / 54 + fy / 47)

        let gy = (fy - 8 - slope * fx - scene.bow * sin(fx / Double(width) * .pi)) /
          (1 + scene.keystone * (fx / Double(width) - 0.5))
        let gx = (fx - 6 + slope * fy - scene.bow * sin(fy / Double(height) * .pi)) /
          (1 - scene.keystone * (fy / Double(height) - 0.5))
        let row = abs(gy - (gy / 28).rounded() * 28)
        let column = abs(gx - (gx / 19).rounded() * 19)
        let line = scene.graph ? min(row, column) : row
        if (scene.ruled || scene.graph) && line < 1.9 {
          color *= one - RGB(0.15, 0.10, 0.045) * smooth((1.9 - line) / 0.95)
          if line < 0.95 { labels[i] = .rule }
        }

        let (pigment, opacity) = pigments(scene, x: fx, y: fy)
        color *= one - opacity * (one - pigment / 255)
        if opacity >= (scene.clipped ? 0.5 : 0.34) {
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
    for level in scene.clipped ? [0, 1, 2] : [1] {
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
      CutoutChecks.check(percent(.paperInShade) <= 4, "\(scene.name): remove shadowed paper even across an art band")
      CutoutChecks.check(percent(.rule) <= 5, "\(scene.name): follow the warped rule")
      CutoutChecks.check(delta <= 5, "\(scene.name): lit and shaded pigment must agree in colour")
    }
  }
}
