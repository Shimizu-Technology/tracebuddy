import Foundation

enum CutoutTouchUpChecks {
  typealias Ticket = TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>
  typealias Edit = TraceBuddyCutoutTouchUp.Edit

  static func fragmentClusters() {
    let size = 20, grid = CutoutGrid(width: 20, height: 20)
    var mass = [Int](repeating: 0, count: size * size)
    let star = (0..<6).map { ($0 + 2) * size + $0 + 2 }
    let paper = [16, 17, 36, 37, 56, 57, 71, 73, 75, 77, 79, 270, 291, 312, 333, 354]
    for tile in star { mass[tile] = 53 }
    for tile in paper { mass[tile] = 9 }
    var anchors = [UInt8](repeating: 0, count: mass.count)
    var queue: [Int] = []
    let ticket = Ticket()
    CutoutChecks.check(grid.anchorFragmentClusters(mass, minimumTileMass: 9, minimumMass: 250,
      anchors: &anchors, queue: &queue, ticket: ticket), "fragment grouping completes")
    CutoutChecks.check(anchors.indices.filter { anchors[$0] != 0 } == star,
                       "diagonally connected crayon fragments anchor while sparse or low-mass paper does not")
    ticket.cancel()
    CutoutChecks.check(!grid.anchorFragmentClusters(mass, minimumTileMass: 9, minimumMass: 250,
      anchors: &anchors, queue: &queue, ticket: ticket), "fragment grouping observes cancellation")
  }

