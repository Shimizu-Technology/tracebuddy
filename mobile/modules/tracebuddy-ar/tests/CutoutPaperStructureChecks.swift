import Foundation

enum CutoutPaperStructureChecks {
  private static let width = 768, height = 548
  private typealias RGB = SIMD3<Double>

  static func run() {
    wash(occupation: 0.43, stock: RGB(224, 239, 246), seed: 61984)
    wash(occupation: 0.51, stock: RGB(241, 226, 217), seed: 412031)
    wash(occupation: 0.58, stock: RGB(236, 237, 221), seed: 28893)
    for angle in [0.0, 3, -12, 17, 31, 45, -53] { fold(angle: angle, soft: false) }
    for angle in [-9.0, 23, 52] { fold(angle: angle, soft: true) }
    palePigments()
    pencilAndFibers()
  }

  private static func extract(_ image: [UInt8]) -> (rgba: [UInt8], width: Int, height: Int)? {
    let pixels = TraceBuddyPaperPixels(width: width, height: height) { out, _ in
      for i in image.indices { out[i] = image[i] }
      return true
    }!
    guard let result = pixels.cutout(sensitivity: 1, ticket: TraceBuddyPaperCropTicket()).picture else { return nil }
    var rgba = [UInt8](repeating: 0, count: image.count)
    result.pixels.withPixels { bytes in
      for y in 0..<result.pixels.height {
        for x in 0..<result.pixels.width {
          let target = ((result.top + y) * width + result.left + x) * 4
          let source = (y * result.pixels.width + x) * 4
          for c in 0..<4 { rgba[target + c] = bytes[source + c] }
        }
      }
    }
    return (rgba, result.pixels.width, result.pixels.height)
  }

  private static func store(_ color: RGB, at i: Int, in photo: inout [UInt8], noise: inout RealisticCutoutChecks.Noise) {
    let luminance = 3.8 * noise.gaussian()
    for c in 0..<3 {
      let sample = color[c] + luminance + 1.4 * noise.gaussian()
      photo[i * 4 + c] = UInt8(min(255, max(0, sample)).rounded())
    }
  }

  private static func wash(occupation: Double, stock: RGB, seed: UInt64) {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var interior = [Bool](repeating: false, count: width * height)
    var noise = RealisticCutoutChecks.Noise(seed: seed)
    let pigment = RGB(106, 133, 203)
    for y in 0..<height {
      for x in 0..<width {
        let dx = Double(x - 390), dy = Double(y - 268) - dx * 0.13
        let shape = hypot(dx / 169, 2 * dy / (Double(height) * occupation))
        let boundary = 1 + 0.042 * cos(9 * atan2(dy, dx))
        let color = shape < boundary ? stock * pigment / 255 : stock
        let i = y * width + x
        interior[i] = shape < 0.87
        store(color, at: i, in: &rgba, noise: &noise)
      }
    }

    let name = "wash \(Int(occupation * 100))%, seed \(seed)"
    guard let result = extract(rgba) else { CutoutChecks.check(false, "\(name): missing cutout"); return }
    var input = [Double](), output = [Double]()
    var interiorCount = 0, opaque = 0
    for x in 0..<width {
      var source: Double = 0, cut: Double = 0
      var count = 0
      for y in 0..<height where interior[y * width + x] {
        let i = (y * width + x) * 4
        source += Double(rgba[i + 1])
        cut += Double(result.rgba[i + 1])
        count += 1
        interiorCount += 1
        if result.rgba[i + 3] == 255 { opaque += 1 }
      }
      if count >= 50 {
        input.append(source / Double(count))
        output.append(cut / Double(count))
      }
    }
    func jump(_ values: [Double]) -> Double {
      zip(values, values.dropFirst()).map { abs($0 - $1) }.max() ?? .infinity
    }
    let a = jump(input), b = jump(output)
    print(String(format: "%@: column jump input %.2f, cutout %.2f, retained %.2f%%",
                 name, a, b, 100 * Double(opaque) / Double(interiorCount)))
    CutoutChecks.check(opaque * 100 >= interiorCount * 98, "\(name): keeps the uniform interior")
    CutoutChecks.check(b <= a, "\(name): reconstruction creates stripes inside the wash")
  }

