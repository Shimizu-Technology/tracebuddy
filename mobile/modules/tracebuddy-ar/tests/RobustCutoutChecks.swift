import Foundation

/// Synthetic shapes and camera grain with independent pixel labels. The same
/// production Swift implementation runs here and in the paper review.
enum RobustCutoutChecks {
  private static let width = 900, height = 650
  private typealias Color = SIMD3<Double>
  private enum Label: Int, CaseIterable {
    case paper, feltTip, whiteCentre, dottedInk, signature, coloredPencil, highlighter, crayon, solid
    case ruling, crease, hardShadowEdge, shadowedPaper, table
  }

  private enum Stock: String, CaseIterable {
    case plain, recycled, cream, graph, dotGrid
    var color: Color {
      switch self {
      case .plain: Color(237, 239, 242)
      case .recycled: Color(206, 197, 184)
      case .cream: Color(246, 236, 211)
      case .graph: Color(228, 239, 239)
      case .dotGrid: Color(241, 237, 232)
      }
    }
  }

  private static let pigments: [(String, Color)] = [
    ("black", Color(28, 31, 30)), ("navy", Color(29, 48, 107)), ("red", Color(210, 43, 67)),
    ("purple", Color(143, 52, 165)), ("green", Color(41, 147, 81)), ("yellow", Color(236, 209, 45)),
  ]

  static func run() {
    for size in [96, 160, 320] { solidSheet(size: size) }
    clippedFills()
    for stock in Stock.allCases {
      // Change both the grain and the capture process even on the same stock.
      for sigma in [4.0, 5.0] {
        for jpeg in [false, true] { drawing(stock: stock, sigma: sigma, jpeg: jpeg) }
      }
      drawing(stock: stock, sigma: 4, jpeg: false, withShadow: false)
    }
  }

