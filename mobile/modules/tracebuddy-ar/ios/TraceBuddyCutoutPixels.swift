import Foundation

struct TraceBuddyCutout {
  let pixels: TraceBuddyPaperPixels
  let left: Int
  let top: Int
}

enum TraceBuddyCutoutExtraction {
  case ready(TraceBuddyCutout)
  case unavailable(TraceBuddyCutoutIssue)

  var picture: TraceBuddyCutout? {
    if case .ready(let picture) = self { return picture }
    return nil
  }
}

extension TraceBuddyPaperPixels {
  /// Classify only the approved crop. A local paper estimate follows lighting,
  /// while spatial support separates ink from isolated sensor and JPEG noise.
  func cutout(sensitivity: Int, ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> TraceBuddyCutoutExtraction {
    guard (0...2).contains(sensitivity), !ticket.isCancelled else { return .unavailable(.failed) }
    let count = width * height
    let image = CutoutGrid(width: width, height: height)
    let step = max(6, min(width, height) / 48)
    var rgb = [SIMD3<Float>](repeating: .zero, count: count)
    var paper = rgb
    var evidence = rgb
    var candidate = [UInt8](repeating: 0, count: count)
    var ink = candidate
    var rulePenalty = candidate
    var paperSample = candidate
    defer {
      cutoutWipe(&rgb)
      cutoutWipe(&paper)
      cutoutWipe(&evidence)
      cutoutWipe(&candidate)
      cutoutWipe(&ink)
      cutoutWipe(&rulePenalty)
      cutoutWipe(&paperSample)
    }
    for y in 0..<height {
      guard !ticket.isCancelled, withPixels({ source -> Void in
        for i in (y * width)..<((y + 1) * width) {
          rgb[i] = SIMD3(Float(source[i * 4]), Float(source[i * 4 + 1]), Float(source[i * 4 + 2]))
        }
      }) != nil else { return .unavailable(.failed) }
    }
    guard image.estimatePaper(rgb, into: &paper, samples: &paperSample, step: step, ticket: ticket) else { return .unavailable(.failed) }
    guard image.correctBands(in: &rgb, paper: paper, step: step, uncertainty: &rulePenalty, ticket: ticket) else {
      return .unavailable(.failed)
    }
    if ticket.isCancelled { return .unavailable(.failed) }

    var queue: [Int] = []
    guard let foreground = image.findInk(rgb, paper: paper, samples: paperSample, rulePenalty: rulePenalty, level: sensitivity, evidence: &evidence,
                                         candidate: &candidate, ink: &ink, queue: &queue, ticket: ticket)
    else { return .unavailable(.failed) }
    guard foreground > 0 else { return .unavailable(.empty) }
    guard foreground < count * 4 / 5 else { return .unavailable(.tooMuch) }

    // Small gaps in textured crayon stay with the crayon. Larger paper regions
    // must have a continuous high-contrast boundary to count as white details.
    for i in 0..<count { candidate[i] = ink[i] == 0 ? 1 : 0 }
    guard image.clearExterior(&candidate, queue: &queue, ticket: ticket) else { return .unavailable(.failed) }
    for i in 0..<count where candidate[i] != 0 {
      _ = image.collect(from: i, mask: &candidate, queue: &queue, diagonal: false, ticket: ticket)
      if ticket.isCancelled { return .unavailable(.failed) }
      if queue.count <= max(4, step * step / 3) {
        for pixel in queue { ink[pixel] = 2 }
      }
    }
    for i in 0..<count { candidate[i] = ink[i] == 1 && cutoutStrength(evidence[i]) >= 24 ? 0 : 1 }
    guard image.clearExterior(&candidate, queue: &queue, ticket: ticket) else { return .unavailable(.failed) }

    var left = width, right = 0, top = height, bottom = 0
    var area = 0
    for i in 0..<count where ink[i] != 0 || candidate[i] != 0 {
      if ink[i] == 0 { ink[i] = 3 }
      left = min(left, i % width)
      right = max(right, i % width)
      top = min(top, i / width)
      bottom = max(bottom, i / width)
      area += 1
    }
    guard area < count * 4 / 5 else { return .unavailable(.tooMuch) }
    let pad = max(3, max(right - left, bottom - top) / 40)
    left = max(0, left - pad)
    top = max(0, top - pad)
    right = min(width - 1, right + pad)
    bottom = min(height - 1, bottom + pad)
    guard let pixels = TraceBuddyPaperPixels(width: right - left + 1, height: bottom - top + 1, fill: { out, row in
      for y in top...bottom {
        if ticket.isCancelled { return false }
        for x in left...right {
          let i = y * width + x
          guard ink[i] != 0 else { continue }
          let target = out + (y - top) * row + (x - left) * 4
          let color = ink[i] == 3 ? SIMD3<Float>(247, 244, 238) : cutoutTone(rgb[i], paper: paper[i])
          for c in 0..<3 { target[c] = UInt8(color[c].rounded()) }
          target[3] = 255
        }
      }
      return true
    }) else { return .unavailable(.failed) }
    return .ready(TraceBuddyCutout(pixels: pixels, left: left, top: top))
  }
}

private typealias CutoutTicket = TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>

private func cutoutTone(_ rgb: SIMD3<Float>, paper: SIMD3<Float>) -> SIMD3<Float> {
  let normalized = rgb / cutoutClamp(paper, 32, 255) * 255
  let darkest = normalized.min()
  // Estimate pigment against a neutral illuminant. Increase the density of
  // lightly deposited ink while leaving saturated pigment at its normalized color.
  let weight = min(1, max(0, (darkest - 110) / 58))
  return cutoutClamp(normalized - cutoutClamp(255 - normalized, 0, 68) * (1.17 * weight), 0, 255)
}

private func cutoutClamp(_ value: SIMD3<Float>, _ low: Float, _ high: Float) -> SIMD3<Float> {
  SIMD3(min(high, max(low, value.x)), min(high, max(low, value.y)), min(high, max(low, value.z)))
}

private func cutoutResidual(_ color: SIMD3<Float>) -> SIMD3<Float> {
  SIMD3(color.sum() / 3, color.x - color.y, color.z - (color.x + color.y) / 2)
}

private func cutoutStrength(_ residual: SIMD3<Float>) -> Float {
  max(residual.x, abs(residual.y), abs(residual.z))
}

private func cutoutMagnitude(_ value: SIMD3<Float>) -> Float {
  max(abs(value.x), abs(value.y), abs(value.z))
}

private func cutoutWipe<T>(_ values: inout [T]) {
  values.withUnsafeMutableBytes { if let base = $0.baseAddress { traceBuddyZero(base, $0.count) } }
}

private struct CutoutGrid {
  let width: Int
  let height: Int