  private static func fold(angle: Double, soft: Bool) {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var labels = [UInt8](repeating: 0, count: width * height)
    var noise = RealisticCutoutChecks.Noise(seed: UInt64(280_000 + Int(angle * 527)))
    let theta = angle * .pi / 180
    let stock = angle < 0 ? RGB(232, 237, 222) : RGB(241, 228, 205)
    for y in 0..<height {
      for x in 0..<width {
        let dx = Double(x - 357), dy = Double(y - 255)
        let d = dx * cos(theta) + dy * sin(theta)
        // Physical shape is an asymmetric, smoothly curved falloff. Tests
        // include a fine crease and cases with illumination alone.
        let shadow = d >= 0 ? (soft ? 0.091 : 0.14) * exp(-pow(d / 13, 2)) : 0
        let crease = soft ? 0 : 0.16 * exp(-pow(d / 1.35, 2))
        let grain = 1.2 * sin(Double(x) * 0.35 + Double(y) * 0.24)
        var color = stock * (0.98 - 0.09 * Double(y) / Double(height)) + grain
        let track = abs(dy - 23 * sin(dx / 32))
        let stroke = abs(dx) < 112 && track < 2.0
        let smallPencil = abs(dx) < 86 && abs(dy - 45 - 9 * sin(dx / 12)) < 1.45
        let label: UInt8
        if stroke {
          color *= RGB(0.22, 0.44, 0.51)
          label = abs(d) < 20 ? 2 : 1
        } else if smallPencil {
          color *= 0.85
          label = 3
        } else {
          label = abs(d) <= 18 ? 4 : 0
        }
        let i = y * width + x
        labels[i] = label
        store(color * (1 - shadow - crease), at: i, in: &rgba, noise: &noise)
      }
    }

    let name = "fold \(angle)° \(soft ? "soft" : "crease")"
    guard let result = extract(rgba) else { CutoutChecks.check(false, "\(name): missing art"); return }
    var total = [Int](repeating: 0, count: 5), kept = total
    for i in labels.indices {
      total[Int(labels[i])] += 1
      if result.rgba[i * 4 + 3] == 255 { kept[Int(labels[i])] += 1 }
    }
    func percent(_ label: Int) -> Double { 100 * Double(kept[label]) / Double(total[label]) }
    print(String(format: "%@: fold %.2f%%, paper %.2f%%, crossing %.2f%%, pencil %.2f%%, box %dx%d",
                 name, percent(4), percent(0), percent(2), percent(3), result.width, result.height))
    CutoutChecks.check(percent(4) <= 6, "\(name): fold left in cutout")
    CutoutChecks.check(percent(2) >= 98 && percent(1) >= 98, "\(name): fold correction erases crossing ink")
    CutoutChecks.check(percent(3) >= 95, "\(name): thin pencil lost")
    CutoutChecks.check(result.width < 280 && result.height < 140, "\(name): fold or specks inflate the box")
  }