  static func shadows() {
    let stocks: [SIMD3<Double>] = [
      SIMD3(246, 243, 238), SIMD3(233, 218, 173), SIMD3(210, 76, 55),
      SIMD3(86, 157, 192), SIMD3(161, 185, 117),
    ]
    let controls = ["plain", "ruled", "marker", "wash", "clipped-grey", "mild-light", "night sky",
                    "lamp 10", "lamp 20", "lamp 35", "window 10", "window 30", "window 35", "crease", "corner wash"]
    let shadows = ["arm", "fingers", "phone", "head", "finger island"]
    let scenes = controls + shadows
    func ramp(_ x: Double) -> Double { min(1, max(0, x)) }
    var prompts: [String: Int] = [:]
    for (index, stock) in stocks.enumerated() {
      for sigma in [0.0, 3, 6] {
        for scene in scenes {
          let page = TraceBuddyPaperPixels(width: 360, height: 480) { out, row in
            for y in 0..<480 {
              for x in 0..<360 {
                let u = Double(x) / 360, v = Double(y) / 480
                let arm = ramp((v - 0.23 - 0.30 * u) / 0.065) * ramp((0.53 + 0.30 * u - v) / 0.065)
                var fingers = 0.0
                for center: Double in [0.27, 0.40, 0.53, 0.66] {
                  let across = ramp((0.052 - abs(u - center)) / 0.035)
                  let along = ramp((v - 0.51 - 0.22 * center) / 0.15)
                  fingers = max(fingers, across * along)
                }
                let head = exp(-pow((u - 0.48) / 0.27, 2) - pow((v + 0.03) / 0.22, 2))
                let lamp = min(1, pow(hypot(u, v) / 1.2, 1.8))
                let shade: Double
                switch scene {
                case "arm": shade = 0.29 * arm
                case "fingers": shade = 0.28 * max(fingers, ramp((v - 0.88) / 0.10))
                case "phone": shade = 0.25 * ramp((u + 0.13 * v - 0.72) / 0.022)
                case "finger island":
                  let distance = hypot((u - 0.60) / 0.073, (v - 0.55) / 0.22)
                  shade = 0.28 * ramp((1 - distance) / 0.43)
                case "head": shade = 0.25 * head
                case "lamp 10": shade = 0.10 * lamp
                case "lamp 20": shade = 0.20 * lamp
                case "lamp 35": shade = 0.35 * lamp
                case "window 10": shade = 0.10 * pow(1 - u, 2)
                case "window 30": shade = 0.30 * pow(1 - u, 2)
                case "window 35": shade = 0.35 * pow(1 - u, 2)
                case "crease": shade = 0.16 * ramp(1 - abs(v - 0.53 - 0.1 * u) / 0.021)
                case "corner wash":
                  shade = 0.24 * ramp((1 - hypot((u - 0.88) / 0.36, (v - 0.90) / 0.26)) / 0.22)
                default: shade = 0.10 * lamp
                }
                var color = stock * (1 - shade)
                if scene.hasPrefix("lamp ") { color *= SIMD3(1, 0.84, 0.66) }
                if scene.hasPrefix("window ") { color *= SIMD3(0.85, 0.95, 1) }
                if scene == "ruled" && (x % 19 == 0 || y % 23 == 0) { color *= SIMD3(0.82, 0.89, 0.93) }
                if scene == "marker" || scene == "arm" || scene == "fingers" {
                  if hypot((u - 0.35) / 0.19, (v - 0.42) / 0.13) < 1 { color *= SIMD3(0.20, 0.70, 0.41) }
                }
                if scene == "wash" {
                  let pigment = 0.50 * exp(-pow((u - 0.47) / 0.25, 2) - pow((v - 0.50) / 0.28, 2))
                  color *= SIMD3(1 - pigment, 1 - pigment, 1 - pigment)
                }
                if scene == "clipped-grey" && hypot((u - 0.96) / 0.35, (v - 0.50) / 0.20) < 1 { color *= 0.67 }
                if scene == "night sky" && v < 0.23 { color *= 0.27 }
                let noise = (Double((x &* 71 ^ y &* 113 ^ index &* 17) % 23) / 11 - 1) * sigma
                for c in 0..<3 { out[y * row + x * 4 + c] = UInt8(min(255, max(0, color[c] + noise))) }
                out[y * row + x * 4 + 3] = 255
              }
            }
            return true
          }!
          if page.hasPaperShadow() == true { prompts[scene, default: 0] += 1 }
        }
      }
    }
    let positives = shadows.reduce(0) { $0 + prompts[$1, default: 0] }
    let falsePositives = controls.reduce(0) { $0 + prompts[$1, default: 0] }
    print("Shadow prompts by scene (15 each): \(scenes.map { "\($0) \(prompts[$0, default: 0])" }.joined(separator: ", "))")
    print("Shadow detection: \(positives)/75 true positives, \(falsePositives)/225 false positives")
    CutoutChecks.check(positives >= 55 && falsePositives <= 4, "detect home shadows without repeated prompts for art")
    for scene in shadows {
      CutoutChecks.check(prompts[scene, default: 0] >= 11, "detect the \(scene) shadow")
    }
  }