  func index(_ x: Int, _ y: Int) -> Int {
    min(height - 1, max(0, y)) * width + min(width - 1, max(0, x))
  }

  /// Median tiles joined smoothly to visible paper anchor the illumination fit.
  /// A solid pigment can be locally flat, but its contour separates it from
  /// those anchors, so the field predicts paper through the whole shape.
  func estimatePaper(_ rgb: [SIMD3<Float>], into paper: inout [SIMD3<Float>], samples: inout [UInt8], step: Int,
                     ticket: CutoutTicket) -> Bool {
    let grid = CutoutGrid(width: max(2, (width + step / 2) / step), height: max(2, (height + step / 2) / step))
    let cols = grid.width, rows = grid.height
    var tiles = [SIMD3<Float>](repeating: .zero, count: cols * rows)
    defer { cutoutWipe(&tiles) }
    var hist = [Int](repeating: 0, count: 256 * 3)
    defer { cutoutWipe(&hist) }
    for row in 0..<rows {
      if ticket.isCancelled { return false }
      let y = row * height / rows, yEnd = (row + 1) * height / rows
      for col in 0..<cols {
        let x = col * width / cols, xEnd = (col + 1) * width / cols
        hist.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
        for yy in y..<yEnd {
          for xx in x..<xEnd {
            let pixel = rgb[yy * width + xx]
            for c in 0..<3 { hist[c * 256 + Int(pixel[c])] += 1 }
          }
        }
        let rank = (yEnd - y) * (xEnd - x) / 2
        for c in 0..<3 {
          tiles[row * cols + col][c] = Float(percentile(hist, offset: c * 256, size: 256, rank: rank))
        }
      }
    }

    var labels = [Int](repeating: 0, count: tiles.count)
    defer { cutoutWipe(&labels) }
    let groups = grid.paperRegions(tiles, labels: &labels)
    guard let largest = groups.first else { return false }
    let primary = groups.first(where: { $0.border >= 3 }) ?? largest
    var visible = groups.filter { $0.id != primary.id && $0.border >= 4 && $0.area * 1000 >= tiles.count * 28 }
    var anchors = labels.map { $0 == primary.id ? UInt8(1) : 0 }
    defer { cutoutWipe(&anchors) }
    // A narrow fold or rule can interrupt an otherwise continuous sheet.
    // Require several color-matched neighbors across the interruption.
    while let matching = visible.firstIndex(where: { grid.sharesPaper($0.id, labels: labels, tiles: tiles, anchors: anchors) }) {
      let id = visible.remove(at: matching).id
      for i in labels.indices where labels[i] == id { anchors[i] = 1 }
    }
    var modeled = grid.fitPaper(tiles, anchors: anchors)
    defer { cutoutWipe(&modeled) }

    let xs = axisWeights(size: width, tiles: cols)
    let ys = axisWeights(size: height, tiles: rows)
    for y in 0..<height {
      if ticket.isCancelled { return false }
      let (a, b, wy) = ys[y]
      for x in 0..<width {
        let (l, r, wx) = xs[x]
        let upper = modeled[a * cols + l] * (1 - wx) + modeled[a * cols + r] * wx
        let lower = modeled[b * cols + l] * (1 - wx) + modeled[b * cols + r] * wx
        let i = y * width + x
        paper[i] = cutoutClamp(upper * (1 - wy) + lower * wy, 30, 255)
        samples[i] = anchors[(wy < 0.5 ? a : b) * cols + (wx < 0.5 ? l : r)]
      }
    }

    // A hard corner shadow is a separate smooth patch near two perpendicular
    // crop edges. Allow room for a sliver of table between the paper and the
    // crop boundary. Single-edge patches can be clipped drawings, so keep them.
    for region in visible {
      guard !ticket.isCancelled else { return false }
      if grid.crossesCorner(region.id, labels: labels),
         let gain = shadowGain(region.id, labels: labels, tiles: tiles, model: modeled) {
        applyShadow(region.id, gain: gain, labels: labels, grid: grid, xs: xs, ys: ys, rgb: rgb, paper: &paper, ticket: ticket)
      }
    }
    return !ticket.isCancelled
  }

