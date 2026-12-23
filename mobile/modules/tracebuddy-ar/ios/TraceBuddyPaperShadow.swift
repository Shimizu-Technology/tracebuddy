import Foundation

/// A bounded grid of exposed-paper observations. Brighter samples in each
/// cell reduce the influence of pencil, ruling and camera noise.
struct TraceBuddyPaperSamples {
  let side: Int
  private(set) var tiles: [SIMD3<Float>]

  init?(page: TraceBuddyPaperPixels, side: Int) {
    guard let tiles = page.withPixels({ source in
      (0..<(side * side)).map { cell in
        let x = cell % side, y = cell / side
        var samples: [SIMD3<Float>] = []
        defer { wipePaperSamples(&samples) }
        for dy in 0..<6 {
          for dx in 0..<6 {
            let sx = ((12 * x + 2 * dx + 1) * page.width) / (12 * side)
            let sy = ((12 * y + 2 * dy + 1) * page.height) / (12 * side)
            let i = (sy * page.width + sx) * 4
            samples.append(SIMD3(Float(source[i]), Float(source[i + 1]), Float(source[i + 2])))
          }
        }
        samples.sort { $0.sum() < $1.sum() }
        return (samples[24] + samples[25] + samples[26] + samples[27]) / 4
      }
    }) else { return nil }
    self.side = side
    self.tiles = tiles
  }

  mutating func wipe() { wipePaperSamples(&tiles) }

  func at(_ x: Int, _ y: Int) -> SIMD3<Float> { tiles[y * side + x] }

  func reference() -> SIMD3<Float> {
    var bright = tiles.sorted { $0.sum() < $1.sum() }
    defer { wipePaperSamples(&bright) }
    let first = bright.count * 83 / 100, end = bright.count * 94 / 100
    return bright[first..<end].reduce(.zero, +) / Float(end - first)
  }
}

private func wipePaperSamples<T>(_ values: inout [T]) {
  values.withUnsafeMutableBytes { if let base = $0.baseAddress { traceBuddyZero(base, $0.count) } }
}

