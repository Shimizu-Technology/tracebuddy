import Foundation

enum CutoutSafetyChecks {
  private typealias RGB = SIMD3<Double>

  static func run() {
    darkPages()
    edgePigments()
    randomPages()
  }

  private static func rgba(width: Int, height: Int, _ render: (Int, Int) -> RGB) -> [UInt8] {
    var pixels = [UInt8](repeating: 255, count: width * height * 4)
    for y in 0..<height {
      for x in 0..<width {
        let rgb = render(x, y)
        for c in 0..<3 { pixels[(y * width + x) * 4 + c] = UInt8(min(255, max(0, rgb[c])).rounded()) }
      }
    }
    return pixels
  }

  private static func page(width: Int, height: Int, rgba: [UInt8]) -> TraceBuddyPaperPixels {
    TraceBuddyPaperPixels(width: width, height: height) { bytes, _ in
      for i in rgba.indices { bytes[i] = rgba[i] }
      return true
    }!
  }

  private static func darkPages() {
    let width = 675, height = 900
    for (name, fill) in [("night sky", RGB(45, 46, 65)), ("grey marker", RGB(61, 60, 67))] {
      for capture in 0..<6 {
        var noise = RealisticCutoutChecks.Noise(seed: UInt64(219_031 + capture * 509))
        let pixels = rgba(width: width, height: height) { x, y in
          let moon = hypot(Double(x - 480), Double(y - 162)) < 49 && name == "night sky"
          let motif = hypot(Double(x - 306) / 113, Double(y - 541) / 149) < 1
          let color = moon ? RGB(242, 236, 223) : motif ? RGB(198, 178, 74) : fill
          let grain = noise.gaussian() * Double(3 + capture % 3)
          return color * (1 - Double(y) * 0.07 / Double(height)) + grain
        }
        let photo = capture < 2 ? pixels : RealisticCutoutChecks.jpegRoundTrip(
          pixels, width: width, height: height, quality: 0.68 + Double(capture) * 0.045
        )
        let approved = page(width: width, height: height, rgba: photo)
        for level in 0...2 {
          if case .unavailable(.tooMuch) = approved.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()) {
            continue
          }
          CutoutChecks.check(false, "\(name), capture \(capture), detail \(level): offer the full postcard")
        }
      }
    }
  }

  private static func edgePigments() {
    let width = 460, height = 360
    let centers = [(-19, 180), (479, 180), (230, -19), (230, 379), (-12, -9), (472, -9), (-12, 369), (472, 369)]
    for (position, center) in centers.enumerated() {
      for wash in [false, true] {
        var mask = [Bool](repeating: false, count: width * height)
        var noise = RealisticCutoutChecks.Noise(seed: UInt64(154_559 + position * 769))
        let graph = position.isMultiple(of: 2)
        let stock = graph ? RGB(232, 237, 243) : RGB(214, 197, 228)
        let pixels = rgba(width: width, height: height) { x, y in
          let u = Double(x - center.0), v = Double(y - center.1)
          let radius = hypot(u / 122, v / 104) + 0.025 * sin(u / 9 + v / 17)
          let feather = min(1, max(0, (1 - radius) * 7))
          let gain = wash ? 1 - 0.18 * feather * feather * (3 - 2 * feather) : radius < 1 ? 0.68 : 1
          mask[y * width + x] = radius < (wash ? 0.87 : 0.98)
          let printed = (y + 5) % 22 == 0 || graph && (x + 9) % 21 == 0
          let ruling = printed ? RGB(0.83, 0.87, 0.93) : RGB(repeating: 1)
          let marker = hypot(Double(x - 230), Double(y - 180)) < 33 ? 0.29 : 1
          let lamp = 0.99 - 0.11 * hypot(Double(x - 475) / 540, Double(y + 60) / 480)
          return stock * ruling * gain * marker * lamp + noise.gaussian() * 3.6
        }
        let photo = RealisticCutoutChecks.jpegRoundTrip(pixels, width: width, height: height, quality: 0.79)
        let approved = page(width: width, height: height, rgba: photo)
        let total = mask.count { $0 }
        for level in 0...2 {
          var kept = 0
          if let picture = approved.cutout(sensitivity: level, ticket: TraceBuddyPaperCropTicket()).picture {
            picture.pixels.withPixels { bytes in
              for y in 0..<picture.pixels.height {
                for x in 0..<picture.pixels.width where bytes[(y * picture.pixels.width + x) * 4 + 3] != 0 {
                  if mask[(y + picture.top) * width + x + picture.left] { kept += 1 }
                }
              }
            }
          }
          CutoutChecks.check(100 * kept >= 98 * total, "unfolded \(wash ? "grey wash" : "grey marker"), position \(position), detail \(level): \(kept)/\(total)")
        }
      }
    }
  }

  private static func randomPages() {
    var seed: UInt64 = 0x92_4500_E1
    func random(_ limit: Int) -> Int {
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      return Int((seed >> 32) % UInt64(limit))
    }
    let sizes = [(1, 1), (1, 138), (171, 1), (2, 2), (3, 16), (7, 45), (8, 8), (8, 80), (39, 16), (64, 64)]
    for i in 0..<360 {
      let (width, height) = i < sizes.count * 6 ? sizes[i / 6] : (8 + random(133), 8 + random(121))
      let pattern = i % 6
      let darkTo = random(width + 1)
      let band = 1 + random(15)
      let pixels = rgba(width: width, height: height) { x, y in
        switch pattern {
        case 0: return .zero
        case 1: return RGB(repeating: 255)
        case 2: return RGB(Double(random(256)), Double(random(256)), Double(random(256)))
        case 3: return RGB(repeating: y % band == 0 || y == height - 1 ? 185 : 232)
        case 4: return RGB(repeating: Double((x < darkTo ? 18 : 226) + random(14)))
        default: return RGB(repeating: Double(203 + (x * y) % 22 + random(19)))
        }
      }
      let approved = page(width: width, height: height, rgba: pixels)
      if let cutout = approved.cutout(sensitivity: i / 6 % 3, ticket: TraceBuddyPaperCropTicket()).picture {
        CutoutChecks.check(cutout.left >= 0 && cutout.top >= 0 &&
                           cutout.left + cutout.pixels.width <= width && cutout.top + cutout.pixels.height <= height,
                           "random page \(i) returned bounds outside the input")
      }
    }
    print("Cutout safety: 36 dark-page extractions, 48 edge pigment extractions and 360 random pages")
  }
}
