import Foundation

extension TraceBuddyPaperPixels {
  /// Looks at exposed paper on the rectified crop. Upper-quartile samples
  /// suppress thin strokes and ruling. A prompt needs coherent, roughly
  /// neutral attenuation across several cells and a graduated penumbra.
  func hasPaperShadow() -> Bool? {
    let side = 36
    guard min(width, height) >= side * 2 else { return false }
    guard let tiles = withPixels({ source in
      (0..<(side * side)).map { cell in
        let x = cell % side, y = cell / side
        var samples: [SIMD3<Float>] = []
        for dy in 0..<6 {
          for dx in 0..<6 {
            let sx = ((12 * x + 2 * dx + 1) * width) / (12 * side)
            let sy = ((12 * y + 2 * dy + 1) * height) / (12 * side)
            let i = (sy * width + sx) * 4
            samples.append(SIMD3(Float(source[i]), Float(source[i + 1]), Float(source[i + 2])))
          }
        }
        samples.sort { $0.sum() < $1.sum() }
        return (samples[24] + samples[25] + samples[26] + samples[27]) / 4
      }
    }) else { return nil }
    let bright = tiles.sorted { $0.sum() < $1.sum() }
    let reference = bright[(side * side * 85 / 100)..<(side * side * 95 / 100)].reduce(.zero, +) / Float(side * side * 95 / 100 - side * side * 85 / 100)
    let channels = (0..<3).filter { reference[$0] >= 35 }
    guard !channels.isEmpty else { return false }
    let ratios = tiles.map { tile -> Float in
      let gains = channels.map { tile[$0] / reference[$0] }
      let low = gains.min() ?? 0, high = gains.max() ?? 0
      let gain = gains.reduce(0, +) / Float(gains.count)
      // A very dark fill (such as a painted night sky) can have a long,
      // neutral boundary. Typical household shadows leave more paper signal.
      return high - low < 0.15 && gain >= 0.52 ? gain : 1
    }
    func at(_ x: Int, _ y: Int) -> Float { ratios[y * side + x] }
    var dim = 0, transition = 0, deep = 0, gradual = 0
    var borders = [Int](repeating: 0, count: 4)
    var edges = [Bool](repeating: false, count: ratios.count)
    for y in 1..<(side - 1) {
      for x in 1..<(side - 1) {
        let middle = at(x, y)
        let left = at(x - 1, y), right = at(x + 1, y)
        let above = at(x, y - 1), below = at(x, y + 1)
        let neighbours = [left, right, above, below]
        let low = neighbours.min() ?? middle, high = neighbours.max() ?? middle
        if middle < 0.87 && neighbours.filter({ $0 < 0.91 }).count >= 2 {
          dim += 1
          if x == 1 { borders[0] += 1 }
          if x == side - 2 { borders[1] += 1 }
          if y == 1 { borders[2] += 1 }
          if y == side - 2 { borders[3] += 1 }
        }
        if middle < 0.77 && high < 0.85 { deep += 1 }
        if middle >= 0.63 && middle <= 0.94,
           high - middle >= 0.022, middle - low >= 0.022, high - low < 0.30 {
          transition += 1
          edges[y * side + x] = true
        }
        let slope = max(abs(left - right), abs(above - below))
        if middle < 0.92 && slope >= 0.018 && slope <= 0.12 && middle > low && middle < high { gradual += 1 }
      }
    }
    // A clipped pale wash can darken a long edge but reach only a few
    // cells into the sheet. A daylight gradient can be broad without the
    // depth of strong lamp falloff.
    let edge = borders.max() ?? 0
    let softEdge = dim >= 27 && transition >= 12 && (deep >= 5 || dim >= 4 * edge)
    let sharpEdge = edge >= 8 && deep >= 30 && gradual <= max(45, deep / 2)
    let falloff = deep >= max(48, dim / 7) && gradual >= 90
    if edge >= 5 && (softEdge || falloff) { return true }
    if sharpEdge && (borders.count { $0 >= 5 } >= 2 || straightPaperTransition(ratios, side: side)) { return true }

    // A cast finger can be separated from the hand by a gap. It has a long,
    // narrow dim interior and a penumbra, even if it misses the edge.
    var mask = ratios.map { $0 < 0.86 }
    for seed in mask.indices where mask[seed] {
      var queue = [seed]
      mask[seed] = false
      var next = 0, minX = side, minY = side, maxX = 0, maxY = 0, penumbra = 0
      while next < queue.count {
        let i = queue[next]
        next += 1
        let x = i % side, y = i / side
        minX = min(minX, x)
        minY = min(minY, y)
        maxX = max(maxX, x)
        maxY = max(maxY, y)
        if edges[i] { penumbra += 1 }
        for (dx, dy) in [(0, -1), (0, 1), (-1, 0), (1, 0)] {
          let xx = x + dx, yy = y + dy
          guard (0..<side).contains(xx), (0..<side).contains(yy), mask[yy * side + xx] else { continue }
          mask[yy * side + xx] = false
          queue.append(yy * side + xx)
        }
      }
      let w = maxX - minX + 1, h = maxY - minY + 1
      let span = max(w, h), across = min(w, h)
      if (9...90).contains(queue.count) && across >= 2 && (2 * across...4 * across).contains(span)
        && penumbra >= 6 { return true }
    }
    return false
  }

  /// A sharp cast edge should carry the same lit-to-dim step along a
  /// straight segment. A clipped grey oval can have the same attenuation,
  /// but its boundary turns across the sample grid.
  private func straightPaperTransition(_ values: [Float], side: Int) -> Bool {
    for horizontal in [true, false] {
      func gain(_ along: Int, _ across: Int) -> Float {
        values[horizontal ? across * side + along : along * side + across]
      }
      for start in 0..<(side - 17) {
        for center in 6..<(side - 6) {
          for slope in [-0.3, -0.15, 0, 0.15, 0.3] {
            var forward = 0, backward = 0
            for d in 0...17 {
              let coordinate = center + Int((slope * Double(d)).rounded())
              let a = gain(start + d, coordinate - 1)
              let b = gain(start + d, coordinate + 1)
              if a < 0.89 && b - a >= 0.14 { forward += 1 }
              if b < 0.89 && a - b >= 0.14 { backward += 1 }
            }
            if max(forward, backward) >= 17 { return true }
          }
        }
      }
    }
    return false
  }
}