  private static func palePigments() {
    let stock = RGB(229, 233, 211)
    let pigments = [RGB(163, 197, 225), RGB(112, 163, 208), RGB(55, 107, 186), RGB(244, 235, 162)]
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var noise = RealisticCutoutChecks.Noise(seed: 987_481)
    for y in 0..<height {
      for x in 0..<width {
        let k = (x - 42) / 180
        let inFill = x >= 42 && x < 720 && (200..<333).contains(y) && (x - 42) % 180 < 138
        let light = 1 - Double(y) * 0.16 / Double(height) - Double(x) * 0.08 / Double(width)
        let color = inFill ? stock * pigments[k] / 255 : stock
        store(color * light, at: y * width + x, in: &rgba, noise: &noise)
      }
    }
    guard let result = extract(rgba) else { CutoutChecks.check(false, "pale pigments: no cutout"); return }
    var greens: [Double] = []
    for (k, pigment) in pigments.enumerated() {
      var mean = RGB.zero, kept = 0
      let left = 63 + k * 180
      for y in 221..<311 {
        for x in left..<(left + 96) {
          let i = (y * width + x) * 4
          if result.rgba[i + 3] == 255 {
            mean += RGB(Double(result.rgba[i]), Double(result.rgba[i + 1]), Double(result.rgba[i + 2]))
            kept += 1
          }
        }
      }
      mean /= Double(max(1, kept))
      greens.append(mean.y)
      let delta = mean - pigment
      let maxChannelError = max(abs(delta.x), abs(delta.y), abs(delta.z))
      print(String(format: "pale pigment %d: green %.2f, largest mean channel error %.2f levels", k, mean.y, maxChannelError))
      CutoutChecks.check(kept >= 8400 && maxChannelError <= 4, "pale pigment \(k): opacity and colour preserved")
    }
    CutoutChecks.check(greens[0] > greens[1] && greens[1] > greens[2],
                       "the same pigment stays lighter when applied more lightly")
  }

  private static func pencilAndFibers() {
    var noise = RealisticCutoutChecks.Noise(seed: 985_272)
    var fibers = [Bool](repeating: false, count: width * height)
    for _ in 0..<155 {
      let x = noise.next() * Double(width - 1), y = noise.next() * Double(height - 1)
      let angle = noise.next() * 2 * .pi
      let length = 7 + noise.next() * 16
      for d in 0...Int(length * 2) {
        let xx = Int((x + cos(angle) * Double(d) / 2).rounded())
        let yy = Int((y + sin(angle) * Double(d) / 2).rounded())
        if (0..<width).contains(xx), (0..<height).contains(yy) { fibers[yy * width + xx] = true }
      }
    }
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    var pencil = [Bool](repeating: false, count: width * height)
    for y in 0..<height {
      for x in 0..<width {
        let i = y * width + x
        let nameY = 410 + 14 * sin(Double(x) / 9) + 3 * sin(Double(x) / 2.9)
        pencil[i] = (405..<665).contains(x) && abs(Double(y) - nameY) <= 1.15
        var color = RGB(230, 219, 184)
        if hypot(Double(x - 160), Double(y - 172)) < 58 {
          color *= RGB(0.26, 0.41, 0.49)
        } else if pencil[i] {
          color *= 0.86 + 0.035 * sin(Double(x) / 6)
        } else if fibers[i] {
          color *= RGB(0.96, 0.95, 0.94)
        }
        store(color, at: i, in: &rgba, noise: &noise)
      }
    }
    guard let result = extract(rgba) else { CutoutChecks.check(false, "pencil on fibrous paper: no cutout"); return }
    var names = 0, letters = 0, paperFibers = 0, keptFibers = 0
    for i in pencil.indices {
      let opaque = result.rgba[i * 4 + 3] == 255
      if pencil[i] {
        names += 1
        if opaque { letters += 1 }
      } else if fibers[i] && hypot(Double(i % width - 160), Double(i / width - 172)) > 61 {
        paperFibers += 1
        if opaque { keptFibers += 1 }
      }
    }
    print(String(format: "remote pencil %.2f%%, isolated fibers %.2f%%, box %dx%d",
                 100 * Double(letters) / Double(names), 100 * Double(keptFibers) / Double(paperFibers),
                 result.width, result.height))
    CutoutChecks.check(letters * 100 >= names * 95, "keeps a thin name away from the main drawing")
    CutoutChecks.check(keptFibers * 5 <= paperFibers && result.height * 4 < height * 3,
                       "isolated paper fibers do not establish the cutout bounds")
  }
}