  private typealias Region = (id: Int, area: Int, border: Int)
  private static let directions = [(-1, 0), (1, 0), (0, -1), (0, 1)]

  private func paperRegions(_ tiles: [SIMD3<Float>], labels: inout [Int]) -> [Region] {
    var groups: [Region] = []
    var queue: [Int] = []
    for i in labels.indices where labels[i] == 0 {
      let id = groups.count + 1
      var border = 0
      queue.removeAll(keepingCapacity: true)
      queue.append(i)
      labels[i] = id
      var cursor = 0
      while cursor < queue.count {
        let j = queue[cursor]
        cursor += 1
        let x = j % width, y = j / width
        if x == 0 || y == 0 || x == width - 1 || y == height - 1 { border += 1 }
        for (dx, dy) in Self.directions {
          let k = index(x + dx, y + dy)
          guard labels[k] == 0 else { continue }
          let change = tiles[k] - tiles[j]
          let delta = cutoutMagnitude(change)
          if delta > 8 {
            // A smooth but steep lighting gradient can cross a tile quickly.
            // Require its slope to continue on both sides of the transition.
            guard delta <= 20 else { continue }
            let before = index(x - dx, y - dy)
            let after = index(x + 2 * dx, y + 2 * dy)
            guard before != j, after != k,
                  cutoutMagnitude(change - (tiles[j] - tiles[before])) <= 6,
                  cutoutMagnitude(change - (tiles[after] - tiles[k])) <= 6
            else { continue }
          }
          labels[k] = id
          queue.append(k)
        }
      }
      groups.append((id, queue.count, border))
    }
    cutoutWipe(&queue)
    return groups.sorted { $0.area > $1.area }
  }

  private func sharesPaper(_ id: Int, labels: [Int], tiles: [SIMD3<Float>], anchors: [UInt8]) -> Bool {
    var matching = 0
    for i in labels.indices where labels[i] == id {
      let x = i % width, y = i / width
      var found = false
      for dy in -3...3 where !found {
        for dx in -3...3 where dx * dx + dy * dy <= 9 {
          let neighbor = index(x + dx, y + dy)
          if anchors[neighbor] != 0 && cutoutMagnitude(tiles[neighbor] - tiles[i]) <= 12 {
            found = true
            break
          }
        }
      }
      if found { matching += 1 }
      if matching >= 5 { return true }
    }
    return false
  }

  private func crossesCorner(_ id: Int, labels: [Int]) -> Bool {
    let horizontal = max(3, width / 18)
    let vertical = max(3, height / 18)
    let rows = (0..<min(3, height)).contains { edge in
      (0..<width).count { labels[edge * width + $0] == id } >= horizontal
        || (0..<width).count { labels[(height - 1 - edge) * width + $0] == id } >= horizontal
    }
    let columns = (0..<min(3, width)).contains { edge in
      (0..<height).count { labels[$0 * width + edge] == id } >= vertical
        || (0..<height).count { labels[$0 * width + width - 1 - edge] == id } >= vertical
    }
    return rows && columns
  }

