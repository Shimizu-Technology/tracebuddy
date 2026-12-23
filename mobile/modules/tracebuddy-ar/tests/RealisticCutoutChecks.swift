import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Seeded camera-like fixtures from the #245 review harness. Draw in linear
/// steps, vary the illumination, then add noise, sharpening or JPEG artifacts.
enum RealisticCutoutChecks {
  private static let W = 900, H = 650
  private enum L: UInt8, CaseIterable {
    case paper, marker, pencilLinked, pencilFaint, crayonRed, crayonYellow
    case dots, pencilDots, whiteCentre, openInside, notebook, pencilMedium
    case shadedPaper, shadedInside, shadedRule
  }

  struct Noise {
    var seed: UInt64 = 0x1234567
    mutating func next() -> Double {
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      return Double(seed >> 11) / Double(1 << 53)
    }
    mutating func gaussian() -> Double {
      let u = max(1e-9, next()), v = next()
      return sqrt(-2 * log(u)) * cos(2 * .pi * v)
    }
  }
  private static func valueNoise(_ cell: Int, noise: inout Noise) -> [Double] {
    let gw = W / cell + 2, gh = H / cell + 2
    let grid = (0..<(gw * gh)).map { _ in noise.next() * 2 - 1 }
    var out = [Double](repeating: 0, count: W * H)
    for y in 0..<H { for x in 0..<W {
      let fx = Double(x) / Double(cell), fy = Double(y) / Double(cell)
      let ix = Int(fx), iy = Int(fy), tx = fx - Double(ix), ty = fy - Double(iy)
      let a = grid[iy * gw + ix], b = grid[iy * gw + ix + 1], c = grid[(iy + 1) * gw + ix], d = grid[(iy + 1) * gw + ix + 1]
      out[y * W + x] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty
    } }
    return out
  }
  private static func smooth(_ e0: Double, _ e1: Double, _ x: Double) -> Double { let t = min(1, max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }

  private struct Scene { var name: String; var shadow = false; var warm = false; var notebook = false }

  private static func render(_ s: Scene, texture: Double, jitter: Double) -> (rgb: [Double], label: [UInt8]) {
    var noise = Noise()
    let fine = valueNoise(2, noise: &noise), mid = valueNoise(9, noise: &noise), big = valueNoise(60, noise: &noise)
    let streak = valueNoise(3, noise: &noise), streak2 = valueNoise(5, noise: &noise), breaks = valueNoise(7, noise: &noise)
    var rgb = [Double](repeating: 0, count: W * H * 3)
    var label = [UInt8](repeating: 0, count: W * H)
    for y in 0..<H { for x in 0..<W {
      let i = y * W + x
      // Off-white paper with fibre texture.
      let tex = texture * (4 * fine[i] + 3 * mid[i] + 2 * big[i])
      var c = [238 + tex, 233 + tex, 221 + tex]
      func ink(_ color: [Double], _ opacity: Double) { for k in 0..<3 { c[k] *= 1 - opacity * (1 - color[k] / 255) } }
      if s.notebook {
        if (y - 20) % 30 < 2 && y > 40 { ink([140, 175, 225], 0.55); label[i] = L.notebook.rawValue }
        if abs(x - 95) < 2 { ink([225, 110, 125], 0.6); label[i] = L.notebook.rawValue }
      }
      let fx = Double(x), fy = Double(y)
      // Fish: closed black marker ellipse with a white centre and an eye.
      let e = sqrt(pow((fx - 300) / 150, 2) + pow((fy - 260) / 90, 2))
      let ringT = 3.5 / 110
      if abs(e - 1) < ringT { ink([35, 35, 45], 0.95); label[i] = L.marker.rawValue }
      else if e < 1 - ringT - 0.03 {
        if hypot(fx - 400, fy - 240) < 8 { ink([35, 35, 45], 0.95); label[i] = L.marker.rawValue }
        else if label[i] == 0 || label[i] == L.notebook.rawValue { label[i] = L.whiteCentre.rawValue }
      }
      // Pencil fins linked to the marker outline (faint, broken).
      let finD = abs((fy - 170) - 0.6 * (fx - 260))
      if fx > 260 && fx < 330 && finD < 1.2 { let o = 0.16 * (0.6 + 0.4 * breaks[i]); ink([85, 85, 92], o); label[i] = L.pencilLinked.rawValue }
      // Open C in marker with a 26 px gap on the right.
      let r = hypot(fx - 690, fy - 200), ang = atan2(fy - 200, fx - 690)
      if abs(r - 70) < 3, abs(ang) > 0.2 { ink([30, 60, 160], 0.9); label[i] = L.marker.rawValue }
      else if r < 64 && label[i] != L.notebook.rawValue { label[i] = L.openInside.rawValue }
      // Uneven red crayon fill (paper shows through the tooth).
      if fx > 120 && fx < 300 && fy > 420 && fy < 560 {
        let cover = smooth(-0.35, 0.25, streak[i] * 0.6 + streak2[i] * 0.4)
        ink([215, 70, 40], 0.85 * (0.15 + 0.85 * cover)); label[i] = L.crayonRed.rawValue
      }
      // Uneven yellow crayon (low luminance contrast).
      if hypot(fx - 470, fy - 490) < 70 {
        let cover = smooth(-0.35, 0.25, streak[i] * 0.6 + streak2[i] * 0.4)
        ink([245, 215, 60], 0.8 * (0.15 + 0.85 * cover)); label[i] = L.crayonYellow.rawValue
      }
      // Faint HB sun (isolated): circle + rays, contrast ~15-20.
      let sr = hypot(fx - 690, fy - 480), sa = atan2(fy - 480, fx - 690)
      let ray = sr > 50 && sr < 85 && abs(sin(4 * sa)) < 0.03
      if abs(sr - 35) < 1.1 || ray { ink([85, 85, 92], 0.11 * (0.7 + 0.3 * breaks[i])); label[i] = L.pencilFaint.rawValue }
      // Medium HB squiggle (isolated), contrast ~30.
      if fx > 560 && fx < 860 && abs(fy - (600 + 12 * sin(fx / 15))) < 1.2 { ink([85, 85, 92], 0.2 * (0.7 + 0.3 * breaks[i])); label[i] = L.pencilMedium.rawValue }
      // Disconnected marker dots and pencil dots (bubbles).
      for k in 0..<6 where hypot(fx - Double(500 + 22 * k), fy - Double(150 - 14 * k)) < 3.5 { ink([35, 35, 45], 0.95); label[i] = L.dots.rawValue }
      for k in 0..<5 where hypot(fx - Double(520 + 20 * k), fy - Double(330 + 9 * k)) < 2.2 { ink([85, 85, 92], 0.25); label[i] = L.pencilDots.rawValue }
      // Lighting.
      var light = [1.0, 1.0, 1.0]
      if s.warm {
        let t = fx / Double(W)
        light = [1.0 - 0.10 * t, 0.94 - 0.06 * t, 0.80 + 0.06 * t].map { $0 * (1 - 0.22 * fy / Double(H) - 0.12 * t) }
      }
      if s.shadow {
        // Soft hand/phone shadow over the top-right corner, slightly blue.
        let d = (fx - 560) + (260 - fy) * 0.9
        let sh = smooth(-50, 70, d)
        light = zip(light, [0.56, 0.58, 0.66]).map { $0 * (1 - sh + sh * $1) }
        if sh > 0 {
          switch L(rawValue: label[i]) {
          case .paper: label[i] = L.shadedPaper.rawValue
          case .openInside: label[i] = L.shadedInside.rawValue
          case .notebook: label[i] = L.shadedRule.rawValue
          default: break
          }
        }
      }
      for k in 0..<3 { rgb[i * 3 + k] = min(255, max(0, c[k] * light[k] + jitter * noise.gaussian())) }
    } }
    return (rgb, label)
  }

  private static func cgImage(_ rgba: [UInt8], width: Int, height: Int) -> CGImage {
    let data = CFDataCreate(nil, rgba, rgba.count)!
    return CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                   bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue), provider: CGDataProvider(data: data)!,
                   decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
  }
  static func jpegRoundTrip(_ rgba: [UInt8], width: Int = W, height: Int = H, quality: Double = 0.72) -> [UInt8] {
    codecRoundTrip(rgba, width: width, height: height, codec: .jpeg, quality: quality)
  }