  static func connectedPaper() {
    let width = 360, height = 360
    func swatch(_ x: Int, _ y: Int) -> (Int, Int, Int) {
      if (80..<225).contains(x), (140..<145).contains(y) { return (98, 100, 101) }
      if (121..<145).contains(x), (150..<185).contains(y) { return (100, 166, 177) }
      let inside = min(x - 57, 299 - x, y - 85, 264 - y)
      if inside >= 0 {
        let value = 242 - min(67, 13 * (inside + 1))
        return (value, value + 1, value - 1)
      }
      return (242, 243, 242)
    }
    func image(base: Bool) -> TraceBuddyPaperPixels {
      TraceBuddyPaperPixels(width: width, height: height) { out, row in
        for y in 0..<height {
          for x in 0..<width {
            let (r, g, b) = swatch(x, y)
            if base && r == 242 { continue }
            let at = y * row + x * 4
            out[at] = UInt8(r)
            out[at + 1] = UInt8(g)
            out[at + 2] = UInt8(b)
            out[at + 3] = 255
          }
        }
        return true
      }!
    }
    let page = image(base: false)
    let base = image(base: true)
    var edits = [Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.editCount)
    edits[4 * 12 + 5] = .paper
    let job = TraceBuddyCutoutEditJob(page: page, base: base, origin: .zero, recovery: page, ticket: Ticket())
    func alpha(_ pic: TraceBuddyCutout, _ x: Int, _ y: Int) -> UInt8 {
      let col = x - pic.left, row = y - pic.top
      if min(col, row) < 0 || col >= pic.pixels.width || row >= pic.pixels.height { return 0 }
      return CutoutChecks.pixel(pic.pixels, x: col, y: row).3
    }
    let cleaned = TraceBuddyCutoutTouchUp.render(job, edits: edits).picture!
    CutoutChecks.check(alpha(cleaned, 210, 190) == 0 && alpha(cleaned, 280, 220) == 0,
      "a single pick follows connected paper beyond the selected square")
    CutoutChecks.check(alpha(cleaned, 205, 142) == 255 && alpha(cleaned, 132, 175) == 255,
      "connected paper removal preserves pencil and wash across the same shade")
    let exactPixel = CutoutChecks.pixel(cleaned.pixels, x: 132 - cleaned.left, y: 175 - cleaned.top)
    CutoutChecks.check(exactPixel == CutoutChecks.pixel(base, x: 132, y: 175), "the wash keeps its exact colour")
    edits[TraceBuddyCutoutTouchUp.count + 14 * 36 + 20] = .remove
    let refined = TraceBuddyCutoutTouchUp.render(job, edits: edits).picture!
    CutoutChecks.check(alpha(refined, 205, 142) == 0 && alpha(refined, 215, 142) == 255,
      "a fine edit changes only its one-third square")
    edits = [Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.editCount)
    edits[6 * 12 + 6] = .photo
    edits[TraceBuddyCutoutTouchUp.count + 19 * 36 + 19] = .paper
    edits[TraceBuddyCutoutTouchUp.count + 19 * 36 + 20] = .photo
    let mixed = TraceBuddyCutoutTouchUp.render(job, edits: edits).picture!
    CutoutChecks.check(alpha(mixed, 195, 195) == 0 && alpha(mixed, 205, 195) == 255,
      "fine shade clears coarse photo pixels and respects fine photo restoration")
  }

  static func flatGreyShapes() {
    let width = 420, height = 540
    for shape in 0..<3 {
      func painted(_ x: Int, _ y: Int) -> Bool {
        switch shape {
        case 0: return (48..<203).contains(x) && (68..<215).contains(y)
        case 1: return (68..<238).contains(y) && abs(x - 127) * 2 < y - 68
        default: return x < 232 && (134..<224).contains(y)
        }
      }
      func image(base: Bool) -> TraceBuddyPaperPixels {
        TraceBuddyPaperPixels(width: width, height: height) { out, row in
          for y in 0..<height {
            for x in 0..<width {
              let phone = min(64, max(0, (x + y / 11 - 303) * 9))
              let ink = painted(x, y)
              if base && !ink && phone == 0 { continue }
              let value = UInt8(ink ? 178 : 242 - phone)
              let at = y * row + x * 4
              out[at] = value
              out[at + 1] = value
              out[at + 2] = value
              out[at + 3] = 255
            }
          }
          return true
        }!
      }
      let page = image(base: false), base = image(base: true)
      CutoutChecks.check(page.hasPaperShadow() == true, "the phone on the other side triggers a prompt")
      let job = TraceBuddyCutoutEditJob(page: page, base: base, origin: .zero, recovery: page, ticket: Ticket())
      var shade = TraceBuddyCutoutTouchUp.paperShade(job, base: base)!
      defer { shade.wipe() }
      var picks = [Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.count)
      picks[4 * 12 + 3] = .paper
      CutoutChecks.check(!shade.mask(for: picks).contains(1), "a flat grey rectangle, triangle or band supplies no local shade boundary")
      picks[4 * 12 + 3] = .automatic
      picks[4 * 12 + 10] = .paper
      let phone = shade.mask(for: picks)
      CutoutChecks.check(phone[190 * width + 364] == 1, "a shade pick still clears the actual phone shadow")
      CutoutChecks.check(!phone.indices.contains(where: { phone[$0] != 0 && painted($0 % width, $0 / width) }),
        "removing the shadow does not remove the separate grey artwork")
    }
  }