  /// A regularized quartic predicts through large gaps. Only paper anchors
  /// contribute, and robust weights limit any mixed tiles along ink edges.
  private func fitPaper(_ tiles: [SIMD3<Float>], anchors: [UInt8]) -> [SIMD3<Float>] {
    let powers = (0...4).flatMap { x in (0...(4 - x)).map { (x, $0) } }
    let terms = powers.count
    let basis = tiles.indices.flatMap { i -> [Float] in
      let x = 2 * Float(i % width) / Float(width - 1) - 1
      let y = 2 * Float(i / width) / Float(height - 1) - 1
      let xp: [Float] = [1, x, x * x, x * x * x, x * x * x * x]
      let yp: [Float] = [1, y, y * y, y * y * y, y * y * y * y]
      return powers.map { xp[$0.0] * yp[$0.1] }
    }
    var fit = tiles
    var weights = anchors.map { Float($0) }
    var rhs = [SIMD3<Float>](repeating: .zero, count: terms)
    var normal = [Float](repeating: 0, count: terms * terms)
    defer {
      cutoutWipe(&weights)
      cutoutWipe(&rhs)
      cutoutWipe(&normal)
    }
    let damping: [Float] = [0.0001, 0.015, 0.04, 0.24, 0.8]
    for _ in 0..<4 {
      normal.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
      rhs.withUnsafeMutableBufferPointer { $0.update(repeating: .zero) }
      for i in tiles.indices where anchors[i] != 0 {
        let start = i * terms
        for a in 0..<terms {
          let w = basis[start + a] * weights[i]
          rhs[a] += tiles[i] * w
          for b in 0..<terms { normal[a * terms + b] += w * basis[start + b] }
        }
      }
      for (i, (x, y)) in powers.enumerated() { normal[i * terms + i] += damping[x + y] }
      for a in 0..<terms {
        let pivot = normal[a * terms + a]
        for b in (a + 1)..<terms {
          let factor = normal[b * terms + a] / pivot
          for c in (a + 1)..<terms { normal[b * terms + c] -= factor * normal[a * terms + c] }
          rhs[b] -= rhs[a] * factor
        }
      }
      for a in (0..<terms).reversed() {
        for b in (a + 1)..<terms { rhs[a] -= rhs[b] * normal[a * terms + b] }
        rhs[a] /= normal[a * terms + a]
      }
      for i in tiles.indices {
        var predicted = SIMD3<Float>.zero
        for a in 0..<terms { predicted += rhs[a] * basis[i * terms + a] }
        fit[i] = predicted
        let error = cutoutMagnitude(predicted - tiles[i])
        weights[i] = min(1, 64 / max(1, error * error))
      }
    }

    // Restore soft local lighting variations from the same paper-only
    // samples. The fit alone spans gaps with no neighboring samples.
    var corrected = fit
    for i in fit.indices {
      let x = i % width, y = i / width
      let kernel: [Float] = [0.017, 0.36, 1, 0.36, 0.017]
      var local = SIMD3<Float>.zero
      var denominator: Float = 0
      for dy in -2...2 {
        for dx in -2...2 {
          let j = index(x + dx, y + dy)
          guard anchors[j] != 0 else { continue }
          let w = kernel[dx + 2] * kernel[dy + 2]
          local += (tiles[j] - fit[j]) * w
          denominator += w
        }
      }
      corrected[i] += local / max(0.055, denominator)
    }
    cutoutWipe(&fit)
    return corrected
  }

  private func shadowGain(_ id: Int, labels: [Int], tiles: [SIMD3<Float>], model: [SIMD3<Float>]) -> SIMD3<Float>? {
    var ratios = labels.indices.filter { labels[$0] == id }.map { tiles[$0] / cutoutClamp(model[$0], 32, 255) }
    defer { cutoutWipe(&ratios) }
    var gain = SIMD3<Float>.zero
    for c in 0..<3 {
      ratios.sort { $0[c] < $1[c] }
      gain[c] = ratios[ratios.count / 2][c]
    }
    guard gain.min() >= 0.25, gain.min() <= 0.75, gain.max() < 0.94,
          gain.max() - gain.min() <= 0.24 else { return nil }
    return gain
  }

  private typealias Axis = [(Int, Int, Float)]

  private func applyShadow(_ id: Int, gain: SIMD3<Float>, labels: [Int], grid: CutoutGrid,
                           xs: Axis, ys: Axis, rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], ticket: CutoutTicket) {
    var nearby = [UInt8](repeating: 0, count: labels.count)
    for i in labels.indices where labels[i] == id {
      let x = i % grid.width, y = i / grid.width
      for dy in -3...3 {
        for dx in -3...3 { nearby[grid.index(x + dx, y + dy)] = 1 }
      }
    }
    var zone = [UInt8](repeating: 0, count: rgb.count)
    var fractions = [Float](repeating: 0, count: rgb.count)
    var queue: [Int] = []
    defer {
      cutoutWipe(&nearby)
      cutoutWipe(&zone)
      cutoutWipe(&fractions)
      cutoutWipe(&queue)
    }
    let loss = 1 - gain
    var samples = [Float](repeating: 0, count: 9)
    defer { cutoutWipe(&samples) }
    for y in 0..<height {
      if ticket.isCancelled { return }
      let (a, b, wy) = ys[y]
      let row = wy < 0.5 ? a : b
      for x in 0..<width {
        let (l, r, wx) = xs[x]
        let tile = row * grid.width + (wx < 0.5 ? l : r)
        guard nearby[tile] > 0 else { continue }
        let i = y * width + x
        for dy in -1...1 {
          for dx in -1...1 {
            let j = index(x + dx, y + dy)
            let ratios = (1 - rgb[j] / paper[j]) / loss
            samples[(dy + 1) * 3 + dx + 1] = ratios.sum() - ratios.min() - ratios.max()
          }
        }
        samples.sort()
        let fraction = samples[4]
        guard fraction > 0.16 else { continue }
        fractions[i] = min(1, fraction)
        zone[i] = 1
        if labels[tile] == id && fraction > 0.65 {
          queue.append(i)
          zone[i] = 0
        }
      }
    }
    _ = drain(&zone, queue: &queue, diagonal: false, ticket: ticket)
    for i in queue {
      let x = i % width, y = i / width
      // A partially lit pixel must adjoin the shadow, so another object
      // near the region cannot extend the illumination correction.
      if fractions[i] >= 0.85 || (-4...4).contains(where: { dy in
        (-4...4).contains { dx in fractions[index(x + dx, y + dy)] >= 0.85 }
      }) {
        paper[i] *= 1 - fractions[i] * loss
      }
    }
  }