extension TraceBuddyPaperPixels {
  func hasPaperShadow() -> Bool? {
    let side = 72
    guard min(width, height) >= side * 2 else { return false }
    guard var samples = TraceBuddyPaperSamples(page: self, side: side) else { return nil }
    defer { samples.wipe() }
    let reference = samples.reference()
    let channels = (0..<3).filter { reference[$0] >= 16 }
    guard channels.count >= 2 else { return false }
    let dominant = channels.max { reference[$0] < reference[$1] }!

    // Compare nearby surfaces, so a tint or a broad ramp in the light
    // cannot itself supply evidence. Keep only paper-like brightness steps.
    func drop(_ dark: SIMD3<Float>, _ lit: SIMD3<Float>) -> Float {
      guard lit[dominant] >= reference[dominant] * 0.48 else { return 0 }
      let gain = dark[dominant] / lit[dominant]
      guard gain >= 0.56 && gain < 1 else { return 0 }
      for c in channels where c != dominant {
        if abs(dark[c] - gain * lit[c]) > 1.8 + 0.045 * lit[c] { return 0 }
      }
      return 1 - gain
    }

    // A phone edge has a jump between two locally even surfaces. Check
    // consecutive stations along straight lines in both image axes.
    for horizontal in [true, false] {
      func at(_ a: Int, _ b: Int) -> SIMD3<Float> {
        horizontal ? samples.at(a, b) : samples.at(b, a)
      }
      func hasPenumbra(_ a: Int, _ b: Int, darkSide: Int) -> Bool {
        let length = horizontal ? width : height
        let across = horizontal ? height : width
        let along = (2 * a + 1) * length / (2 * side)
        let position = (b + 1) * across / side
        let radius = max(4, across / side * 3 / 2)
        return withPixels { source in
          func value(_ offset: Int) -> Float {
            let t = min(across - 1, max(0, position + offset * darkSide))
            var sum: Float = 0
            for station in max(0, along - 2)...min(length - 1, along + 2) {
              let i = horizontal ? t * width + station : station * width + t
              sum += Float(source[i * 4 + dominant])
            }
            return sum / Float(min(length - 1, along + 2) - max(0, along - 2) + 1)
          }
          let loss = value(-radius) - value(radius)
          guard loss >= 17 else { return false }
          var last = value(-radius), largestJump: Float = 0
          for i in (-radius + 1)...radius {
            let next = value(i)
            largestJump = max(largestJump, last - next)
            last = next
          }
          return largestJump <= loss * 0.54
        } ?? false
      }
      var steps = [Int8](repeating: 0, count: side * side)
      defer { wipePaperSamples(&steps) }
      for a in 0..<side {
        for b in 3..<(side - 4) {
          let left = at(a, b - 1), right = at(a, b + 2)
          let forward = drop(left, right), backward = drop(right, left)
          let jump = max(forward, backward)
          if jump < 0.18 || jump > 0.32 { continue }
          let before = at(a, b), after = at(a, b + 1)
          if max(drop(before, after), drop(after, before)) < 0.079 { continue }
          let leftSlope = abs((left - at(a, b - 3)).sum()) / max(20, left.sum())
          let rightSlope = abs((right - at(a, b + 4)).sum()) / max(20, right.sum())
          let farLeft = at(a, b - 3), farRight = at(a, b + 4)
          let farJump = max(drop(farLeft, farRight), drop(farRight, farLeft))
          if leftSlope < 0.045 && rightSlope < 0.045 && farJump <= 0.32 {
            steps[a * side + b] = forward > backward ? 1 : -1
          }
        }
      }
      for a in 0..<(side - 22) {
        for b in 9..<(side - 9) where steps[a * side + b - 1...a * side + b + 1].contains(where: { $0 != 0 }) {
          for slope in [-0.36, -0.24, -0.12, 0, 0.12, 0.24, 0.36] {
            var forward = 0, backward = 0
            for d in 0...22 {
              let x = b + Int((slope * Double(d)).rounded())
              let offset = (a + d) * side + x
              if steps[offset - 1...offset + 1].contains(1) { forward += 1 }
              if steps[offset - 1...offset + 1].contains(-1) { backward += 1 }
            }
            guard max(forward, backward) >= 19 else { continue }
            // A straight part of a drawn blob can look like a cast edge.
            // Follow the darker surface to the page edge or to a second,
            // parallel side of the shadow.
            let direction = forward > backward ? -1 : 1
            let nearBorder = direction < 0 ? 2 : side - 3
            var border = 0
            var parallel = [Int](repeating: 0, count: 37)
            defer { wipePaperSamples(&parallel) }
            for d in 0...22 {
              let x = b + Int((slope * Double(d)).rounded())
              let lit = at(a + d, min(side - 1, max(0, x - 3 * direction)))
              if drop(at(a + d, nearBorder), lit) >= 0.13 { border += 1 }
              for distance in 6..<parallel.count {
                let opposite = x + direction * distance
                guard (1..<(side - 1)).contains(opposite) else { break }
                let offset = (a + d) * side + opposite
                if steps[offset - 1...offset + 1].contains(Int8(direction)) { parallel[distance] += 1 }
              }
            }
            if border >= 16 || parallel.contains(where: { $0 >= 15 }) {
              var penumbra = 0
              for d in stride(from: 0, through: 22, by: 2) {
                let x = b + Int((slope * Double(d)).rounded())
                let match = (x - 1...x + 1).first { steps[(a + d) * side + $0] == Int8(-direction) }
                if let match, hasPenumbra(a + d, match, darkSide: direction) { penumbra += 1 }
              }
              if penumbra >= 8 { return true }
            }
          }
        }
      }

      // A finger or diffuse forearm can be narrower than a cast-edge run.
      // The shaded centre must return to the same paper on both flanks.
      var ridges = [UInt8](repeating: 0, count: side * side)
      defer { wipePaperSamples(&ridges) }
      for a in 0..<side {
        for b in 3..<(side - 3) {
          let center = at(a, b)
          for radius in [2, 4, 7, 11, 15] where b >= radius && b + radius < side {
            let left = at(a, b - radius), right = at(a, b + radius)
            let loss = min(drop(center, left), drop(center, right))
            let mismatch = abs((left - right).sum()) / max(left.sum(), right.sum(), 20)
            // A crease has a narrow highlight beside it. A shade ridge
            // has a filled middle and still-dark neighbours.
            // Long flanks also span painted areas. Require a gradual
            // transition there, as in the penumbra of a diffuse arm.
            if radius > 7 {
              let half = radius / 2
              let shoulder = min(drop(at(a, b - half), left), drop(at(a, b + half), right))
              let centerVariation = max(abs(at(a, b - 2)[dominant] - center[dominant]),
                                        abs(at(a, b + 2)[dominant] - center[dominant]))
              if shoulder < 0.045 || shoulder > 0.13 || centerVariation > 0.023 * center[dominant]
                || min(left[dominant], right[dominant]) < 0.84 * reference[dominant] { continue }
            }
            if loss >= 0.15 && loss <= 0.33 && mismatch < 0.07,
               max(drop(at(a, b - 1), (left + right) / 2), drop(at(a, b + 1), (left + right) / 2)) >= 0.09 {
              ridges[a * side + b] = 1
              break
            }
          }
        }
      }
      for a in 0..<(side - 9) {
        for b in 8..<(side - 8) where ridges[a * side + b] != 0 {
          for slope in [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75] {
            var hits = 0
            for d in 0...9 {
              let x = b + Int((slope * Double(d)).rounded())
              let offset = (a + d) * side + x
              if ridges[offset - 1...offset + 1].contains(1) { hits += 1 }
            }
            if hits >= 7 { return true }
          }
        }
      }
      // A diffuse shadow from the edge can recover into lit paper even
      // without a sharp step. Require clear paper on both sides along that
      // edge, plus a lit plateau further into the page. A room-light ramp,
      // a corner wash and a cast shadow that covers the whole edge fail it.
      for reversed in [true, false] {
        func inward(_ a: Int, _ b: Int) -> SIMD3<Float> {
          let across = reversed ? side - 1 - b : b
          var upperPaper = at(a, across)
          // A nearby bright paper tile can fill a hole cut into this
          // profile by a stroke or ruling, while keeping the inward ramp.
          for along in max(0, a - 3)...min(side - 1, a + 3) {
            let tile = at(along, across)
            if tile.sum() > upperPaper.sum() { upperPaper = tile }
          }
          return upperPaper
        }
        func deficit(_ a: Int) -> Float {
          let inner = inward(a, 22)
          let farther = inward(a, 30)
          guard abs(inner[dominant] - farther[dominant]) <= 0.03 * max(inner[dominant], farther[dominant]) else { return 0 }
          let lit = (inner + farther) / 2
          let loss = drop((inward(a, 1) + inward(a, 2) + inward(a, 3)) / 3, lit)
          let slope = drop(inward(a, 4), inward(a, 12))
          return slope > 0.035 && slope < 0.22 ? loss : 0
        }
        let edge = (0..<side).map { deficit($0) }
        let dim = edge.indices.filter { edge[$0] >= 0.115 }
        if let first = dim.first, let last = dim.last, first >= 6, last < side - 6, dim.count >= 13,
           dim.count * 3 >= (last - first + 1) * 2,
           edge[..<first].prefix(6).allSatisfy({ $0 < 0.055 }),
           edge[(last + 1)...].suffix(6).allSatisfy({ $0 < 0.055 }) {
          return true
        }
      }
    }
    return false
  }
}