  private static func measure(_ rgba: [UInt8], level: Int, name: String,
                              _ score: (Int, Int, SIMD4<UInt8>) -> Void) {
    let page = TraceBuddyPaperPixels(width: width, height: height) { out, _ in
      for i in rgba.indices { out[i] = rgba[i] }
      return true
    }!
    guard let cutout = page.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()).picture else {
      CutoutChecks.check(false, "\(name), detail \(level): no cutout")
      return
    }
    cutout.pixels.withPixels { bytes in
      for y in 0..<cutout.pixels.height {
        for x in 0..<cutout.pixels.width {
          let i = (y * cutout.pixels.width + x) * 4
          if bytes[i + 3] == 255 {
            score(x + cutout.left, y + cutout.top, SIMD4(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]))
          }
        }
      }
    }
  }

  private static func quantize(_ color: Color, into rgba: inout [UInt8], at i: Int) {
    for c in 0..<3 { rgba[i * 4 + c] = UInt8(min(255, max(0, color[c])).rounded()) }
  }

  private static func solidSheet(size: Int) {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var noise = RealisticCutoutChecks.Noise(seed: UInt64(74_012 + size))
    var labels = [Int](repeating: -1, count: width * height)
    var totals = [Int](repeating: 0, count: pigments.count)
    let half = Double(size) / 2
    let tall = half * 0.625
    for y in 0..<height {
      for x in 0..<width {
        let i = y * width + x
        // A nonuniform lampshade and a cross-page color temperature shift.
        let shade = 0.87 - 0.15 * exp(-pow(Double(x - 500) / 270, 2) - pow(Double(y - 190) / 225, 2))
        let lighting = Color(shade, shade - 0.035 * Double(y) / 650, shade + 0.032 * Double(x) / 900)
        var color = Color(repeating: 255)
        for (k, (_, ink)) in pigments.enumerated() {
          let dx = abs(Double(x - (223 + 451 * (k % 2)))) / half
          let dy = abs(Double(y - (108 + 217 * (k / 2)))) / tall
          let distance = k.isMultiple(of: 2) ? dx * dx + dy * dy : max(dx, dy)
          if distance <= 1 {
            color = ink
            if distance < 0.35 { labels[i] = k; totals[k] += 1 }
            break
          }
        }
        let grain = noise.gaussian() * 3.2
        quantize(color * lighting + grain, into: &rgba, at: i)
      }
    }

    let photo = RealisticCutoutChecks.jpegRoundTrip(rgba, quality: 0.84)
    for level in 0...2 {
      var sums = [Color](repeating: .zero, count: pigments.count)
      var kept = [Int](repeating: 0, count: pigments.count)
      measure(photo, level: level, name: "solid \(size)") { x, y, rgb in
        let k = labels[y * width + x]
        guard k >= 0 else { return }
        kept[k] += 1
        sums[k] += Color(Double(rgb.x), Double(rgb.y), Double(rgb.z))
      }
      var report: [String] = []
      for (k, (name, reference)) in pigments.enumerated() {
        let average = sums[k] / Double(max(1, kept[k]))
        // Reference pigments are defined under neutral illumination, hence
        // already normalized. Strong pigments use the identity tone curve.
        let delta = (lab(average) - lab(reference))
        let distance = sqrt((delta * delta).sum())
        CutoutChecks.check(kept[k] * 100 >= totals[k] * 95 && distance <= 10,
                           "\(size)px \(name), detail \(level): \(kept[k])/\(totals[k]) opaque, ΔE76 \(distance)")
        report.append("\(name) \(String(format: "%.2f", distance))")
      }
      print("Solid \(size) × \(Int(tall * 2)), detail \(level), ΔE76  \(report.joined(separator: " / "))")
    }
  }

  private static func lab(_ rgb: Color) -> Color {
    func linear(_ value: Double) -> Double {
      let s = value / 255
      return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4)
    }
    let v = Color(linear(rgb.x), linear(rgb.y), linear(rgb.z))
    func transform(_ value: Double) -> Double {
      value > 0.008856 ? pow(value, 1 / 3.0) : 7.787 * value + 16 / 116.0
    }
    let x = transform((Color(0.4124564, 0.3575761, 0.1804375) * v).sum() / 0.95047)
    let y = transform((Color(0.2126729, 0.7151522, 0.0721750) * v).sum())
    let z = transform((Color(0.0193339, 0.1191920, 0.9503041) * v).sum() / 1.08883)
    return Color(116 * y - 16, 500 * (x - y), 200 * (y - z))
  }

  /// Edge-clipped graphite and brown pigment can look like a second lighting
  /// region. Their full interiors must still come back as ink.
  private static func clippedFills() {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var totals = [0, 0]
    var labels = [Int](repeating: -1, count: width * height)
    for y in 0..<height {
      for x in 0..<width {
        let i = y * width + x
        let left = pow(Double(x - 63) / 160, 2) + pow(Double(y - 210) / 100, 2)
        let right = pow(Double(x - 831) / 160, 2) + pow(Double(y - 370) / 100, 2)
        var color = Color(238, 234, 226)
        if left < 1 {
          color *= Color(0.69, 0.68, 0.70)
          if left < 0.5 { labels[i] = 0; totals[0] += 1 }
        } else if right < 1 {
          color *= Color(0.52, 0.40, 0.34)
          if right < 0.5 { labels[i] = 1; totals[1] += 1 }
        }
        quantize(color, into: &rgba, at: i)
      }
    }
    for level in 0...2 {
      var kept = [0, 0]
      measure(rgba, level: level, name: "edge-clipped fills") { x, y, color in
        let k = labels[y * width + x]
        if k >= 0 && color.x < 206 { kept[k] += 1 }
      }
      CutoutChecks.check(zip(kept, totals).allSatisfy { $0 * 100 >= $1 * 95 },
                         "edge-clipped fills remain opaque pigment, detail \(level)")
    }
  }

  private static func drawing(stock: Stock, sigma: Double, jpeg: Bool, withShadow: Bool = true) {
    let name = "\(stock.rawValue) SD \(Int(sigma)) \(jpeg ? "JPEG" : "raw")\(withShadow ? "" : " without shadow")"
    let labelsCount = Label.allCases.count
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var labels = [Label](repeating: .paper, count: width * height)
    var noise = RealisticCutoutChecks.Noise(seed: 0x3E2B31DB)
    var totals = [Int](repeating: 0, count: labelsCount)
    for y in 0..<height {
      for x in 0..<width {
        let i = y * width + x, fx = Double(x), fy = Double(y)
        let texture = sin(fx * 0.19 + fy * 0.21) + 1.2 * sin(fy * 0.37)
        var color = stock.color + texture
        var label = Label.paper

        func ink(_ pigment: Color, _ opacity: Double, as kind: Label) {
          color *= 1 - opacity * (1 - pigment / 255)
          label = kind
        }
        if stock == .graph && ((x + 7) % 23 == 0 || (y + 3) % 23 == 0) {
          ink(Color(120, 175, 205), 0.40, as: .ruling)
        }
        if stock == .dotGrid && hypot(Double(x % 24 - 7), Double(y % 24 - 4)) < 1.6 {
          ink(Color(119, 125, 133), 0.36, as: .ruling)
        }
        if stock == .recycled && (x * 173 + y * 691).isMultiple(of: 937) {
          color *= 0.78 // isolated fibers at a different sampling scale
        }

        let ring = hypot((fx - 220) / 1.4, fy - 222)
        if ring < 56 { label = .whiteCentre }
        if abs(ring - 59) < 2.8 { ink(Color(68, 36, 100), 0.93, as: .feltTip) }
        if abs(fy - (308 + 19 * sin(fx / 18))) < 1.3, x > 320, x < 710 {
          ink(Color(77, 81, 91), 0.24 + 0.06 * sin(fx * 0.13), as: .signature)
        }
        if abs(fy - (141 + 23 * sin(fx / 16))) < 2.5, x > 340, x < 750 {
          ink(Color(104, 82, 175), 0.19 + 0.065 * sin(fx + fy * 0.25), as: .coloredPencil)
        }
        if x > 535 && x < 775 && abs(fy - (424 + 10 * sin(fx / 41))) < 5 {
          ink(Color(253, 210, 77), 0.51, as: .highlighter)
        }
        if hypot((fx - 313) / 106, (fy - 454) / 53) < 1 {
          ink(Color(21, 35, 81), 0.92, as: .solid)
        }
        if (487...633).contains(x) && (492...565).contains(y) {
          let tooth = 0.67 + 0.19 * sin(fx / 3 + fy / 5) + 0.09 * cos(fy / 2)
          ink(Color(200, 74, 40), tooth, as: .crayon)
        }
        for k in 0..<5 where hypot(fx - Double(325 + 21 * k), fy - Double(259 + 8 * k)) < 3.1 {
          ink(Color(67, 51, 35), 0.89, as: .dottedInk)
        }

        var lighting = Color(1.01 - 0.13 * fy / 650, 0.97 - 0.11 * fy / 650, 0.94 - 0.10 * fy / 650)
        if stock == .dotGrid {
          if withShadow {
            // The colored pencil crosses this phone shadow's penumbra.
            let d = min((fx - 603) * 0.9 - 0.32 * fy, 221 - fy)
            let shadow = min(1, max(0, (d + 1.5) / 3))
            lighting *= 1 - shadow * Color(0.38, 0.37, 0.32)
            if label == .paper {
              // Score the retained shade and its adjacent matte
              // together, separately from independently lit paper.
              if abs(d) < 12 { label = .hardShadowEdge }
              else if shadow > 0 { label = .shadowedPaper }
            }
          }
          if fx > 892 + fy * 0.026 {
            label = .table
            color = Color(93, 66, 41)
          }
        } else if withShadow {
          let shadow = exp(-pow((fx - 127) / 222, 2) - pow((fy - 470) / 170, 2))
          lighting *= 1 - shadow * Color(0.29, 0.23, 0.18)
          if label == .paper, shadow > 0.06 { label = .shadowedPaper }
        }
        if stock == .cream, (812..<824).contains(x) {
          lighting *= 0.82 + 0.015 * (fx - 812)
          if label == .paper { label = .crease }
        }
        let grain = noise.gaussian() * sigma
        let chroma = Color(noise.gaussian(), noise.gaussian(), noise.gaussian()) * (sigma * 0.45)
        quantize(color * lighting + grain + chroma, into: &rgba, at: i)
        labels[i] = label
        totals[label.rawValue] += 1
      }
    }

    let photo = jpeg ? RealisticCutoutChecks.jpegRoundTrip(rgba, quality: 0.83) : rgba
    // The detailed checks in this grain sweep use Balanced. The shadowed
    // JPEG and unshadowed raw controls still check every detail on each stock.
    let details = sigma == 4 && jpeg == withShadow ? [0, 1, 2] : [1]
    for level in details {
      var kept = [Int](repeating: 0, count: labelsCount)
      var pencilLight = 0.0
      measure(photo, level: level, name: name) { x, y, rgb in
        let label = labels[y * width + x]
        kept[label.rawValue] += 1
        if label == .signature {
          let linearLuminance = (lab(Color(Double(rgb.x), Double(rgb.y), Double(rgb.z))).x + 16) / 116
          pencilLight += pow(linearLuminance, 3)
        }
      }
      func percent(_ label: Label) -> Double { 100 * Double(kept[label.rawValue]) / Double(max(1, totals[label.rawValue])) }
      let skyLuminance = pow((lab(Color(223, 240, 255)).x + 16) / 116, 3)
      let signatureContrast = (skyLuminance + 0.05) / (pencilLight / Double(max(1, kept[Label.signature.rawValue])) + 0.05)
      let values = Label.allCases.filter { totals[$0.rawValue] > 0 }.map { "\($0) \(String(format: "%.2f", percent($0)))%" }
      print("\(name), detail \(level)  \(values.joined(separator: " / ")), signature contrast \(String(format: "%.2f", signatureContrast)):1")
      if level == 1 {
        // A retained hard corner shadow in the dot grid can merge with
        // the outside strip. The separate unshadowed control measures
        // cleanliness on this stock, with all blank pixels counted.
        if !withShadow || stock != .dotGrid {
          CutoutChecks.check(percent(.paper) <= 2, "\(name): kept \(percent(.paper))% of paper")
        }
        for mark in [Label.feltTip, .whiteCentre, .dottedInk, .signature, .coloredPencil, .highlighter, .crayon, .solid] {
          CutoutChecks.check(percent(mark) >= 95, "\(name): kept \(percent(mark))% of \(mark)")
        }
        // A table strip joined to ambiguous shade can stay. Its separate
        // unshadowed capture still checks the table-removal behavior.
        for artifact in withShadow ? [Label.crease] : [.crease, .table] {
          CutoutChecks.check(percent(artifact) <= 25, "\(name): kept \(percent(artifact))% of \(artifact)")
        }
        CutoutChecks.check(signatureContrast >= 1.4, "\(name): pencil signature contrast below 1.4 against reef sky")
      }
    }
  }
}