  static func codecRoundTrip(_ rgba: [UInt8], width: Int, height: Int, codec: UTType, quality: Double) -> [UInt8] {
    let out = NSMutableData()
    let dest = CGImageDestinationCreateWithData(out, codec.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, cgImage(rgba, width: width, height: height), [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    precondition(CGImageDestinationFinalize(dest))
    let src = CGImageSourceCreateWithData(out, nil)!
    let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    var back = [UInt8](repeating: 0, count: width * height * 4)
    let ctx = CGContext(data: &back, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: width, height: height))
    return back
  }

  private enum CameraEffect: CaseIterable { case clean, sharpened, jpeg }

  static func run() {
    let scenes = [Scene(name: "plain"), Scene(name: "shadow", shadow: true), Scene(name: "warm", warm: true),
                  Scene(name: "notebook", notebook: true), Scene(name: "combined", shadow: true, warm: true, notebook: true)]
    for effect in CameraEffect.allCases {
      for scene in scenes {
        let (rgb, labels) = render(scene, texture: effect == .jpeg ? 1 : 0.6, jitter: effect == .jpeg ? 2.5 : 1.5)
        let photo = photographed(rgb, effect: effect)
        let page = TraceBuddyPaperPixels(width: W, height: H) { out, _ in
          for i in photo.indices { out[i] = photo[i] }
          return true
        }!
        let markTypes: [L] = [.marker, .pencilLinked, .crayonRed, .crayonYellow, .dots, .pencilDots, .whiteCentre]
        let counts = markTypes.map { kind in labels.count(where: { $0 == kind.rawValue }) }
        let paper = labels.count(where: { $0 == L.paper.rawValue })
        let insideC = labels.count(where: { $0 == L.openInside.rawValue })
        let rules = labels.count(where: { $0 == L.notebook.rawValue })
        let nearMarks = nearInk(labels)
        for level in 0...2 {
          let name = "\(effect) \(scene.name), detail \(level)"
          guard let result = page.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()).picture else {
            CutoutChecks.check(false, "\(name): extraction should return a cutout")
            return
          }
          var kept = [Int](repeating: 0, count: L.allCases.count)
          result.pixels.withPixels { pixels in
            for y in 0..<result.pixels.height {
              for x in 0..<result.pixels.width where pixels[(y * result.pixels.width + x) * 4 + 3] == 255 {
                let i = (y + result.top) * W + x + result.left
                let label = Int(labels[i])
                if label != Int(L.paper.rawValue) || !nearMarks[i] { kept[label] += 1 }
              }
            }
          }
          let paperPercent = 100 * Double(kept[Int(L.paper.rawValue)]) / Double(paper)
          let limit = scene.name == "combined" || level != 1 ? 5.0 : 2.0
          CutoutChecks.check(paperPercent <= limit, "\(name): kept \(paperPercent)% of blank paper")
          CutoutChecks.check(kept[Int(L.openInside.rawValue)] * 20 <= insideC, "\(name): the C must stay open")
          CutoutChecks.check(kept[Int(L.notebook.rawValue)] * 50 <= rules, "\(name): notebook rules must drop")
          if level == 1 {
            for (kind, total) in zip(markTypes, counts) {
              CutoutChecks.check(kept[Int(kind.rawValue)] * 100 >= total * 95, "\(name): <95% retained for \(kind)")
            }
            // The centre of the open C and its right exit are clear after a
            // transparent path to the exterior is found, including JPEG halos.
            for x in 690...768 {
              switch L(rawValue: labels[200 * W + x]) {
              case .shadedInside, .shadedPaper, .shadedRule: continue
              default: checkClear(result, x: x, y: 200, name: name)
              }
            }
          }
        }
      }
    }
    print("Realistic clean, sharpened and JPEG paper cutouts meet mark and background limits")
  }