  private func percentile(_ hist: [Int], offset: Int, size: Int, rank: Int) -> Int {
    var accumulated = 0
    for i in 0..<size {
      accumulated += hist[offset + i]
      if accumulated > rank { return i }
    }
    return size - 1
  }

  private func axisWeights(size: Int, tiles: Int) -> Axis {
    var lower = 0
    let centers = (0..<tiles).map { tile -> Float in
      let start = tile * size / tiles
      return Float(start + (tile + 1) * size / tiles - 1) / 2
    }
    return (0..<size).map { coordinate in
      let value = Float(coordinate)
      while lower + 1 < tiles && value > centers[lower + 1] { lower += 1 }
      let upper = min(tiles - 1, lower + 1)
      let weight: Float = lower == upper ? 0 : max(0, (value - centers[lower]) / (centers[upper] - centers[lower]))
      return (lower, upper, weight)
    }
  }

  /// Axis-aligned rulings and folds span most of the crop. Estimate their
  /// attenuation along each band so crossing marks keep their own contrast.
  func correctBands(in rgb: inout [SIMD3<Float>], paper: [SIMD3<Float>], step: Int, uncertainty: inout [UInt8],
                    ticket: CutoutTicket) -> Bool {
    for vertical in [false, true] {
      let length = vertical ? height : width
      let lines = vertical ? width : height
      func pixel(_ line: Int, _ i: Int) -> Int { vertical ? i * width + line : line * width + i }
      var gains = [SIMD3<Float>](repeating: .zero, count: lines)
      var hist = [Int](repeating: 0, count: 512 * 3)
      defer {
        cutoutWipe(&gains)
        cutoutWipe(&hist)
      }
      for line in 0..<lines {
        if ticket.isCancelled { return false }
        hist.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
        for i in 0..<length {
          let j = pixel(line, i)
          let ratio = rgb[j] / paper[j] * 256
          for c in 0..<3 { hist[c * 512 + min(511, Int(ratio[c].rounded()))] += 1 }
        }
        for c in 0..<3 {
          gains[line][c] = Float(percentile(hist, offset: c * 512, size: 512, rank: length / 2)) / 256
        }
      }

      var start = 0, corrected = -1
      while start < lines {
        if gains[start].min() >= 0.958 { start += 1; continue }
        var end = start + 1
        while end < lines && gains[end].min() < 0.958 { end += 1 }
        if end - start <= max(3, step + step / 3) {
          // Include nearby fringes from sharpening and JPEG compression.
          let first = max(start - 3, corrected + 1)
          corrected = min(end + 2, lines - 1)
          for line in first...corrected {
            let gain = cutoutClamp(gains[line], 0.45, 1.08)
            for i in 0..<length {
              let j = pixel(line, i)
              rgb[j] = cutoutClamp(rgb[j] / gain, 0, 255)
              let penalty = (line >= start && line < end) ? 7 : 2
              uncertainty[j] = max(uncertainty[j], UInt8(penalty))
            }
          }
        }
        start = end
      }
    }
    return true
  }

  private struct Thresholds {
    let weak: Float
    let strong: Float
    let lineWeak: Float
    let lineStrong: Float
    let raw: Float
    let weakSigma: Float
    let strongSigma: Float
    let lineWeakSigma: Float
    let lineStrongSigma: Float

    static let levels = [
      Self(weak: 6, strong: 12, lineWeak: 11, lineStrong: 19, raw: 8, weakSigma: 2.5, strongSigma: 4.2, lineWeakSigma: 3.5, lineStrongSigma: 5),
      Self(weak: 3.7, strong: 8, lineWeak: 6, lineStrong: 13, raw: 4, weakSigma: 1.75, strongSigma: 3.55, lineWeakSigma: 2.45, lineStrongSigma: 4.1),
      Self(weak: 3, strong: 6, lineWeak: 5, lineStrong: 10, raw: 4, weakSigma: 1.6, strongSigma: 3.2, lineWeakSigma: 2.45, lineStrongSigma: 3.85),
    ]
  }

