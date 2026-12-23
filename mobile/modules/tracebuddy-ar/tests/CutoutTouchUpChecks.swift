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
    let scenes = ["plain", "ruled", "marker", "wash", "clipped-grey", "mild-light", "night sky",
                  "arm", "fingers", "phone", "head", "lamp", "finger island"]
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
                let head = exp(-pow((u + 0.12) / 0.56, 2) - pow((v - 0.12) / 0.62, 2))
                let lamp = min(1, pow(hypot(u, v) / 1.2, 1.8))
                let shade: Double
                switch scene {
                case "arm": shade = 0.29 * arm
                case "fingers": shade = 0.28 * max(fingers, ramp((v - 0.88) / 0.10))
                case "phone": shade = 0.25 * ramp((u + 0.13 * v - 0.72) / 0.022)
                case "finger island":
                  let distance = hypot((u - 0.60) / 0.073, (v - 0.55) / 0.22)
                  shade = 0.28 * ramp((1 - distance) / 0.43)
                case "head": shade = 0.45 * head
                case "lamp": shade = 0.50 * lamp
                default: shade = 0.10 * lamp
                }
                var color = stock * (1 - shade)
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
    let positives = scenes[7...].reduce(0) { $0 + prompts[$1, default: 0] }
    let falsePositives = scenes[..<7].reduce(0) { $0 + prompts[$1, default: 0] }
    print("Shadow prompts by scene (15 each): \(scenes.map { "\($0) \(prompts[$0, default: 0])" }.joined(separator: ", "))")
    print("Shadow detection: \(positives)/90 true positives, \(falsePositives)/105 false positives")
    CutoutChecks.check(positives >= 80 && falsePositives <= 4, "detect home shadows without repeated prompts for art")
    for scene in scenes[7...] {
      CutoutChecks.check(prompts[scene, default: 0] >= 11, "detect the \(scene) shadow")
    }
  }

  @MainActor
  static func edits() {
    let page = TraceBuddyPaperPixels(width: 360, height: 360) { out, row in
      for y in 0..<360 {
        for x in 0..<360 {
          let bold = (42..<95).contains(x) && (73..<121).contains(y)
          let faint = (240..<307).contains(x) && (266..<268).contains(y)
          let delta = bold ? 68 : faint ? 6 : 0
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
    CutoutChecks.check(pixel(edited, 253, 258).3 == 0, "manual recovery leaves uniform paper transparent")
    CutoutChecks.check(pixel(edited, 302, 266) == CutoutChecks.pixel(page, x: 302, y: 266), "photo keep preserves even ambiguous pixels")
    CutoutChecks.check(edited.pixels.postcardPNG() != nil, "the reviewed bitmap can be encoded")
    job.ticket.cancel()
    if case .unavailable(.failed) = TraceBuddyCutoutTouchUp.render(job, edits: regions) {} else {
      CutoutChecks.check(false, "a cancelled worker cannot make an edit")
    }
  }
}
