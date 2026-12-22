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
    var pencil = candidate
    defer {
      cutoutWipe(&rgb)
      cutoutWipe(&paper)
      cutoutWipe(&evidence)
      cutoutWipe(&candidate)
      cutoutWipe(&ink)
      cutoutWipe(&rulePenalty)
      cutoutWipe(&paperSample)
      cutoutWipe(&pencil)
    }
    for y in 0..<height {
      guard !ticket.isCancelled, withPixels({ source -> Void in
        for i in (y * width)..<((y + 1) * width) {
          rgb[i] = SIMD3(Float(source[i * 4]), Float(source[i * 4 + 1]), Float(source[i * 4 + 2]))
        }
      }) != nil else { return .unavailable(.failed) }
    }
    guard image.estimatePaper(rgb, into: &paper, samples: &paperSample, step: step, ticket: ticket) else { return .unavailable(.failed) }
    guard image.correctBands(rgb, paper: &paper, samples: paperSample, step: step, uncertainty: &rulePenalty, ticket: ticket),
          image.correctFolds(rgb, paper: &paper, step: step, uncertainty: &rulePenalty, ticket: ticket) else {
      return .unavailable(.failed)
    }
    if ticket.isCancelled { return .unavailable(.failed) }

    var queue: [Int] = []
    guard let foreground = image.findInk(rgb, paper: paper, samples: paperSample, rulePenalty: rulePenalty, level: sensitivity, evidence: &evidence,
                                         candidate: &candidate, ink: &ink, pencil: &pencil, queue: &queue, ticket: ticket)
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
          let color: SIMD3<Float>
          if ink[i] == 3 {
            color = SIMD3(247, 244, 238)
          } else if pencil[i] != 0 {
            color = image.pencilColor(at: i, rgb: rgb, paper: paper, pencil: pencil, evidence: evidence)
          } else {
            color = image.fillColor(at: i, rgb: rgb, paper: paper, ink: ink)
          }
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
  // Fixed per-channel white balance is monotonic in the pigment value.
  // Broad fills get their normalized colour without a contrast curve.
  cutoutClamp(rgb / paper * 255, 0, 255)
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

  /// Fit illumination over the exposed sheet. Normalized colour supplies
  /// independent evidence of paper, even where a wash has a feathered edge.
  /// Neutral, smoothly varying shading belongs to the illumination model.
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
    var sheet = grid.sheetColors(tiles)
    defer { cutoutWipe(&sheet.compatible) }
    let groups = grid.paperRegions(tiles, compatible: sheet.compatible, labels: &labels)
    guard let largest = groups.first else { return false }
    let primary = groups.first(where: { $0.paper && $0.border >= 3 }) ?? largest
    // Artwork can obscure most of a shadow. Its exposed margin is enough
    // to propose it for a closer look, regardless of the number of sides.
    var visible = groups.filter {
      $0.id != primary.id && $0.paper && $0.border >= 4
    }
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

    for region in visible {
      guard !ticket.isCancelled else { return false }
      if let gain = shadowGain(region.id, labels: labels, tiles: tiles, model: modeled),
         exposureTransition(region.id, gain: gain, grid: grid, labels: labels, anchors: anchors,
                            rgb: rgb, colorUncertainty: sheet.uncertainty) {
        applyShadow(region.id, gain: gain, labels: labels, grid: grid, tiles: tiles, model: modeled, xs: xs, ys: ys,
                    colorUncertainty: sheet.uncertainty, rgb: rgb, paper: &paper, paperSamples: &samples, ticket: ticket)
      }
    }
    return resolveExposure(rgb, paper: &paper, samples: samples, step: step,
                           colorUncertainty: sheet.uncertainty, ticket: ticket)
  }

  private typealias Region = (id: Int, area: Int, border: Int, paper: Bool)
  private static let directions = [(-1, 0), (1, 0), (0, -1), (0, 1)]

  private func chromaticity(_ rgb: SIMD3<Float>) -> SIMD3<Float> {
    rgb / max(1, rgb.sum() / 3)
  }

  /// Test pigment against the sheet colour at its location or against the
  /// joint brightness and colour change of a measured illuminant. The
  /// reference never advances with a flood into the drawing.
  private func sheetColors(_ rgb: [SIMD3<Float>]) -> (compatible: [UInt8], uncertainty: Float) {
    var colors = rgb.map { chromaticity($0) }
    var differences: [Float] = []
    var illuminants: [SIMD3<Float>] = []
    var margins = [[SIMD3<Float>]](repeating: [], count: 4)
    var border: [SIMD3<Float>] = []
    defer {
      cutoutWipe(&colors)
      cutoutWipe(&differences)
      cutoutWipe(&border)
      cutoutWipe(&illuminants)
      for side in margins.indices { cutoutWipe(&margins[side]) }
    }

    for i in colors.indices {
      let x = i % width, y = i / width
      if x + 1 < width { differences.append(cutoutMagnitude(colors[i] - colors[i + 1])) }
      if y + 1 < height { differences.append(cutoutMagnitude(colors[i] - colors[i + width])) }
    }
    differences.sort()
    // Adjacent tile medians measure paper grain and quantization. Use a
    // lower quartile so texture and actual pigment edges don't set the noise.
    let meanExposure = rgb.reduce(Float(0)) { $0 + $1.sum() / 3 } / Float(rgb.count)
    let uncertainty = max(2 / max(32, meanExposure), 5 * differences[differences.count / 4])
    for side in 0..<4 {
      let vertical = side >= 2
      let length = vertical ? height : width
      let across = side.isMultiple(of: 2) ? 0 : (vertical ? width - 1 : height - 1)
      func pixel(_ at: Int) -> Int { vertical ? at * width + across : across * width + at }
      for i in 0..<length {
        let current = pixel(i), before = pixel(max(0, i - 1)), after = pixel(min(length - 1, i + 1))
        border.append(rgb[current])
        let exposure = (rgb[before] + rgb[current] + rgb[after]) / 3
        margins[side].append(exposure)
        if cutoutMagnitude(colors[before] - colors[current]) <= uncertainty,
           cutoutMagnitude(colors[after] - colors[current]) <= uncertainty {
          illuminants.append(exposure)
        }
      }
    }
    let median = bandMedian(&border)
    let reference = chromaticity(median)
    let compatible = colors.indices.map { i -> UInt8 in
      if cutoutMagnitude(colors[i] - reference) <= uncertainty { return 1 }
      let x = i % width, y = i / width
      let u = Float(x) / Float(width - 1), v = Float(y) / Float(height - 1)
      let across = margins[2][y] * (1 - u) + margins[3][y] * u
      let down = margins[0][x] * (1 - v) + margins[1][x] * v
      let dx = min(u, 1 - u), dy = min(v, 1 - v)
      let local = (across * (dy + 0.01) + down * (dx + 0.01)) / (dx + dy + 0.02)
      if cutoutMagnitude(colors[i] - chromaticity(local)) <= uncertainty { return 1 }
      return illuminants.contains { exposure in
        // Interpolate in brightness as well as colour. Only a short
        // continuation past the measured range is supported by the margin.
        let loss = median - exposure
        let depth = loss.sum()
        guard loss.min() >= 0, depth > uncertainty * median.sum(),
              cutoutMagnitude(chromaticity(exposure) - reference) > uncertainty
        else { return false }
        let fraction = (median.sum() - rgb[i].sum()) / depth
        guard (0...2).contains(fraction) else { return false }
        let predicted = median - loss * fraction
        return predicted.min() > 0 && cutoutMagnitude(colors[i] - chromaticity(predicted)) <= uncertainty
      } ? 1 : 0
    }
    return (compatible, uncertainty)
  }

  private func paperRegions(_ tiles: [SIMD3<Float>], compatible: [UInt8], labels: inout [Int]) -> [Region] {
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
          guard labels[k] == 0, compatible[k] == compatible[i] else { continue }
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
      groups.append((id, queue.count, border, compatible[i] != 0))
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
    // A plausible exposure lowers each channel.
    guard gain.min() > 0, gain.max() < 1,
          gain.max() - gain.min() <= 0.24 else { return nil }
    return gain
  }

  /// Compare the paper exposure across an exposed boundary at the original
  /// pixel spacing. A penumbra passes through several intermediate gains.
  /// A hard ink edge can have one mixed pixel from sampling. Pencil hatching
  /// never supplies a consistent dark-side plateau in the first place.
  private func exposureTransition(_ id: Int, gain: SIMD3<Float>, grid: CutoutGrid, labels: [Int],
                                  anchors: [UInt8], rgb: [SIMD3<Float>], colorUncertainty: Float) -> Bool {
    let loss = 1 - gain
    let power = (loss * loss).sum()
    guard power > 0 else { return false }
    let dxSize = max(1, width / grid.width), dySize = max(1, height / grid.height)
    var observed = 0, gradual = 0
    for i in labels.indices where labels[i] == id {
      let tx = i % grid.width, ty = i / grid.width
      for (dx, dy) in Self.directions {
        guard labels[grid.index(tx + dx, ty + dy)] != id else { continue }
        guard let reach = (1...3).first(where: {
          anchors[grid.index(tx + $0 * dx, ty + $0 * dy)] != 0
        }) else { continue }
        let spacing = dx == 0 ? dySize : dxSize
        let span = reach * spacing
        let cx = (2 * tx + 1) * width / (2 * grid.width)
        let cy = (2 * ty + 1) * height / (2 * grid.height)
        let offset = max(1, (dx == 0 ? dxSize : dySize) / 4)
        for cross in [-offset, 0, offset] {
          let x = cx + dy * cross, y = cy + dx * cross
          func pixel(_ t: Int) -> SIMD3<Float> { rgb[index(x + dx * t, y + dy * t)] }
          func mean(_ t: Int) -> SIMD3<Float> { (pixel(t - 1) + pixel(t) + pixel(t + 1)) / 3 }
          let start = -spacing, stop = span + spacing
          let shaded = mean(start), lit = cutoutClamp(mean(stop), 32, 255)
          let measured = 1 - shaded / lit
          let scale = (loss * measured).sum() / power
          // Only compare paths consistent with the candidate's gain.
          // Mixed tiles in a broad penumbra may not show the full loss.
          guard (0.35...1.65).contains(scale),
                cutoutMagnitude(measured - scale * loss) <= 3 * colorUncertainty else { continue }
          observed += 1
          var previous = scale
          for t in (start + 1)..<stop {
            let value = ((1 - pixel(t) / lit) * loss).sum() / power
            if previous <= 0.85 * scale, value >= 0.15 * scale, value < previous {
              gradual += 1
              break
            }
            previous = value
          }
        }
      }
    }
    return observed > 0 && gradual * 2 > observed
  }

  private typealias Axis = [(Int, Int, Float)]

  private func applyShadow(_ id: Int, gain: SIMD3<Float>, labels: [Int], grid: CutoutGrid,
                           tiles: [SIMD3<Float>], model: [SIMD3<Float>],
                           xs: Axis, ys: Axis, colorUncertainty: Float, rgb: [SIMD3<Float>],
                           paper: inout [SIMD3<Float>], paperSamples: inout [UInt8], ticket: CutoutTicket) {
    var nearby = [UInt8](repeating: 0, count: labels.count)
    var core = nearby
    defer {
      cutoutWipe(&nearby)
      cutoutWipe(&core)
    }
    for i in labels.indices where labels[i] == id {
      let x = i % grid.width, y = i / grid.width
      if Self.directions.allSatisfy({ dx, dy in labels[grid.index(x + dx, y + dy)] == id }) {
        core[i] = 1
      }
      for dy in -3...3 {
        for dx in -3...3 { nearby[grid.index(x + dx, y + dy)] = 1 }
      }
    }
    // A closed ink outline can pass near more than one crop edge.
    // Only a two-dimensional patch supplies shadow-side paper samples.
    guard core.contains(1) else { return }
    // The shadow side is another set of paper observations. Fit its local
    // exposure independently, since an extrapolation of the lit side alone
    // may be inaccurate where a big patch of the page is in shade.
    var losses = [SIMD3<Float>](repeating: 1 - gain, count: labels.count)
    for i in losses.indices where nearby[i] != 0 {
      let x = i % grid.width, y = i / grid.width
      var value = SIMD3<Float>.zero
      var weight: Float = 0
      for dy in -3...3 {
        for dx in -3...3 {
          let j = grid.index(x + dx, y + dy)
          guard core[j] != 0 else { continue }
          let influence = 1 / Float(1 + dx * dx + dy * dy)
          value += (1 - tiles[j] / cutoutClamp(model[j], 32, 255)) * influence
          weight += influence
        }
      }
      if weight > 0 { losses[i] = value / weight }
    }

    func lightLoss(_ x: Int, _ y: Int) -> SIMD3<Float> {
      let (a, b, wy) = ys[y]
      let (l, r, wx) = xs[x]
      let upper = losses[a * grid.width + l] * (1 - wx) + losses[a * grid.width + r] * wx
      let lower = losses[b * grid.width + l] * (1 - wx) + losses[b * grid.width + r] * wx
      return upper * (1 - wy) + lower * wy
    }
    var zone = [UInt8](repeating: 0, count: rgb.count)
    var fractions = [Float](repeating: 0, count: rgb.count)
    var queue: [Int] = []
    var local = [Float](repeating: 0, count: 9)
    defer {
      cutoutWipe(&losses)
      cutoutWipe(&zone)
      cutoutWipe(&fractions)
      cutoutWipe(&queue)
      cutoutWipe(&local)
    }
    for y in 0..<height {
      if ticket.isCancelled { return }
      let (a, b, wy) = ys[y]
      let row = wy < 0.5 ? a : b
      for x in 0..<width {
        let (l, r, wx) = xs[x]
        let tile = row * grid.width + (wx < 0.5 ? l : r)
        guard nearby[tile] > 0 else { continue }
        let i = y * width + x
        if core[tile] != 0 {
          fractions[i] = 1
          queue.append(i)
          continue
        }
        let loss = lightLoss(x, y)
        let energy = (loss * loss).sum()
        guard energy > 0, loss.sum() > 0 else { continue }
        var count = 0
        for dy in -1...1 {
          for dx in -1...1 {
            let j = index(x + dx, y + dy)
            let delta = 1 - rgb[j] / paper[j]
            // A pixel can estimate how much shadow is present only if its
            // channel changes follow the measured light-loss direction.
            let fraction = (delta * loss).sum() / energy
            let residual = delta - loss * fraction
            if cutoutMagnitude(residual) <= 2 * colorUncertainty {
              local[count] = fraction
              count += 1
            }
          }
        }
        guard count >= 5 else { continue }
        let fraction = local.withUnsafeMutableBufferPointer { buffer in
          var used = UnsafeMutableBufferPointer(rebasing: buffer[..<count])
          used.sort()
          return used[count / 2]
        }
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
      paper[i] = cutoutClamp(paper[i] * (1 - fractions[i] * lightLoss(i % width, i / width)), 30, 255)
      // Once the illumination is factored out, the band fitter can compare
      // ruling on both sides of the shadow on the same exposure scale.
      paperSamples[i] = 1
    }
  }

  /// A smooth shadow can share the primary paper region. The coarse fit
  /// then locates the exposure change but blurs its steepest part. Resolve
  /// that part from nearby paper votes on a finer lattice, changing only
  /// exposure and staying within the coarse model's local light range.
  private func resolveExposure(_ rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], samples: [UInt8],
                               step: Int, colorUncertainty: Float, ticket: CutoutTicket) -> Bool {
    let spacing = max(2, step / 3)
    // Keep the observations farther apart than a thin pencil stroke, even
    // when the refinement lattice is dense on a small crop.
    let voteSpacing = max(4, spacing)
    let cols = max(2, (width + spacing - 1) / spacing)
    let rows = max(2, (height + spacing - 1) / spacing)
    let xs = axisWeights(size: width, tiles: cols)
    let ys = axisWeights(size: height, tiles: rows)
    var gains = [Float](repeating: 1, count: cols * rows)
    var votes: [Float] = []
    votes.reserveCapacity(9)
    defer {
      cutoutWipe(&gains)
      cutoutWipe(&votes)
    }
    for row in 0..<rows {
      if ticket.isCancelled { return false }
      let y = (row * height / rows + (row + 1) * height / rows - 1) / 2
      for col in 0..<cols {
        let x = (col * width / cols + (col + 1) * width / cols - 1) / 2
        let center = paper[index(x, y)].sum()
        var low = center, high = center
        for (dx, dy) in Self.directions {
          let value = paper[index(x + step * dx, y + step * dy)].sum()
          low = min(low, value)
          high = max(high, value)
        }
        let signal = (high - low) / center
        let weight = signal * signal / (signal * signal + colorUncertainty * colorUncertainty)
        cutoutWipe(&votes)
        votes.removeAll(keepingCapacity: true)
        for dy in -1...1 {
          for dx in -1...1 {
            let i = index(x + voteSpacing * dx, y + voteSpacing * dy)
            guard samples[i] != 0,
                  cutoutMagnitude(chromaticity(rgb[i]) - chromaticity(paper[i])) <= 2 * colorUncertainty
            else { continue }
            votes.append(rgb[i].sum() / paper[i].sum())
          }
        }
        guard votes.count >= 5 else { continue }
        votes.sort()
        let gain = votes[votes.count / 2]
        gains[row * cols + col] = 1 + weight * (min(high / center, max(low / center, gain)) - 1)
      }
    }
    for y in 0..<height {
      if ticket.isCancelled { return false }
      let (a, b, wy) = ys[y]
      for x in 0..<width {
        let (l, r, wx) = xs[x]
        let upper = gains[a * cols + l] * (1 - wx) + gains[a * cols + r] * wx
        let lower = gains[b * cols + l] * (1 - wx) + gains[b * cols + r] * wx
        let i = y * width + x
        paper[i] = cutoutClamp(paper[i] * (upper * (1 - wy) + lower * wy), 30, 255)
      }
    }
    return true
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

  private struct BandFit {
    var gains: [SIMD3<Float>]
    var penalties: [UInt8]
    var spread: [SIMD3<Float>]
  }

  /// Estimate each axis from exposed paper, and use the repeating profile
  /// where a line is too occluded to estimate on its own. The intersection
  /// of two rules has the product of their gains.
  func correctBands(_ rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], samples: [UInt8], step: Int,
                    uncertainty: inout [UInt8], ticket: CutoutTicket) -> Bool {
    guard var horizontal = fitBands(rgb, paper: paper, samples: samples, step: step, vertical: false, ticket: ticket) else { return false }
    defer {
      cutoutWipe(&horizontal.gains)
      cutoutWipe(&horizontal.penalties)
      cutoutWipe(&horizontal.spread)
    }
    guard var vertical = fitBands(rgb, paper: paper, samples: samples, step: step, vertical: true, ticket: ticket) else { return false }
    defer {
      cutoutWipe(&vertical.gains)
      cutoutWipe(&vertical.penalties)
      cutoutWipe(&vertical.spread)
    }
    guard horizontal.penalties.contains(where: { $0 != 0 }) || vertical.penalties.contains(where: { $0 != 0 }) else { return true }

    let sigma = noiseScale(samples) { _, _, i in cutoutResidual(paper[i] - rgb[i]) }
    let horizontalFlanks = bandFlanks(horizontal.penalties)
    let verticalFlanks = bandFlanks(vertical.penalties)
    // Off-rule paper samples stay independent of the correction. Compare
    // nearby exposed paper on either side when the coarse estimate is off
    // at a lighting boundary or in the narrow margin beside a large fill.
    for y in 0..<height {
      if ticket.isCancelled { return false }
      for x in 0..<width {
        let penalty = max(horizontal.penalties[y], vertical.penalties[x])
        guard penalty != 0 else { continue }
        let i = y * width + x
        let tolerance = sigma + paper[i].sum() / 3 * (horizontal.spread[y] + vertical.spread[x])
        let gain = horizontal.gains[y] * vertical.gains[x]
        var expected = paper[i] * gain
        // Include only measurements consistent with paper at this phase.
        // This keeps broad washes and strokes out of the ruling correction.
        if cutoutStrength(cutoutResidual(expected - rgb[i]) / tolerance) >= 3 {
          let (top, bottom) = horizontalFlanks[y]
          let (left, right) = verticalFlanks[x]
          let nearby = [index(left, top), index(right, top), index(left, bottom), index(right, bottom)]
          var observed = SIMD3<Float>.zero
          var count: Float = 0
          for j in nearby where samples[j] != 0 {
            let ratio = rgb[j] / paper[j]
            guard (absComponents(cutoutResidual(paper[i] * (1 - ratio))) / sigma).max() < 4 else { continue }
            observed += ratio
            count += 1
          }
          guard count >= 2 else { continue }
          expected *= observed / count
          let referenceNoise = tolerance + sigma / count.squareRoot()
          guard cutoutStrength(cutoutResidual(expected - rgb[i]) / referenceNoise) < 3 else { continue }
        }
        paper[i] = cutoutClamp(expected, 30, 255)
        uncertainty[i] = penalty
      }
    }
    return true
  }

  private func bandFlanks(_ penalties: [UInt8]) -> [(Int, Int)] {
    var flanks = penalties.indices.map { ($0, $0) }
    var start = 0
    while start < penalties.count {
      if penalties[start] == 0 { start += 1; continue }
      var end = start + 1
      while end < penalties.count && penalties[end] != 0 { end += 1 }
      let left = max(0, start - 2), right = min(penalties.count - 1, end + 1)
      for i in start..<end { flanks[i] = (left, right) }
      start = end
    }
    return flanks
  }

  private func fitBands(_ rgb: [SIMD3<Float>], paper: [SIMD3<Float>], samples: [UInt8], step: Int,
                        vertical: Bool, ticket: CutoutTicket) -> BandFit? {
    let length = vertical ? height : width
    let lines = vertical ? width : height
    let endWidth = max(1, length / 7)
    func pixel(_ line: Int, _ i: Int) -> Int { vertical ? i * width + line : line * width + i }
    var gains = [SIMD3<Float>](repeating: SIMD3(repeating: 1), count: lines)
    var valid = [UInt8](repeating: 0, count: lines)
    var votes = [SIMD3<Float>]()
    votes.reserveCapacity(length)
    defer {
      cutoutWipe(&gains)
      cutoutWipe(&valid)
      cutoutWipe(&votes)
    }
    for line in 0..<lines {
      if ticket.isCancelled { return nil }
      func edge(_ start: Int) -> (ratio: SIMD3<Float>, count: Int)? {
        cutoutWipe(&votes)
        votes.removeAll(keepingCapacity: true)
        for i in start..<(start + endWidth) {
          let j = pixel(line, i)
          let ratio = rgb[j] / paper[j]
          if samples[j] != 0 && ratio.min() >= 0.44 && ratio.max() <= 1.18 { votes.append(ratio) }
        }
        guard votes.count >= min(step, endWidth) else { return nil }
        return (bandMedian(&votes), votes.count)
      }
      guard let near = edge(0), let far = edge(length - endWidth),
            cutoutMagnitude(near.ratio - far.ratio) < 0.055
      else { continue }
      let reference = (near.ratio + far.ratio) / 2
      let fullEnds = min(near.count, far.count) * 2 >= endWidth
      if cutoutMagnitude(reference - 1) < 0.012 { valid[line] = fullEnds ? 2 : 1; continue }
      cutoutWipe(&votes)
      votes.removeAll(keepingCapacity: true)
      for i in 0..<length {
        let j = pixel(line, i)
        let ratio = rgb[j] / paper[j]
        if samples[j] != 0 && cutoutMagnitude(ratio - reference) < 0.047 { votes.append(ratio) }
      }
      guard votes.count >= min(step, length) else { continue }
      gains[line] = bandMedian(&votes)
      // Short exposed segments are observations for a repeating pattern.
      // An isolated line still needs distributed support across the sheet.
      valid[line] = fullEnds && votes.count * 3 >= length ? 2 : 1
    }

    var bands: [Range<Int>] = []
    var fit = BandFit(gains: [SIMD3<Float>](repeating: SIMD3(repeating: 1), count: lines),
                      penalties: [UInt8](repeating: 0, count: lines),
                      spread: [SIMD3<Float>](repeating: .zero, count: lines))
    var start = 0, corrected = -1
    while start < lines {
      if gains[start].min() >= 0.975 { start += 1; continue }
      var end = start + 1
      while end < lines && gains[end].min() < 0.975 { end += 1 }
      if end - start <= max(3, step * 3) {
        bands.append(start..<end)
        let first = max(start - 3, corrected + 1)
        corrected = min(end + 2, lines - 1)
        for line in first...corrected where valid[line] == 2 {
          fit.gains[line] = cutoutClamp(gains[line], 0.45, 1.08)
          fit.penalties[line] = (start..<end).contains(line) ? 5 : 1
        }
      }
      start = end
    }
    completeBandPattern(&fit, observations: gains, supported: valid, bands: bands)
    let flanks = bandFlanks(fit.penalties)
    for line in 0..<lines where fit.penalties[line] != 0 {
      if ticket.isCancelled { return nil }
      let (before, after) = flanks[line]
      cutoutWipe(&votes)
      votes.removeAll(keepingCapacity: true)
      for i in 0..<length {
        let a = pixel(before, i), b = pixel(after, i)
        guard samples[a] != 0, samples[b] != 0,
              cutoutMagnitude(rgb[a] / paper[a] - 1) < 0.055,
              cutoutMagnitude(rgb[b] / paper[b] - 1) < 0.055 else { continue }
        let j = pixel(line, i)
        let reference = ((rgb[a] / paper[a]) * Float(after - line) + (rgb[b] / paper[b]) * Float(line - before))
          / Float(max(1, after - before))
        let ratio = rgb[j] / cutoutClamp(paper[j] * reference, 30, 255)
        // The periodic profile tells us where there is ruling, but the
        // exposed segment measures this row's actual tint. Compression
        // can change chroma from one row to the next.
        guard abs((ratio - fit.gains[line]).sum() / 3) < 0.047 else { continue }
        votes.append(ratio)
      }
      guard votes.count >= step else { continue }
      let gain = bandMedian(&votes)
      for i in votes.indices { votes[i] = absComponents(cutoutResidual(votes[i] - gain)) }
      fit.gains[line] = cutoutClamp(gain, 0.45, 1.08)
      fit.spread[line] = bandMedian(&votes) * 1.4826
    }
    return fit
  }

  private func absComponents(_ x: SIMD3<Float>) -> SIMD3<Float> { SIMD3(abs(x.x), abs(x.y), abs(x.z)) }

  /// Replicate the observed phase and profile only when there is a repeated
  /// pitch. Matching exposed pixels are still required when applying it.
  private func completeBandPattern(_ fit: inout BandFit, observations: [SIMD3<Float>],
                                   supported: [UInt8], bands: [Range<Int>]) {
    guard bands.count >= 4 else { return }
    let lines = fit.gains.count
    let centers = bands.map { ($0.lowerBound + $0.upperBound - 1) / 2 }
    var intervals = [Int](repeating: 0, count: lines)
    for (i, center) in centers.enumerated() {
      for next in centers.dropFirst(i + 1) { intervals[next - center] += 1 }
    }
    guard let pitch = (3..<lines).max(by: { intervals[$0] < intervals[$1] }),
          intervals[pitch] >= 3 else { return }
    let phase = centers.map { $0 % pitch }
    guard let dominant = phase.max(by: { a, b in
      phase.count { $0 == a } < phase.count { $0 == b }
    }), phase.count(where: { $0 == dominant }) * 2 > bands.count else { return }
    let sources = centers.filter { $0 % pitch == dominant }
    let radius = min(pitch / 2, max(3, bands.map { $0.count }.max()! / 2 + 3))
    var profile = [SIMD3<Float>]()
    var votes = [SIMD3<Float>]()
    var penalties = [UInt8]()
    defer {
      cutoutWipe(&profile)
      cutoutWipe(&votes)
      cutoutWipe(&penalties)
      cutoutWipe(&intervals)
    }
    for offset in -radius...radius {
      cutoutWipe(&votes)
      votes.removeAll(keepingCapacity: true)
      var central = 0
      for source in sources {
        let line = source + offset
        guard (0..<lines).contains(line), supported[line] != 0 else { continue }
        votes.append(observations[line])
        if observations[line].min() < 0.975 { central += 1 }
      }
      profile.append(votes.isEmpty ? SIMD3(repeating: 1) : bandMedian(&votes))
      penalties.append(central * 2 >= votes.count ? 5 : 1)
    }
    for center in stride(from: dominant, to: lines, by: pitch) {
      for offset in -radius...radius {
        let line = center + offset
        let value = profile[offset + radius]
        guard (0..<lines).contains(line), fit.penalties[line] < penalties[offset + radius],
              cutoutMagnitude(value - 1) >= 0.012 else { continue }
        fit.gains[line] = value
        fit.penalties[line] = penalties[offset + radius]
      }
    }
  }

  private func bandMedian(_ values: inout [SIMD3<Float>]) -> SIMD3<Float> {
    var result = SIMD3<Float>.zero
    for c in 0..<3 {
      values.sort { $0[c] < $1[c] }
      result[c] = values[values.count / 2][c]
    }
    return result
  }

  private struct FoldEnd {
    let point: SIMD2<Float>
    let side: Int
    let loss: Float
  }

  private struct FoldLine {
    let start: SIMD2<Float>
    let tangent: SIMD2<Float>
    let normal: SIMD2<Float>
    let length: Float

    init(_ start: SIMD2<Float>, _ end: SIMD2<Float>) {
      let delta = end - start
      self.start = start
      length = max(1, hypot(delta.x, delta.y))
      tangent = delta / length
      normal = SIMD2(-tangent.y, tangent.x)
    }
  }

  /// A fold leaves a narrow, approximately achromatic exposure profile that
  /// continues to both edges of the paper. Use the ends to propose arbitrary
  /// orientations, then verify the profile in widely spaced paper samples.
  func correctFolds(_ rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], step: Int,
                    uncertainty: inout [UInt8], ticket: CutoutTicket) -> Bool {
    var ends: [FoldEnd] = []
    for side in 0..<4 {
      let vertical = side >= 2
      let length = vertical ? height : width
      let high = side.isMultiple(of: 2) ? 0 : (vertical ? width - 1 : height - 1)
      func point(_ i: Int, _ inset: Int) -> SIMD2<Float> {
        let across = high == 0 ? inset : high - inset
        return vertical ? SIMD2(Float(across), Float(i)) : SIMD2(Float(i), Float(across))
      }
      var losses = [Float](repeating: 0, count: length)
      for i in 0..<length {
        var total: Float = 0
        for di in -1...1 {
          for inset in 1...3 { total += neutralLoss(point(i + di, inset), rgb: rgb, paper: paper) }
        }
        losses[i] = total / 9
      }
      var i = 3
      while i < length - 3 {
        if losses[i] < 0.026 { i += 1; continue }
        let begin = i
        var peak = i
        while i < length - 3 && losses[i] >= 0.026 {
          if losses[i] > losses[peak] { peak = i }
          i += 1
        }
        if losses[peak] >= 0.039 && i - begin <= step * 5 {
          ends.append(FoldEnd(point: point(peak, 2), side: side, loss: losses[peak]))
        }
      }
      cutoutWipe(&losses)
    }

    // One sheet can have several folds. Stronger proposals are fitted first;
    // an already fitted fold loses its support in the residual.
    ends.sort { $0.loss > $1.loss }
    var fitted: [FoldLine] = []
    for (i, a) in ends.enumerated() {
      if ticket.isCancelled { return false }
      for b in ends.dropFirst(i + 1) where a.side != b.side && abs(a.loss - b.loss) < 0.13 {
        let line = FoldLine(a.point, b.point)
        guard line.length >= Float(min(width, height)) * 0.68,
              !fitted.contains(where: { cutoutNearLine(line, $0) }),
              let refined = refineFold(line, rgb: rgb, paper: paper)
        else { continue }
        if applyFold(refined, rgb: rgb, paper: &paper, step: step, uncertainty: &uncertainty, ticket: ticket) {
          fitted.append(refined)
        }
      }
    }
    return !ticket.isCancelled
  }

  private func neutralLoss(_ point: SIMD2<Float>, rgb: [SIMD3<Float>], paper: [SIMD3<Float>]) -> Float {
    let i = index(Int(point.x.rounded()), Int(point.y.rounded()))
    let ratio = rgb[i] / paper[i]
    guard ratio.min() > 0.46, ratio.max() - ratio.min() < 0.08 else { return 0 }
    return max(0, 1 - ratio.sum() / 3)
  }

  private func cutoutNearLine(_ a: FoldLine, _ b: FoldLine) -> Bool {
    abs((a.tangent * b.tangent).sum()) > 0.998
      && abs(((a.start - b.start) * b.normal).sum()) < 13
  }

  private func refineFold(_ line: FoldLine, rgb: [SIMD3<Float>], paper: [SIMD3<Float>]) -> FoldLine? {
    var offsets = [SIMD2<Float>]()
    defer { cutoutWipe(&offsets) }
    var sectors: UInt8 = 0
    for station in 1..<35 {
      let t = Float(station) / 35
      let center = line.start + line.tangent * (t * line.length)
      var peak: Float = 0
      var offset: Float = 0
      for d in -6...6 {
        let at = center + line.normal * Float(d)
        let loss = (neutralLoss(at - line.normal, rgb: rgb, paper: paper)
          + 2 * neutralLoss(at, rgb: rgb, paper: paper)
          + neutralLoss(at + line.normal, rgb: rgb, paper: paper)) / 4
        if loss > peak { peak = loss; offset = Float(d) }
      }
      if peak > 0.036 {
        sectors |= 1 << (station / 7)
        offsets.append(SIMD2(t, offset))
      }
    }
    guard offsets.count >= 24, sectors.nonzeroBitCount == 5 else { return nil }
    func lineFit() -> (Float, Float) {
      let average = offsets.reduce(.zero, +) / Float(offsets.count)
      var covariance: Float = 0, variance: Float = 0
      for p in offsets {
        let delta = p - average
        covariance += delta.x * delta.y
        variance += delta.x * delta.x
      }
      let slope = covariance / max(0.001, variance)
      return (average.y - average.x * slope, slope)
    }
    let (a, b) = lineFit()
    offsets.removeAll { abs($0.y - a - b * $0.x) > 3.2 }
    guard offsets.count >= 20 else { return nil }
    let (start, change) = lineFit()
    let end = line.start + line.tangent * line.length
    return FoldLine(line.start + line.normal * start, end + line.normal * (start + change))
  }

  private func applyFold(_ line: FoldLine, rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], step: Int,
                         uncertainty: inout [UInt8], ticket: CutoutTicket) -> Bool {
    // Accumulate actual raster samples at subpixel offsets. Rectifying by
    // sampling a bilinear image would blur the narrow dark crease again.
    let span = max(14, step * 3)
    let bins = 4 * span + 1
    let radius = 2 * span
    var values = [[Float]](repeating: [], count: bins)
    defer { for i in values.indices { cutoutWipe(&values[i]) } }
    for y in 0..<height {
      if ticket.isCancelled { return false }
      withFoldRow(line, y: y, radius: Float(span)) { x, d in
        let i = y * width + x
        let ratio = rgb[i] / paper[i]
        if ratio.min() > 0.46 && ratio.max() - ratio.min() < 0.075 {
          values[min(bins - 1, max(0, Int((d * 2).rounded()) + radius))].append(ratio.sum() / 3)
        }
      }
    }
    var profile = [Float](repeating: 1, count: bins)
    var observed = [UInt8](repeating: 0, count: bins)
    defer {
      cutoutWipe(&profile)
      cutoutWipe(&observed)
    }
    let enough = max(9, Int(line.length) / 10)
    for i in profile.indices where values[i].count >= enough {
      values[i].sort()
      // Exclude dark ink and keep the upper half of the paper population.
      // A light crease remains coherent over more than half the chord.
      let provisional = values[i][values[i].count / 2]
      let low = values[i].firstIndex { $0 >= provisional - 0.028 } ?? 0
      let high = values[i].firstIndex { $0 > provisional + 0.028 } ?? values[i].count
      if high - low >= enough {
        profile[i] = values[i][(low + high) / 2]
        observed[i] = 1
      }
    }
    // At some raster angles, notably a diagonal, no pixel centers land
    // in alternate bins. Join only nearby observations across those gaps.
    var previous: Int?
    for i in observed.indices where observed[i] != 0 {
      if let j = previous, i - j > 1, i - j <= 4 {
        for k in (j + 1)..<i {
          let weight = Float(k - j) / Float(i - j)
          profile[k] = profile[j] * (1 - weight) + profile[i] * weight
        }
      }
      previous = i
    }
    let central = profile[(radius - 8)...(radius + 8)].min() ?? 1
    guard central < 0.966 else { return false }
    let baseline = (profile[1] + profile[bins - 2]) / 2
    for y in 0..<height {
      if ticket.isCancelled { return false }
      withFoldRow(line, y: y, radius: Float(span - 1)) { x, d in
        let at = d * 2 + Float(radius)
        let lower = Int(at)
        let f = at - Float(lower)
        let gain = (profile[lower] * (1 - f) + profile[lower + 1] * f) / max(0.94, baseline)
        guard abs(gain - 1) > 0.013 else { return }
        let i = y * width + x
        paper[i] = cutoutClamp(paper[i] * min(1.06, max(0.45, gain)), 30, 255)
        let penalty: UInt8 = gain < 0.96 ? (abs(d) <= 3 ? 8 : 5) : 2
        uncertainty[i] = max(uncertainty[i], penalty)
      }
    }
    return true
  }

  private func withFoldRow(_ line: FoldLine, y: Int, radius: Float, _ visit: (Int, Float) -> Void) {
    let origin = (Float(y) - line.start.y) * line.normal.y - line.start.x * line.normal.x
    if abs(line.normal.x) < 0.001 {
      if abs(origin) <= radius { for x in 0..<width { visit(x, origin) } }
    } else {
      let a = (-radius - origin) / line.normal.x
      let b = (radius - origin) / line.normal.x
      let lower = max(0, Int(ceil(min(a, b))))
      let upper = min(width - 1, Int(floor(max(a, b))))
      if lower <= upper {
        for x in lower...upper { visit(x, origin + Float(x) * line.normal.x) }
      }
    }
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
               candidate: inout [UInt8], ink: inout [UInt8], pencil: inout [UInt8],
               queue: inout [Int], ticket: CutoutTicket) -> Int? {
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
    let cell = max(6, scale / 54)
    let tiles = CutoutGrid(width: (width + cell - 1) / cell, height: (height + cell - 1) / cell)
    func tile(_ pixel: Int) -> Int { (pixel / width / cell) * tiles.width + pixel % width / cell }
    var anchors = [UInt8](repeating: 0, count: tiles.width * tiles.height)
    var pale = anchors
    defer {
      cutoutWipe(&anchors)
      cutoutWipe(&pale)
    }
    var fragments: [Int] = []
    var fragmentSizes: [Int] = []
    defer {
      cutoutWipe(&fragments)
      cutoutWipe(&fragmentSizes)
    }
    var foreground = 0
    for i in candidate.indices where candidate[i] != 0 {
      let seeds = collect(from: i, mask: &candidate, queue: &queue, diagonal: true, ticket: ticket)
      if ticket.isCancelled { return nil }
      guard queue.count >= minArea, seeds >= max(2, minArea / 3), !borderSliver(queue) else { continue }
      let compact = queue.count <= max(12, minArea * 7) && compactDot(queue, scale: scale)
      var solidDot = false
      if compact {
        // Measure the speck itself, excluding weak pixels in its halo.
        let floor = max(11, noise.x * 2.1)
        let core = queue.count(where: { (paper[$0] - rgb[$0]).max() >= floor })
        guard core >= max(3, minArea - 1) else { continue }
        solidDot = core > minArea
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
      var vivid = 0, coherent = 0, sustained = 0, band = 0
      for pixel in queue {
        ink[pixel] = paleStreak ? 2 : 1
        if rulePenalty[pixel] >= 2 { band += 1 }
        if cutoutStrength(box[pixel]) > max(8, cutoutMagnitude(boxNoise) * 3.9) { coherent += 1 }
        if cutoutStrength(box[pixel]) > max(7, boxNoise.x * 2) { sustained += 1 }
        if cutoutStrength(evidence[pixel]) >= 78 { vivid += 1 }
      }
      if paleStreak {
        let radius = max(2, scale / 160)
        let wide = queue.count { pixel in
          let x = pixel % width, y = pixel / width
          return ink[index(x - radius, y)] == 2 && ink[index(x + radius, y)] == 2
            && ink[index(x, y - radius)] == 2 && ink[index(x, y + radius)] == 2
        }
        if wide * 5 < queue.count {
          for pixel in queue { pencil[pixel] = 1 }
        }
      }
      // A sizable, coherent mark can establish bounds on its own, including
      // a pale pencil name. Keep little remote dots when they are visibly
      // stronger than fibers and sensor noise.
      let nearBand = band * 3 >= queue.count
      let substantial = !compact && queue.count >= max(24, scale / 11)
        && coherent * 2 >= queue.count && !nearBand
      if substantial || vivid * 3 >= queue.count {
        for pixel in queue { anchors[tile(pixel)] = 1 }
      } else if !solidDot {
        fragments.append(contentsOf: queue)
        fragmentSizes.append(queue.count)
        if !nearBand && queue.count >= max(5, scale / 105) && sustained * 4 >= queue.count {
          for pixel in queue { pale[tile(pixel)] = 1 }
        }
      }
    }

    foreground -= clearPrintedDots(dots, sizes: dotSize, pixels: dotPixels, scale: scale, ink: &ink)
    // Adjacent faint fragments can form a pencil name. Recognize their
    // shared extent before pruning isolated fibers well outside the artwork.
    for i in pale.indices where pale[i] != 0 {
      _ = tiles.collect(from: i, mask: &pale, queue: &queue, diagonal: true, ticket: ticket)
      if ticket.isCancelled { return nil }
      let xs = queue.map { $0 % tiles.width }
      let ys = queue.map { $0 / tiles.width }
      let span = max((xs.max() ?? 0) - (xs.min() ?? 0), (ys.max() ?? 0) - (ys.min() ?? 0))
      if queue.count >= 5 && span >= 4 {
        for tile in queue { anchors[tile] = 1 }
      }
    }
    if anchors.contains(1) {
      var start = 0
      for size in fragmentSizes {
        let part = fragments[start..<(start + size)]
        defer { start += size }
        let nearArt = part.contains { pixel in
          let i = tile(pixel)
          let x = i % tiles.width, y = i / tiles.width
          return (-1...1).contains { dy in
            (-1...1).contains { dx in anchors[tiles.index(x + dx, y + dy)] != 0 }
          }
        }
        if !nearArt {
          for pixel in part where ink[pixel] != 0 {
            ink[pixel] = 0
            pencil[pixel] = 0
            foreground -= 1
          }
        }
      }
    }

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
          if (-1...1).contains(where: { dy in
            (-1...1).contains { dx in pencil[index(x + dx, y + dy)] == 1 && ink[index(x + dx, y + dy)] != 0 }
          }) {
            pencil[i] = 2
          }
        }
      }
    }
    for i in candidate.indices {
      if candidate[i] != 0 { foreground += 1 }
      if ink[i] != 0 || candidate[i] != 0 { ink[i] = 1 } else { pencil[i] = 0 }
    }
    return foreground
  }

  /// A small average inside a continuous fill suppresses sensor grain.
  /// Differences across the mark boundary or between pigments stay intact.
  func fillColor(at i: Int, rgb: [SIMD3<Float>], paper: [SIMD3<Float>], ink: [UInt8]) -> SIMD3<Float> {
    let color = cutoutTone(rgb[i], paper: paper[i])
    let x = i % width, y = i / width
    var sum = SIMD3<Float>.zero
    for (dx, dy) in Self.directions {
      let j = index(x + dx, y + dy)
      guard ink[j] == 1 else { return color }
      let neighbor = cutoutTone(rgb[j], paper: paper[j])
      guard cutoutMagnitude(neighbor - color) <= 18 else { return color }
      sum += neighbor
    }
    return color * 0.45 + sum * 0.1375
  }

  /// A pencil fringe is a mixture of pigment and paper. Carry the pigment
  /// from the adjacent stroke into the matte instead of showing white crumbs.
  func pencilColor(at i: Int, rgb: [SIMD3<Float>], paper: [SIMD3<Float>], pencil: [UInt8],
                   evidence: [SIMD3<Float>]) -> SIMD3<Float> {
    let pixel = cutoutTone(rgb[i], paper: paper[i])
    let x = i % width, y = i / width
    let strength = cutoutStrength(evidence[i])
    var core = pixel, weight: Float = 0
    for dy in -2...2 {
      for dx in -2...2 {
        let j = index(x + dx, y + dy)
        guard pencil[j] == 1 else { continue }
        let w = max(0, cutoutStrength(evidence[j]) - strength) / Float(1 + dx * dx + dy * dy)
        core += w * cutoutTone(rgb[j], paper: paper[j])
        weight += w
      }
    }
    let matte = pixel * 0.25 + core * (0.75 / (weight + 1))
    // A constant gain for thin strokes preserves the ordering of tones and
    // the balance between channels. Strong coloured fills bypass this matte.
    return matte * 0.82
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