  /// Use separate luminance and opponent-color evidence. Taking a channel
  /// maximum *after* averaging preserves thin colored strokes without
  /// turning uncorrelated noise into a positive paper residual.
  func findInk(_ rgb: [SIMD3<Float>], paper: [SIMD3<Float>], samples: [UInt8],
               rulePenalty: [UInt8], level: Int, evidence: inout [SIMD3<Float>],
               candidate: inout [UInt8], ink: inout [UInt8], queue: inout [Int], ticket: CutoutTicket) -> Int? {
    for i in rgb.indices { evidence[i] = cutoutResidual(paper[i] - rgb[i]) }
    let detail = level
    let level = Thresholds.levels[level]
    let directions = [(1, 0), (0, 1), (1, 1), (1, -1)]
    let ridgeWeakFloor: Float = [6, 3.5, 2.7][detail]
    let ridgeStrongFloor: Float = [12, 7, 5][detail]
    let ridgeWeakSigma: Float = [3.3, 2.4, 2.1][detail]
    let ridgeStrongSigma: Float = [6, 4.1, 3.6][detail]
    var box = [SIMD3<Float>](repeating: .zero, count: rgb.count)
    var support = [UInt8](repeating: 0, count: rgb.count)
    defer {
      cutoutWipe(&box)
      cutoutWipe(&support)
    }
    for y in 0..<height {
      if ticket.isCancelled { return nil }
      for x in 0..<width {
        var total = SIMD3<Float>.zero
        for dy in -1...1 {
          for dx in -1...1 { total += evidence[index(x + dx, y + dy)] }
        }
        box[y * width + x] = total / 9
      }
    }

    let noise = noiseScale(samples) { _, _, i in evidence[i] }
    let boxNoise = noiseScale(samples) { _, _, i in box[i] }
    var lineNoise = SIMD3<Float>.zero
    for (dx, dy) in directions {
      let sigma = noiseScale(samples) { x, y, i in
        (evidence[index(x - dx, y - dy)] + evidence[i] + evidence[index(x + dx, y + dy)]) / 3
      }
      for c in 0..<3 { lineNoise[c] = max(lineNoise[c], sigma[c]) }
    }

    // A thin ridge must be darker than both flanks. This local comparison
    // still sees pencil at the width of one JPEG sample or across a gradient.
    let ridgeNoise = noiseScale(samples) { x, y, i in
      box[i] - (box[index(x - 3, y)] + box[index(x + 3, y)] + box[index(x, y - 3)] + box[index(x, y + 3)]) / 4
    }.x
    let scale = min(width, height)
    let small = scale < 300
    let faintMargin: Float = small && detail == 1 ? 6 : 0
    let ridgeWeakThreshold = max(ridgeWeakFloor, ridgeNoise * ridgeWeakSigma)
    let ridgeStrongThreshold = max(ridgeStrongFloor, ridgeNoise * ridgeStrongSigma)
    for y in 0..<height {
      if ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        let slope = (paper[index(x - 6, y)] + paper[index(x + 6, y)] + paper[index(x, y - 6)] + paper[index(x, y + 6)]) / 4
        let uncertainty = min(10, cutoutMagnitude(slope - paper[i]) * 0.72) + Float(rulePenalty[i])
        let local = cutoutStrength(box[i])
        let localZ = cutoutStrength(box[i] / boxNoise)
        var straight: Float = 0, straightZ: Float = 0, ridge: Float = 0
        for (dx, dy) in directions {
          let line = (evidence[index(x - dx, y - dy)] + evidence[i] + evidence[index(x + dx, y + dy)]) / 3
          let left = box[index(x - 3 * dy, y + 3 * dx)].x
          let right = box[index(x + 3 * dy, y - 3 * dx)].x
          let center = (box[i].x + line.x) / 2
          ridge = max(ridge, center - max(left, right))
          straight = max(straight, cutoutStrength(line))
          straightZ = max(straightZ, cutoutStrength(line / lineNoise))
        }
        let ridgeWeak = !small && ridge >= ridgeWeakThreshold + uncertainty
        let ridgeStrong = !small && ridge >= ridgeStrongThreshold + uncertainty
        let weak = local >= level.weak + uncertainty && localZ >= level.weakSigma
          || straight >= level.lineWeak + uncertainty && straightZ >= level.lineWeakSigma || ridgeWeak
        let strong = local >= level.strong + faintMargin + uncertainty && localZ >= level.strongSigma
          || straight >= level.lineStrong + faintMargin + uncertainty && straightZ >= level.lineStrongSigma || ridgeStrong
        let deficit = (paper[i] - rgb[i]).max()
        if weak && deficit >= max(2.5, level.raw * 0.65),
           ridgeWeak || cutoutStrength(evidence[i]) >= max(level.raw, noise.x * 0.70) {
          candidate[i] = strong ? 2 : 1
        }
        if weak && deficit >= 2 { support[i] = 1 }
      }
    }