  static func shadeSafetyAndRuling() {
    let w = 420, h = 540
    let grid = CutoutGrid(width: w, height: h)
    func painted(_ x: Int, _ y: Int) -> Bool {
      let px = Float(x - 278), py = Float(y - 220)
      return (px * px / (65 * 65) + py * py / (48 * 48)) < 1
    }
    func graphite(_ x: Int, _ y: Int) -> Bool {
      (101..<246).contains(x) && abs(y - 283 - (x % 25) / 3) <= 1
    }
    func wash(_ x: Int, _ y: Int) -> Bool {
      let px = Float(x - 109), py = Float(y - 336)
      return (px * px / (64 * 64) + py * py / (32 * 32)) < 1
    }
    for graph in [false, true] {
      for shadow in [false, true] {
        let stock: SIMD3<Float> = graph ? SIMD3(235, 238, 238) : SIMD3(228, 210, 180)
        func image(base: Bool) -> TraceBuddyPaperPixels {
          TraceBuddyPaperPixels(width: w, height: h) { out, row in
            for y in 0..<h {
              for x in 0..<w {
                let shade = shadow && (76..<260).contains(x) && (116..<410).contains(y)
                let ink = painted(x, y), pencil = graphite(x, y), blue = wash(x, y)
                if base && !shade && !ink && !pencil && !blue { continue }
                var rgb = stock
                if ink { rgb = SIMD3(151, 153, 155) }
                if blue { rgb = rgb * 0.82 + SIMD3(123, 157, 198) * 0.18 }
                if pencil { rgb *= 0.76 }
                if shade {
                  let inside = min(x - 76, 259 - x, y - 116, 409 - y)
                  rgb *= 1 - min(0.28, 0.055 * Float(inside + 1))
                }
                if graph && (y % 11 <= 1 || x % 11 <= 1) { rgb *= SIMD3(0.84, 0.87, 0.92) }
                let at = y * row + x * 4
                for c in 0..<3 { out[at + c] = UInt8(rgb[c].rounded()) }
                out[at + 3] = 255
              }
            }
            return true
          }!
        }
        let page = image(base: false), base = image(base: true)
        let job = TraceBuddyCutoutEditJob(page: page, base: base, origin: .zero, recovery: page, ticket: Ticket())
        var field = TraceBuddyCutoutTouchUp.paperShade(job, base: base)!
        defer { field.wipe() }
        var picks = [Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.editCount)
        for index in 0..<TraceBuddyCutoutTouchUp.count {
          picks[index] = .paper
          let mask = field.mask(for: picks)
          for y in 0..<h {
            for x in 0..<w where mask[grid.index(x, y)] != 0 {
              CutoutChecks.check(!painted(x, y) && !graphite(x, y) && !wash(x, y),
                "a shade pick preserves the grey fill, graphite and wash")
            }
          }
          picks[index] = .automatic
        }
        if shadow {
          picks[5 * 12 + 4] = .paper
          let mask = field.mask(for: picks)
          CutoutChecks.check(mask[grid.index(113, 253)] == 1 && mask[grid.index(216, 264)] == 1,
            "shade crosses the paper and printed tracks with one pick")
          if graph {
            CutoutChecks.check(mask[grid.index(110, 253)] == 1, "a printed intersection belongs to the same shade")
          }
          picks[5 * 12 + 4] = .automatic
          picks[TraceBuddyCutoutTouchUp.count + 16 * 36 + 13] = .paper
          let fine = field.mask(for: picks)
          CutoutChecks.check(fine[grid.index(160, 243)] == 1 && fine[grid.index(216, 351)] == 0,
            "a fine shade pick stays in its local neighbourhood")
        }
      }
    }
  }