  private static func photographed(_ rgb: [Double], effect: CameraEffect) -> [UInt8] {
    var rgba = [UInt8](repeating: 255, count: W * H * 4)
    for y in 0..<H {
      for x in 0..<W {
        let i = y * W + x
        for c in 0..<3 {
          let value = rgb[i * 3 + c]
          var developed = value
          if effect == .sharpened && x > 0 && x < W - 1 && y > 0 && y < H - 1 {
            var blur = 0.0
            for dy in -1...1 {
              for dx in -1...1 { blur += rgb[((y + dy) * W + x + dx) * 3 + c] }
            }
            developed = min(255, max(0, value + 0.8 * (value - blur / 9)))
          }
          rgba[i * 4 + c] = UInt8(developed.rounded())
        }
      }
    }
    return effect == .jpeg ? jpegRoundTrip(rgba) : rgba
  }

  private static func nearInk(_ labels: [UInt8]) -> [Bool] {
    let exempt: Set<UInt8> = [L.paper, .whiteCentre, .openInside, .notebook, .shadedPaper, .shadedInside, .shadedRule]
      .reduce(into: []) { $0.insert($1.rawValue) }
    var near = [Bool](repeating: false, count: W * H)
    for y in 0..<H {
      for x in 0..<W where !exempt.contains(labels[y * W + x]) {
        for row in max(0, y - 3)...min(H - 1, y + 3) {
          for col in max(0, x - 3)...min(W - 1, x + 3) { near[row * W + col] = true }
        }
      }
    }
    return near
  }

  private static func checkClear(_ result: TraceBuddyCutout, x: Int, y: Int, name: String) {
    let localX = x - result.left, localY = y - result.top
    guard (0..<result.pixels.width).contains(localX), (0..<result.pixels.height).contains(localY) else { return }
    CutoutChecks.check(result.pixels.withPixels { $0[(localY * result.pixels.width + localX) * 4 + 3] } == 0,
                       "\(name): stray ink seals the C's exit at x=\(x)")
  }
}