    let minArea = max(3, scale * scale / 42_000)
    var dots: [Int] = []
    var dotSize: [Int] = []
    var dotPixels: [Int] = []
    defer {
      cutoutWipe(&dots)
      cutoutWipe(&dotSize)
      cutoutWipe(&dotPixels)
    }
    var foreground = 0
    for i in candidate.indices where candidate[i] != 0 {
      let seeds = collect(from: i, mask: &candidate, queue: &queue, diagonal: true, ticket: ticket)
      if ticket.isCancelled { return nil }
      guard queue.count >= minArea, seeds >= max(2, minArea / 3), !borderSliver(queue) else { continue }
      let compact = queue.count <= max(12, minArea * 7) && compactDot(queue, scale: scale)
      if compact {
        // Measure the speck itself, excluding weak pixels in its halo.
        let floor = max(11, noise.x * 2.1)
        let core = queue.count(where: { (paper[$0] - rgb[$0]).max() >= floor })
        guard core >= max(3, minArea - 1) else { continue }
        // Printed dot grids repeat dozens of matching compact marks. Keep
        // an isolated dot, even when several such dots belong to the art.
        let sum = queue.reduce(into: SIMD2<Int>.zero) { point, at in
          point &+= SIMD2(at % width, at / width)
        }
        dots.append((sum.y / queue.count) * width + sum.x / queue.count)
        dotSize.append(queue.count)
        dotPixels.append(contentsOf: queue)
      }
      let paleStreak = !compact && queue.count >= max(8, scale / 42)
        && queue.count(where: { cutoutStrength(evidence[$0]) >= 48 }) * 7 < queue.count
      foreground += queue.count
      for pixel in queue { ink[pixel] = paleStreak ? 2 : 1 }
    }

    foreground -= clearPrintedDots(dots, sizes: dotSize, pixels: dotPixels, scale: scale, ink: &ink)