  @MainActor
  static func edits() {
    let page = TraceBuddyPaperPixels(width: 360, height: 360) { out, row in
      for y in 0..<360 {
        for x in 0..<360 {
          let bold = (42..<95).contains(x) && (73..<121).contains(y)
          let faint = (240..<307).contains(x) && (266..<268).contains(y)
          let fringe = (240..<307).contains(x) && (y == 265 || y == 268)
          let delta = bold ? 68 : faint ? 6 : fringe ? 1 : 0
          let i = y * row + x * 4
          out[i] = UInt8(196 - delta)
          out[i + 1] = UInt8(52 - delta / 2)
          out[i + 2] = UInt8(48 - delta / 2)
          out[i + 3] = 255
        }
      }
      return true
    }!
    let automatic = Ticket(), options = Ticket()
    let base = page.cutout(sensitivity: 0, ticket: automatic, recovery: options).picture!
    let withoutRecovery = page.cutout(sensitivity: 0, ticket: Ticket()).picture!
    CutoutChecks.check(base.left == withoutRecovery.left && base.top == withoutRecovery.top
      && base.pixels.postcardPNG() == withoutRecovery.pixels.postcardPNG(), "manual recovery leaves automatic preview bytes unchanged")
    let recovery = options.take()!
    CutoutChecks.check(base.left + base.pixels.width < 240, "the faint stroke is outside the automatic cutout")
    let job = TraceBuddyCutoutEditJob(page: page, base: base.pixels,
                                    origin: CGPoint(x: base.left, y: base.top), recovery: recovery, ticket: Ticket())
    var regions = [Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.count)
    func region(_ x: Int, _ y: Int) -> Int { (y / 30) * 12 + x / 30 }
    func pixel(_ image: TraceBuddyCutout, _ x: Int, _ y: Int) -> CutoutChecks.Pixel {
      let col = x - image.left, row = y - image.top
      guard (0..<image.pixels.width).contains(col), (0..<image.pixels.height).contains(row) else { return (0, 0, 0, 0) }
      return CutoutChecks.pixel(image.pixels, x: col, y: row)
    }
    regions[region(60, 100)] = .remove
    regions[region(252, 266)] = .keep
    regions[region(280, 266)] = .keep
    regions[region(302, 266)] = .photo
    let edited = TraceBuddyCutoutTouchUp.render(job, edits: regions).picture!
    CutoutChecks.check(pixel(edited, 65, 104).3 == 0, "remove masks the selected region")
    CutoutChecks.check(pixel(edited, 55, 104) == pixel(base, 55, 104), "remove preserves all other pixels")
    CutoutChecks.check(pixel(edited, 252, 266).3 > 165 && pixel(edited, 280, 266).3 > 165, "keep lifts faint strokes outside initial bounds")
    CutoutChecks.check(pixel(edited, 252, 265).3 > 0 && pixel(edited, 280, 268).3 > 0,
      "keep restores the continuous faint fringe with its stroke")
    CutoutChecks.check(pixel(edited, 253, 258).3 == 0, "manual recovery leaves uniform paper transparent")
    CutoutChecks.check(pixel(edited, 302, 266) == CutoutChecks.pixel(page, x: 302, y: 266), "photo keep preserves even ambiguous pixels")
    CutoutChecks.check(edited.pixels.postcardPNG() != nil, "the reviewed bitmap can be encoded")
    job.ticket.cancel()
    if case .unavailable(.failed) = TraceBuddyCutoutTouchUp.render(job, edits: regions) {} else {
      CutoutChecks.check(false, "a cancelled worker cannot make an edit")
    }
  }
}