    // Recover short gaps and antialiasing only next to accepted strokes.
    for y in 0..<height {
      if ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        guard ink[i] == 0 else { continue }
        let horizontal = ink[index(x - 1, y)] != 0 && ink[index(x + 1, y)] != 0
        let vertical = ink[index(x, y - 1)] != 0 && ink[index(x, y + 1)] != 0
        let surrounded = horizontal || vertical
        let close = (-1...1).contains { dy in (-1...1).contains { dx in ink[index(x + dx, y + dy)] != 0 } }
        // Follow both ends of a gap, including through a corrected rule.
        // A one-sided faint edge can extend by a pixel only where its local
        // color is consistent with the ink immediately beside it.
        let bridged = detail > 0 && directions.contains { dx, dy in
          (1...3).contains { a in ink[index(x - a * dx, y - a * dy)] == 2 }
            && (1...3).contains { b in ink[index(x + b * dx, y + b * dy)] == 2 }
        }
        let recoverEdge = detail > 0 && close && evidence[i].x > -3 && (-1...1).contains { dy in
          (-1...1).contains { dx in ink[index(x + dx, y + dy)] == 2 }
        }
        if surrounded || bridged || recoverEdge || (support[i] != 0 && close) {
          candidate[i] = 1
        }
      }
    }
    for i in candidate.indices {
      if candidate[i] != 0 { foreground += 1 }
      if ink[i] != 0 || candidate[i] != 0 { ink[i] = 1 }
    }
    return foreground
  }

  /// Median absolute deviations of the residuals measure both sensor grain
  /// and correlated JPEG noise. Sample only tiles classified as paper;
  /// a crop can contain more artwork than exposed paper.
  private func noiseScale(_ samples: [UInt8], _ value: (Int, Int, Int) -> SIMD3<Float>) -> SIMD3<Float> {
    var hist = [Int](repeating: 0, count: 513 * 3)
    defer { cutoutWipe(&hist) }
    var count = 0
    for y in stride(from: 1, to: height, by: 3) {
      for x in stride(from: 1, to: width, by: 3) {
        let i = y * width + x
        guard samples[i] != 0 else { continue }
        let sample = value(x, y, i)
        for c in 0..<3 {
          let bin = min(512, max(0, 256 + Int((sample[c] * 2).rounded())))
          hist[c * 513 + bin] += 1
        }
        count += 1
      }
    }
    guard count > 0 else { return SIMD3(repeating: 0.85) }
    var sigma = SIMD3<Float>.zero
    for c in 0..<3 {
      let center = percentile(hist, offset: c * 513, size: 513, rank: count / 2)
      var accumulated = hist[c * 513 + center], radius = 0
      while accumulated <= count / 2 && radius < 512 {
        radius += 1
        if center >= radius { accumulated += hist[c * 513 + center - radius] }
        if center + radius <= 512 { accumulated += hist[c * 513 + center + radius] }
      }
      sigma[c] = max(0.85, Float(radius) * 0.7413)
    }
    return sigma
  }

  private func compactDot(_ pixels: [Int], scale: Int) -> Bool {
    let first = pixels[0]
    let limit = max(3, scale / 85)
    return pixels.allSatisfy { abs($0 % width - first % width) <= limit && abs($0 / width - first / width) <= limit }
  }

  private func clearPrintedDots(_ dots: [Int], sizes: [Int], pixels: [Int], scale: Int, ink: inout [UInt8]) -> Int {
    guard dots.count >= 35 else { return 0 }

    func lattice(_ coordinate: (Int) -> Int) -> (pitch: Int, phase: Int)? {
      var best = 0.0
      var match: (Int, Int)?
      let search = max(10, scale / 75)...max(12, scale / 14)
      for pitch in search {
        var counts = [Int](repeating: 0, count: pitch)
        for dot in dots { counts[coordinate(dot) % pitch] += 1 }
        for phase in counts.indices {
          let peak = (-2...2).reduce(0) { $0 + counts[(phase + pitch + $1) % pitch] }
          let concentration = Double(peak) / Double(dots.count)
          let advantage = concentration - 5 / Double(pitch)
          if concentration >= 0.38 && advantage >= 0.23 && advantage > best {
            match = (pitch, phase)
            best = advantage
          }
        }
      }
      return match
    }

    guard let horizontal = lattice({ $0 % width }), let vertical = lattice({ $0 / width }) else { return 0 }
    func aligned(_ value: Int, _ pitch: Int, _ phase: Int) -> Bool {
      let shift = (value + pitch - phase) % pitch
      return min(shift, pitch - shift) <= 3
    }
    let printed = dots.map { aligned($0 % width, horizontal.pitch, horizontal.phase)
      && aligned($0 / width, vertical.pitch, vertical.phase) }
    guard printed.count(where: { $0 }) >= max(25, dots.count / 4) else { return 0 }

    var start = 0, removed = 0
    for (size, isPrinted) in zip(sizes, printed) {
      defer { start += size }
      guard isPrinted else { continue }
      for pixel in pixels[start..<(start + size)] { ink[pixel] = 0 }
      removed += size
    }
    return removed
  }

  private func borderSliver(_ queue: [Int]) -> Bool {
    let scale = min(width, height)
    var alongEdge = 0, inside = 0
    for pixel in queue {
      let x = pixel % width, y = pixel / width
      let distance = min(x, width - x - 1, y, height - y - 1)
      if distance == 0 { alongEdge += 1 }
      if distance > max(3, scale / 48) { inside += 1 }
    }
    return alongEdge >= max(8, scale / 23) && inside * 10 < queue.count
      && alongEdge * max(5, scale / 45) > queue.count
  }

  // The two floods use complementary connectivity. A diagonal in a stroke
  // can join ink, but can't give outside paper a path through a closed line.
  func neighbors(_ i: Int, diagonal: Bool) -> [Int] {
    let x = i % width, y = i / width
    var indexes: [Int] = []
    for row in max(0, y - 1)...min(height - 1, y + 1) {
      for col in max(0, x - 1)...min(width - 1, x + 1) where diagonal || row == y || col == x {
        indexes.append(row * width + col)
      }
    }
    return indexes
  }

  func collect(from i: Int, mask: inout [UInt8], queue: inout [Int], diagonal: Bool,
               ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> Int {
    queue.removeAll(keepingCapacity: true)
    queue.append(i)
    let seed = mask[i]
    mask[i] = 0
    return Int(seed == 2 ? 1 : 0) + drain(&mask, queue: &queue, diagonal: diagonal, ticket: ticket)
  }

  func clearExterior(_ mask: inout [UInt8], queue: inout [Int],
                     ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> Bool {
    queue.removeAll(keepingCapacity: true)
    for y in 0..<height {
      for x in 0..<width where x == 0 || y == 0 || x == width - 1 || y == height - 1 {
        let i = y * width + x
        if mask[i] != 0 {
          mask[i] = 0
          queue.append(i)
        }
      }
    }
    _ = drain(&mask, queue: &queue, diagonal: false, ticket: ticket)
    return !ticket.isCancelled
  }

  private func drain(_ mask: inout [UInt8], queue: inout [Int], diagonal: Bool,
                     ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> Int {
    var next = 0, seeds = 0
    while next < queue.count {
      if next % 1024 == 0 && ticket.isCancelled { break }
      for i in neighbors(queue[next], diagonal: diagonal) where mask[i] != 0 {
        if mask[i] == 2 { seeds += 1 }
        mask[i] = 0
        queue.append(i)
      }
      next += 1
    }
    return seeds
  }
}
