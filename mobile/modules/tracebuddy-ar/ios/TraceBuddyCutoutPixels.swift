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
    var dimming = candidate
    var pencil = candidate
    defer {
      cutoutWipe(&rgb)
      cutoutWipe(&paper)
      cutoutWipe(&evidence)
      cutoutWipe(&candidate)
      cutoutWipe(&ink)
      cutoutWipe(&rulePenalty)
      cutoutWipe(&paperSample)
      cutoutWipe(&dimming)
      cutoutWipe(&pencil)
    }
    for y in 0..<height {
      guard !ticket.isCancelled, withPixels({ source -> Void in
        for i in (y * width)..<((y + 1) * width) {
          rgb[i] = SIMD3(Float(source[i * 4]), Float(source[i * 4 + 1]), Float(source[i * 4 + 2]))
        }
      }) != nil else { return .unavailable(.failed) }
    }
    guard image.estimatePaper(rgb, into: &paper, samples: &paperSample, dimming: &dimming, step: step, ticket: ticket) else { return .unavailable(.failed) }
    // Apply the same illumination to every pixel, even inside artwork.
    let white = SIMD3<Float>(repeating: 235)
    var illumination = paper
    defer { cutoutWipe(&illumination) }
    for i in rgb.indices {
      rgb[i] = rgb[i] / paper[i] * white
      paper[i] = white
    }
    guard image.correctBands(rgb, paper: &paper, samples: paperSample, step: step, uncertainty: &rulePenalty, ticket: ticket),
          image.correctFolds(rgb, paper: &paper, step: step, uncertainty: &rulePenalty, ticket: ticket) else {
      return .unavailable(.failed)
    }
    if ticket.isCancelled { return .unavailable(.failed) }

    var queue: [Int] = []
    guard let foreground = image.findInk(rgb, paper: paper, illumination: illumination, samples: paperSample, dimming: dimming,
                                         rulePenalty: rulePenalty, level: sensitivity, evidence: &evidence,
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
  func estimatePaper(_ rgb: [SIMD3<Float>], into paper: inout [SIMD3<Float>], samples: inout [UInt8], dimming: inout [UInt8], step: Int,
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
    // A shadow can cover the largest part of the sheet. Start from the
    // brightest well-supported exposed paper, so a shadowed majority
    // cannot turn every brighter patch into an outlier.
    var exposure = [Float](repeating: 0, count: groups.count + 1)
    defer { cutoutWipe(&exposure) }
    for i in tiles.indices { exposure[labels[i]] += tiles[i].sum() }
    let candidatesForReference = groups.filter { $0.paper && $0.border >= 3 && $0.area * 5 >= largest.area }
    let primary = candidatesForReference.max {
      exposure[$0.id] / Float($0.area) < exposure[$1.id] / Float($1.area)
    } ?? largest
    var anchors = labels.map { $0 == primary.id ? UInt8(1) : 0 }
    defer { cutoutWipe(&anchors) }
    var candidates = groups.filter { $0.paper && $0.area >= 4 && $0.id != primary.id }
    while let matching = candidates.firstIndex(where: {
      grid.sharesPaper($0.id, labels: labels, tiles: tiles, anchors: anchors)
    }) {
      let id = candidates.remove(at: matching).id
      for i in labels.indices where labels[i] == id { anchors[i] = 1 }
    }
    var reference = grid.fitPaper(tiles, anchors: anchors)
    defer { cutoutWipe(&reference) }

    // Mark exposed paper even when art divides the page. The resulting
    // observations feed one illumination field and need no path to an edge.
    var dimmed: [(Region, SIMD3<Float>)] = []
    for region in candidates {
      if ticket.isCancelled { return false }
      let gain = patchGain(region.id, labels: labels, tiles: tiles, reference: reference)
      if cutoutMagnitude(gain - 1) <= 0.065 || gain.sum() >= 3 {
        for i in labels.indices where labels[i] == region.id { anchors[i] = 1 }
      } else if gain.min() >= 0.45 && gain.sum() < 3 && gain.max() - gain.min() < 0.20 {
        dimmed.append((region, gain))
      }
    }
    var dim = [UInt8](repeating: 0, count: tiles.count)
    var extended = dim
    defer {
      cutoutWipe(&dim)
      cutoutWipe(&extended)
    }
    func observe(_ proposals: [(Region, SIMD3<Float>)], using fit: [SIMD3<Float>], paperAnchors: [UInt8],
                 base: inout [UInt8], extended: inout [UInt8]) {
      var projection = extended
      defer { cutoutWipe(&projection) }
      for (region, gain) in proposals {
        if ticket.isCancelled { return }
        guard let penumbra = paperTransition(region.id, gain: gain, touchesCrop: region.border > 0,
                                             grid: grid, labels: labels, anchors: paperAnchors, rgb: rgb,
                                             uncertainty: sheet.uncertainty) else { continue }
        for i in labels.indices where labels[i] == region.id { base[i] = penumbra >= 6 ? 2 : 1 }
        projection.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
        grid.extendDimming(region.id, gain: gain, softness: penumbra, labels: labels, tiles: tiles,
                           reference: fit, anchors: paperAnchors, dim: &projection, uncertainty: sheet.uncertainty)
        if grid.crossesSheet(projection) {
          for i in projection.indices where projection[i] != 0 { extended[i] = projection[i] }
        }
      }
      if grid.crossesSheet(extended) {
        for i in base.indices where base[i] != 0 && extended[i] == 0 { extended[i] = base[i] }
      }
    }
    observe(dimmed, using: reference, paperAnchors: anchors, base: &dim, extended: &extended)
    if grid.crossesSheet(extended) {
      swap(&dim, &extended)
    } else {
      // A band of shade can separate two lit portions of the sheet and
      // make extrapolation from just one side unreliable. Try both lit
      // portions as guides, but adopt the new fit only with independently
      // observed shade of the same gain on opposite sides.
      let exposurePerTile = exposure[primary.id] / Float(primary.area)
      var alternative = labels.map { $0 == primary.id ? UInt8(1) : 0 }
      var otherShade = [UInt8](repeating: 0, count: tiles.count)
      var alternateField: [SIMD3<Float>] = []
      defer {
        cutoutWipe(&alternative)
        cutoutWipe(&otherShade)
        cutoutWipe(&alternateField)
      }
      let otherRegions = groups.filter { $0.paper && $0.area >= 4 && $0.id != primary.id }
      var pending = otherRegions
      while let matching = pending.firstIndex(where: {
        let ratio = exposure[$0.id] / (Float($0.area) * max(1, exposurePerTile))
        return abs(ratio - 1) <= 0.065 && grid.sharesPaper($0.id, labels: labels, tiles: tiles, anchors: alternative)
      }) {
        let region = pending.remove(at: matching)
        for i in labels.indices where labels[i] == region.id { alternative[i] = 1 }
      }
      alternateField = grid.fitPaper(tiles, anchors: alternative)
      grid.boundExposure(&alternateField, using: tiles, anchors: alternative)
      pending.removeAll { region in
        let gain = patchGain(region.id, labels: labels, tiles: tiles, reference: alternateField)
        guard cutoutMagnitude(gain - 1) <= 0.065 || gain.sum() >= 3 else { return false }
        for i in labels.indices where labels[i] == region.id { alternative[i] = 1 }
        return true
      }
      if alternative != anchors {
        cutoutWipe(&alternateField)
        alternateField = grid.fitPaper(tiles, anchors: alternative)
        grid.boundExposure(&alternateField, using: tiles, anchors: alternative)
        let proposals = pending.compactMap { region -> (Region, SIMD3<Float>)? in
          let gain = patchGain(region.id, labels: labels, tiles: tiles, reference: alternateField)
          guard gain.min() >= 0.45 && gain.sum() < 3 && gain.max() - gain.min() < 0.20 else { return nil }
          return (region, gain)
        }
        cutoutWipe(&extended)
        observe(proposals, using: alternateField, paperAnchors: alternative, base: &otherShade, extended: &extended)
        if grid.crossesSheet(extended) {
          swap(&anchors, &alternative)
          swap(&reference, &alternateField)
          swap(&dim, &extended)
        }
      }
    }
    return illuminationField(rgb, tiles: tiles, grid: grid, anchors: anchors, dim: dim, reference: reference,
                             uncertainty: sheet.uncertainty, step: step, into: &paper, samples: &samples,
                             dimming: &dimming, ticket: ticket)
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

  private func crossesSheet(_ dim: [UInt8]) -> Bool {
    func edgeHasShade(_ vertical: Bool, _ end: Bool) -> Bool {
      let limit = vertical ? height : width
      let total = vertical ? width : height
      let edge = end ? limit - 1 : 0
      return (0..<total).count { dim[vertical ? edge * width + $0 : $0 * width + edge] == 2 } >= 3
    }
    return (edgeHasShade(false, false) && edgeHasShade(false, true))
      || (edgeHasShade(true, false) && edgeHasShade(true, true))
  }

  private func boundExposure(_ field: inout [SIMD3<Float>], using tiles: [SIMD3<Float>], anchors: [UInt8]) {
    var luminance = tiles.indices.compactMap { anchors[$0] == 0 ? nil : tiles[$0].sum() }.sorted()
    defer { cutoutWipe(&luminance) }
    guard !luminance.isEmpty else { return }
    let inset = luminance.count / 32
    let low = luminance[inset] * 0.97
    let high = luminance[luminance.count - 1 - inset] * 1.03
    for i in field.indices {
      let brightness = max(1, field[i].sum())
      field[i] *= min(high, max(low, brightness)) / brightness
    }
  }

  /// A confirmed illuminant can continue across the boundary between two
  /// coarse colour groups. Follow the measured spectral gain on contiguous
  /// paper rather than requiring the entire shadow to share a tile label.
  private func extendDimming(_ id: Int, gain: SIMD3<Float>, softness: Int, labels: [Int],
                             tiles: [SIMD3<Float>], reference: [SIMD3<Float>], anchors: [UInt8],
                             dim: inout [UInt8], uncertainty: Float) {
    let loss = 1 - gain
    let strength = (loss * loss).sum()
    let kind: UInt8 = softness >= 6 ? 2 : 1
    // Find coherent paper observations at the same spectral gain, even
    // when a stroke blocks the path from one exposed part to another.
    for i in labels.indices where labels[i] == id { dim[i] = kind }
    guard kind == 2 else { return }
    var matches = [UInt8](repeating: 0, count: dim.count)
    defer { cutoutWipe(&matches) }
    for i in labels.indices {
      let change = 1 - tiles[i] / cutoutClamp(reference[i], 32, 255)
      let fraction = (change * loss).sum() / strength
      if (0.64...1.20).contains(fraction), cutoutMagnitude(change - loss * fraction) <= 1.5 * uncertainty {
        matches[i] = kind
      }
    }
    // A large shadow can meet primary paper at a margin. Its local fit
    // may have already absorbed the shade there, so compare its colour
    // directly with nearby, independently anchored lit paper.
    for i in tiles.indices where matches[i] == 0 {
      let x = i % width, y = i / width
      guard x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2 else { continue }
      let hasLitFlank = Self.directions.contains { dx, dy in
        (2...9).contains { distance in
          let j = index(x + dx * distance, y + dy * distance)
          guard anchors[j] != 0 else { return false }
          return cutoutMagnitude(tiles[i] / cutoutClamp(tiles[j], 32, 255) - gain) <= 1.5 * uncertainty
        }
      }
      if hasLitFlank { matches[i] = kind }
    }
    for i in labels.indices where matches[i] != 0 && dim[i] == 0 {
      let neighbors = Self.directions.count {
        let j = index(i % width + $0.0, i / width + $0.1)
        return matches[j] != 0 && cutoutMagnitude(tiles[i] - tiles[j]) <= 15
      }
      if neighbors >= 2 { dim[i] = kind }
    }
  }

  private func patchGain(_ id: Int, labels: [Int], tiles: [SIMD3<Float>], reference: [SIMD3<Float>]) -> SIMD3<Float> {
    var ratios = labels.indices.compactMap { labels[$0] == id ? tiles[$0] / cutoutClamp(reference[$0], 32, 255) : nil }
    defer { cutoutWipe(&ratios) }
    return bandMedian(&ratios)
  }

  /// A dim patch supplies paper evidence only when independent exposed
  /// paper shows the same spectral gain and a resolved transition. Allow a
  /// shorter transition for mild dimming. Deep, soft-edged neutral marks
  /// look like dark paper inside the patch, so their edge matters.
  private func paperTransition(_ id: Int, gain: SIMD3<Float>, touchesCrop: Bool, grid: CutoutGrid, labels: [Int],
                               anchors: [UInt8], rgb: [SIMD3<Float>], uncertainty: Float) -> Int? {
    let loss = 1 - gain
    let power = (loss * loss).sum()
    let depth = loss.sum() / 3
    // A dark, narrow strip cannot certify its own paper texture.
    let interior = labels.indices.count { i in
      labels[i] == id && Self.directions.allSatisfy {
        labels[grid.index(i % grid.width + $0.0, i / grid.width + $0.1)] == id
      }
    }
    guard interior >= 4 else { return nil }
    func supportsSide(_ vertical: Bool, _ end: Bool) -> Bool {
      let lines = vertical ? grid.width : grid.height
      let length = vertical ? grid.height : grid.width
      return (0..<min(2, lines)).contains { offset in
        let side = end ? lines - 1 - offset : offset
        return (0..<length).count { labels[vertical ? $0 * grid.width + side : side * grid.width + $0] == id } >= 3
      }
    }
    let top = supportsSide(false, false), bottom = supportsSide(false, true)
    let left = supportsSide(true, false), right = supportsSide(true, true)
    // Crop-wide neutral art supplies only one observable transition. A
    // corner patch has independent support at perpendicular margins.
    let cornerSupport = top != bottom && left != right
    let minimumWidth = cornerSupport ? (depth < 0.24 ? 2 : 3) : 5
    var widths: [Int] = []
    var pairs: [SIMD4<Int32>] = []
    defer {
      cutoutWipe(&widths)
      cutoutWipe(&pairs)
    }
    for i in labels.indices where labels[i] == id {
      let tx = i % grid.width, ty = i / grid.width
      for (dx, dy) in Self.directions {
        guard labels[grid.index(tx + dx, ty + dy)] != id,
              let reach = (1...4).first(where: { anchors[grid.index(tx + dx * $0, ty + dy * $0)] != 0 })
        else { continue }
        let spacing = max(1, dx == 0 ? height / grid.height : width / grid.width)
        let cx = (2 * tx + 1) * width / (2 * grid.width)
        let cy = (2 * ty + 1) * height / (2 * grid.height)
        let side = max(1, (dx == 0 ? width / grid.width : height / grid.height) / 4)
        for offset in [-side, 0, side] {
          func at(_ t: Int) -> SIMD3<Float> { rgb[index(cx + t * dx + offset * dy, cy + t * dy + offset * dx)] }
          func mean(_ t: Int) -> SIMD3<Float> { (at(t - 1) + at(t) + at(t + 1)) / 3 }
          let first = -spacing, last = (reach + 1) * spacing
          let lit = cutoutClamp(mean(last), 32, 255)
          let measured = 1 - mean(first) / lit
          let ratio = (measured * loss).sum() / power
          guard (0.30...1.65).contains(ratio),
                cutoutMagnitude(measured - ratio * loss) <= 3 * uncertainty else { continue }
          var run = 0, widest = 0
          for t in (first + 1)..<last {
            let fraction = ((1 - at(t) / lit) * loss).sum() / (power * ratio)
            run = (0.10...0.90).contains(fraction) ? run + 1 : 0
            widest = max(widest, run)
          }
          widths.append(widest)
          if !cornerSupport && depth < 0.40 {
            let fromX = cx + first * dx + offset * dy, fromY = cy + first * dy + offset * dx
            let toX = cx + last * dx + offset * dy, toY = cy + last * dy + offset * dx
            pairs.append(SIMD4(Int32(fromX), Int32(fromY), Int32(toX), Int32(toY)))
          }
        }
      }
    }
    guard !widths.isEmpty else { return nil }
    widths.sort()
    let median = widths[(widths.count - 1) / 2]
    if median >= minimumWidth { return median }
    let exposure = gain.sum() / 3
    // At an island inside the sheet, camera noise alone can't rule out a
    // uniform grey stroke. Require continuing print there, too.
    let texture = touchesCrop
      && continuousPaperTexture(pairs, rgb: rgb, gain: exposure, resolvedEdge: median >= 2)
    return texture || continuousRuling(pairs, rgb: rgb, gain: exposure) ? max(1, median) : nil
  }

  /// Ruling can continue through a sharp shadow even when compression
  /// obscures the paper grain. Require several shared, periodic ridges.
  private func continuousRuling(_ pairs: [SIMD4<Int32>], rgb: [SIMD3<Float>], gain: Float) -> Bool {
    guard pairs.count >= 12, min(width, height) >= 40 else { return false }
    for vertical in [false, true] {
      let length = vertical ? width : height
      var support = [Int](repeating: 0, count: length)
      defer { cutoutWipe(&support) }
      // Average in the direction of the rule before comparing its narrow
      // centre to the paper on both flanks.
      func ridge(_ x: Int, _ y: Int) -> Float {
        let dx = vertical ? 1 : 0, dy = vertical ? 0 : 1
        var sum: Float = 0
        for along in -2...2 {
          let u = x + along * dy, v = y + along * dx
          let flanks = (rgb[index(u - 3 * dx, v - 3 * dy)] + rgb[index(u + 3 * dx, v + 3 * dy)]) / 2
          sum += (flanks - rgb[index(u, v)]).sum() / 3
        }
        return sum / 5
      }
      for pair in pairs where vertical ? pair.x == pair.z : pair.y == pair.w {
        let phase = Int(vertical ? pair.z : pair.w)
        let dx = vertical ? 1 : 0, dy = vertical ? 0 : 1
        let x = Int(pair.x), y = Int(pair.y), u = Int(pair.z), v = Int(pair.w)
        for shift in -8...8 where (3..<(length - 3)).contains(phase + shift) {
          let unshaded = ridge(u + shift * dx, v + shift * dy)
          guard unshaded >= 6 else { continue }
          var shadowed: Float = 0
          for offset in -2...2 {
            let location = shift + offset
            shadowed = max(shadowed, ridge(x + location * dx, y + location * dy))
          }
          if shadowed >= 5 && (0.62...1.45).contains(shadowed / (gain * unshaded)) {
            support[phase + shift] += 1
          }
        }
      }
      var peaks: [Int] = []
      defer { cutoutWipe(&peaks) }
      for i in 3..<(length - 3) where support[i] >= 3 && support[i] > support[i - 1] && support[i] >= support[i + 1] {
        if let last = peaks.last, i - last < 5 {
          if support[i] > support[last] { peaks[peaks.count - 1] = i }
        } else {
          peaks.append(i)
        }
      }
      let spacings = zip(peaks.dropFirst(), peaks).map { $0 - $1 }
      if (8...max(8, min(75, length / 4))).contains(where: { pitch in
        spacings.count { abs($0 - pitch) <= 1 } >= 4
      }) { return true }
    }
    return false
  }

  /// Compare the shade and lit sides in the same capture. A local second
  /// difference rejects the light gradient. Averaging first separates
  /// correlated paper structure from pixel-scale camera noise.
  private func continuousPaperTexture(_ pairs: [SIMD4<Int32>], rgb: [SIMD3<Float>], gain: Float, resolvedEdge: Bool) -> Bool {
    guard pairs.count >= 12 else { return false }
    func light(_ x: Int, _ y: Int) -> Float { rgb[y * width + x].sum() / 3 }
    func smooth(_ x: Int, _ y: Int, radius: Int) -> Float {
      var sum: Float = 0
      for dy in -radius...radius {
        for dx in -radius...radius { sum += light(x + dx, y + dy) }
      }
      let size = 2 * radius + 1
      return sum / Float(size * size)
    }
    func signature(_ x: Int, _ y: Int) -> SIMD3<Float> {
      let fine = light(x, y) - (light(x - 1, y) + light(x + 1, y) + light(x, y - 1) + light(x, y + 1)) / 4
      func detail(_ radius: Int, _ offset: Int) -> Float {
        smooth(x, y, radius: radius) - (smooth(x - offset, y, radius: radius) + smooth(x + offset, y, radius: radius)
          + smooth(x, y - offset, radius: radius) + smooth(x, y + offset, radius: radius)) / 4
      }
      return SIMD3(abs(fine), abs(detail(1, 3)), abs(detail(2, 6)))
    }
    var shaded: [SIMD3<Float>] = [], lit: [SIMD3<Float>] = []
    defer {
      cutoutWipe(&shaded)
      cutoutWipe(&lit)
    }
    for pair in pairs {
      for dy in [-3, 0, 3] {
        for dx in [-3, 0, 3] {
          let x = Int(pair.x) + dx, y = Int(pair.y) + dy
          let u = Int(pair.z) + dx, v = Int(pair.w) + dy
          guard min(x, u, y, v) >= 8, max(x, u) < width - 8, max(y, v) < height - 8 else { continue }
          shaded.append(signature(x, y))
          lit.append(signature(u, v))
        }
      }
    }
    guard lit.count >= 64 else { return false }
    func median(_ values: inout [SIMD3<Float>], _ axis: Int) -> Float {
      values.sort { $0[axis] < $1[axis] }
      return values[values.count / 2][axis]
    }
    let litFine = median(&lit, 0), litCoarse = median(&lit, 1)
    let shadeFine = median(&shaded, 0), shadeCoarse = median(&shaded, 1)
    let litWide = median(&lit, 2), shadeWide = median(&shaded, 2)
    // A five-pixel average of independent sensor noise has one fifth of
    // its fine-scale amplitude. Require resolved texture or an optical
    // penumbra in addition to a matching spectrum on both sides.
    let resolvedTexture = litWide > 0.22 * litFine && shadeWide > 0.22 * shadeFine
    guard (resolvedTexture || resolvedEdge), (0.70 * gain...1.45).contains(shadeWide / litWide) else { return false }
    guard litFine >= 0.5, litCoarse >= max(0.45, 0.27 * litFine), shadeCoarse >= 0.27 * shadeFine else { return false }
    // Sensor noise is added after exposure. Real paper structure can
    // attenuate with the gain, but sensor noise can stay at its lit scale.
    return (0.65...1.4).contains(shadeFine / litFine)
      && (0.8 * gain...1.3).contains(shadeCoarse / litCoarse)
  }

  private typealias Axis = [(Int, Int, Float)]

  /// All observations feed one RGB field. Extend through occlusions along
  /// directions in which exposed paper agrees, before bilinear resampling.
  /// The artwork is never a sample, regardless of how much shade it contains.
  private func illuminationField(_ rgb: [SIMD3<Float>], tiles: [SIMD3<Float>], grid: CutoutGrid, anchors: [UInt8],
                                 dim: [UInt8], reference: [SIMD3<Float>], uncertainty: Float, step: Int,
                                 into paper: inout [SIMD3<Float>], samples: inout [UInt8],
                                 dimming: inout [UInt8], ticket: CutoutTicket) -> Bool {
    let coarseX = axisWeights(size: width, tiles: grid.width), coarseY = axisWeights(size: height, tiles: grid.height)
    func tile(_ x: Int, _ y: Int) -> Int {
      let (l, r, wx) = coarseX[x], (a, b, wy) = coarseY[y]
      return (wy < 0.5 ? a : b) * grid.width + (wx < 0.5 ? l : r)
    }
    for y in 0..<height {
      guard !ticket.isCancelled else { return false }
      let (a, b, wy) = coarseY[y]
      for x in 0..<width {
        let (l, r, wx) = coarseX[x]
        let upper = reference[a * grid.width + l] * (1 - wx) + reference[a * grid.width + r] * wx
        let lower = reference[b * grid.width + l] * (1 - wx) + reference[b * grid.width + r] * wx
        let i = y * width + x
        paper[i] = cutoutClamp(upper * (1 - wy) + lower * wy, 30, 255)
        samples[i] = anchors[tile(x, y)]
      }
    }
    guard refineExposure(rgb, paper: &paper, samples: samples, step: step, colorUncertainty: uncertainty, ticket: ticket)
    else { return false }

    // Collect gain observations wherever the raster agrees with exposed
    // material. The coarse support supplies an illuminant direction, while
    // the raster locates a penumbra at its own resolution.
    let spacing = max(3, step / 4)
    let cols = max(2, (width + spacing - 1) / spacing)
    let rows = max(2, (height + spacing - 1) / spacing)
    var losses = [SIMD3<Float>](repeating: .zero, count: tiles.count)
    var values = [SIMD3<Float>](repeating: .zero, count: cols * rows)
    var observed = [UInt8](repeating: 0, count: values.count)
    var field = values
    var votes: [SIMD3<Float>] = []
    var fractions: [Float] = []
    fractions.reserveCapacity(9)
    defer {
      cutoutWipe(&losses)
      cutoutWipe(&values)
      cutoutWipe(&observed)
      cutoutWipe(&field)
      cutoutWipe(&votes)
      cutoutWipe(&fractions)
    }
    let dimCore = dim.indices.map { i in
      dim[i] != 0 && Self.directions.allSatisfy {
        dim[grid.index(i % grid.width + $0.0, i / grid.width + $0.1)] != 0
      }
    }
    let spansSheet = grid.crossesSheet(dim)
    func lossAt(_ x: Int, _ y: Int) -> SIMD3<Float> {
      let (l, r, wx) = coarseX[x], (a, b, wy) = coarseY[y]
      let upper = losses[a * grid.width + l] * (1 - wx) + losses[a * grid.width + r] * wx
      let lower = losses[b * grid.width + l] * (1 - wx) + losses[b * grid.width + r] * wx
      return upper * (1 - wy) + lower * wy
    }
    var lit = paper
    defer { cutoutWipe(&lit) }
    func measuredFraction(_ x: Int, _ y: Int, loss: SIMD3<Float>) -> Float? {
      let power = (loss * loss).sum()
      guard power > uncertainty * uncertainty, loss.sum() > 0 else { return nil }
      cutoutWipe(&fractions)
      fractions.removeAll(keepingCapacity: true)
      for dy in -1...1 {
        for dx in -1...1 {
          let k = index(x + dx, y + dy)
          let change = 1 - rgb[k] / lit[k]
          let f = (change * loss).sum() / power
          if cutoutMagnitude(change - loss * f) <= 2 * uncertainty { fractions.append(f) }
        }
      }
      guard fractions.count >= 5 else { return nil }
      fractions.sort()
      let f = fractions[fractions.count / 2]
      let nearest = tile(x, y)
      let ceiling: Float = spansSheet && dimCore[nearest] && dim[nearest] == 2 ? 1.15 : 1
      return (-0.25...1.3).contains(f) ? min(ceiling, max(0, f)) : nil
    }
    for i in tiles.indices {
      var sum = SIMD3<Float>.zero, weight: Float = 0
      for dy in -3...3 {
        for dx in -3...3 {
          let j = grid.index(i % grid.width + dx, i / grid.width + dy)
          guard dimCore[j] || dim[j] == 2 else { continue }
          let w: Float = (dimCore[j] ? 1 : 0.4) / Float(1 + dx * dx + dy * dy)
          sum += (1 - tiles[j] / cutoutClamp(reference[j], 32, 255)) * w
          weight += w
        }
      }
      if weight > 0 { losses[i] = sum / weight }
    }
    for row in 0..<rows {
      guard !ticket.isCancelled else { return false }
      let y = min(height - 1, (2 * row + 1) * height / (2 * rows))
      for col in 0..<cols {
        let x = min(width - 1, (2 * col + 1) * width / (2 * cols))
        let i = row * cols + col, nearest = tile(x, y), base = paper[y * width + x]
        values[i] = base
        field[i] = base
        let loss = lossAt(x, y)
        let power = (loss * loss).sum()
        if power <= uncertainty * uncertainty || loss.sum() <= 0 {
          guard anchors[nearest] != 0 else { continue }
          cutoutWipe(&votes)
          votes.removeAll(keepingCapacity: true)
          let aperture = max(4, spacing)
          for dy in -1...1 {
            for dx in -1...1 {
              let j = index(x + aperture * dx, y + aperture * dy)
              if samples[j] != 0 { votes.append(rgb[j]) }
            }
          }
          // Estimate the endpoint for interpolation with a robust local
          // sample. The fitted field remains less noisy on exposed paper.
          if votes.count >= 5 {
            let measured = bandMedian(&votes)
            if cutoutMagnitude(chromaticity(measured) - chromaticity(tiles[nearest])) <= 0.035 {
              values[i] = measured
            }
          }
          observed[i] = 1
          continue
        }
        if let f = measuredFraction(x, y, loss: loss) {
          field[i] = base * (1 - loss * f)
          values[i] = field[i]
          observed[i] = spansSheet && dim[nearest] == 2 && f >= 0.45 ? 2 : 1
        } else if dimCore[nearest] {
          field[i] = base * (1 - loss)
          values[i] = field[i]
          observed[i] = spansSheet ? dim[nearest] : 1
        }
      }
    }
    var directions: [SIMD2<Float>] = [SIMD2(1, 0), SIMD2(3, 1), SIMD2(2, 1), SIMD2(1, 1), SIMD2(1, 2), SIMD2(1, 3), SIMD2(0, 1),
                                      SIMD2(-3, 1), SIMD2(-2, 1), SIMD2(-1, 1), SIMD2(-1, 2), SIMD2(-1, 3)]
    if spansSheet {
      // Shallow chords measure the same illumination on both sides of
      // a long oblique shadow, even if most of that shadow crosses artwork.
      directions += [SIMD2(8, 1), SIMD2(5, 1), SIMD2(1, 5), SIMD2(1, 8),
                     SIMD2(-8, 1), SIMD2(-5, 1), SIMD2(-1, 5), SIMD2(-1, 8)]
    }
    for row in 0..<rows {
      guard !ticket.isCancelled else { return false }
      for col in 0..<cols {
        let i = row * cols + col
        guard observed[i] == 0 else { continue }
        var sum = SIMD3<Float>.zero, shade = SIMD3<Float>.zero
        var total: Float = 0, shadeWeight: Float = 0
        var nearest: (SIMD3<Float>, Float)?
        func endpoint(_ path: SIMD2<Float>) -> (value: SIMD3<Float>, distance: Float, shaded: Bool)? {
          var t: Float = 1
          while true {
            let x = col + Int((path.x * t).rounded()), y = row + Int((path.y * t).rounded())
            guard (0..<cols).contains(x), (0..<rows).contains(y) else { return nil }
            let j = y * cols + x
            if observed[j] != 0 { return (values[j], t * hypot(path.x, path.y), observed[j] == 2) }
            t += 1
          }
        }
        for path in directions {
          let a = endpoint(path), b = endpoint(-path)
          for end in [a, b].compactMap({ $0 }) where end.distance < (nearest?.1 ?? .infinity) {
            nearest = (end.value, end.distance)
          }
          guard let a, let b else { continue }
          let span = a.distance + b.distance
          let difference = cutoutMagnitude(a.value - b.value)
          let weight = 1 / (span * (4 + difference * difference))
          let value = (a.value * b.distance + b.value * a.distance) / span
          sum += value * weight
          total += weight
          // A matched pair continues an observed shadow through an
          // occlusion. Other chord endpoints can agree because they are
          // on opposite lit flanks of that shadow.
          if (a.shaded || b.shaded), difference <= 235 * max(2 * uncertainty, 0.065),
             (1 - max(a.value.sum(), b.value.sum()) / values[i].sum()) > 4 * uncertainty {
            shade += value * weight
            shadeWeight += weight
          }
        }
        if shadeWeight > 0 {
          field[i] = shade / shadeWeight
        } else if total > 0 {
          field[i] = sum / total
        } else if let (value, distance) = nearest {
          let influence = 1 / (1 + distance * Float(spacing) / Float(step * 3))
          field[i] = value * influence + values[i] * (1 - influence)
        }
      }
    }
    let xs = axisWeights(size: width, tiles: cols), ys = axisWeights(size: height, tiles: rows)
    for y in 0..<height {
      guard !ticket.isCancelled else { return false }
      let (a, b, wy) = ys[y]
      for x in 0..<width {
        let (l, r, wx) = xs[x]
        let upper = field[a * cols + l] * (1 - wx) + field[a * cols + r] * wx
        let lower = field[b * cols + l] * (1 - wx) + field[b * cols + r] * wx
        let i = y * width + x
        var value = upper * (1 - wy) + lower * wy
        let nearest = tile(x, y)
        let loss = lossAt(x, y)
        let support = observed[(wy < 0.5 ? a : b) * cols + (wx < 0.5 ? l : r)]
        // Use raster evidence to resolve a sharp penumbra between field
        // nodes. Under pigment use the interpolated illumination alone.
        let variation = max(cutoutMagnitude(field[a * cols + l] - field[a * cols + r]),
                            cutoutMagnitude(field[a * cols + l] - field[b * cols + l]))
        if variation > uncertainty * 235, support != 0, let fraction = measuredFraction(x, y, loss: loss) {
          let measured = lit[i] * (1 - loss * fraction)
          if anchors[nearest] != 0 || dim[nearest] != 0 || cutoutMagnitude(measured / value - 1) <= 0.08 {
            value = measured
          }
        }
        paper[i] = cutoutClamp(value, 30, 255)
        samples[i] = support
        dimming[i] = cutoutMagnitude(loss) > uncertainty ? 1 : 0
      }
    }
    return true
  }

  /// A smooth shadow can share the primary paper region. The coarse fit
  /// then locates the exposure change but blurs its steepest part. Resolve
  /// that part from nearby paper votes on a finer lattice, changing only
  /// exposure and staying within the coarse model's local light range.
  private func refineExposure(_ rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], samples: [UInt8],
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

  private struct RuleTrack {
    let phase: Float
    let pitch: Float

    func line(_ position: Int) -> Int { Int(((Float(position) - phase) / pitch).rounded()) }

    func distance(_ position: Int) -> Float {
      Float(position) - phase - Float(line(position)) * pitch
    }
  }

  /// Follow the same repeated line families across the sheet. A short strip
  /// provides samples at nearly the same angle even on a bowed rule. Fit
  /// phase and spacing in each strip, so the same model can follow keystone.
  private func ruleTracks(_ rgb: [SIMD3<Float>], samples: [UInt8], vertical: Bool) -> [RuleTrack]? {
    let length = vertical ? height : width, lines = vertical ? width : height
    guard min(length, lines) >= 64 else { return nil }
    let count = max(5, (length + 39) / 40)
    let centers = (0..<count).map { (2 * $0 + 1) * length / (2 * count) }
    let half = max(5, length / (2 * count))
    var strips = [[Float]](repeating: [], count: count)
    var gaps: [Float] = []
    defer {
      for i in strips.indices { cutoutWipe(&strips[i]) }
      cutoutWipe(&gaps)
    }
    func pixel(_ line: Int, _ along: Int) -> Int { vertical ? along * width + line : line * width + along }
    for (strip, center) in centers.enumerated() {
      var profile = [Float](repeating: 0, count: lines)
      for line in 4..<(lines - 4) {
        var sum: Float = 0, votes = 0
        for along in stride(from: max(0, center - half), to: min(length, center + half + 1), by: 2) {
          let a = pixel(line - 4, along), b = pixel(line + 4, along), i = pixel(line, along)
          guard samples[a] != 0, samples[b] != 0,
                cutoutMagnitude(rgb[a] - 235) < 24, cutoutMagnitude(rgb[b] - 235) < 24 else { continue }
          let ridge = ((rgb[a] + rgb[b]) / 2 - rgb[i]).sum() / 3
          if ridge <= 65 { sum += max(0, ridge) }
          votes += 1
        }
        if votes >= 4 { profile[line] = sum / Float(votes) }
      }
      // Estimate the noise floor across this strip; ignore isolated noise
      // peaks and broad shading when extracting the centers of narrow rules.
      var sorted = profile.sorted()
      let floor = sorted[sorted.count / 2] + max(3, 2 * (sorted[3 * sorted.count / 4] - sorted[sorted.count / 2]))
      cutoutWipe(&sorted)
      var y = 4
      while y < lines - 4 {
        if profile[y] <= floor { y += 1; continue }
        let start = y
        var weight: Float = 0, position: Float = 0
        while y < lines - 4 && profile[y] > floor {
          let value = profile[y] - floor
          weight += value; position += Float(y) * value; y += 1
        }
        if y - start <= 7, weight > 0 { strips[strip].append(position / weight) }
      }
      for i in strips[strip].indices.dropFirst() {
        gaps.append(strips[strip][i] - strips[strip][i - 1])
      }
      cutoutWipe(&profile)
    }

    let range = 8...min(90, lines / 5)
    guard let nominal = range.max(by: { a, b in
      gaps.count { abs($0 - Float(a)) < 1.5 } < gaps.count { abs($0 - Float(b)) < 1.5 }
    }), gaps.count(where: { abs($0 - Float(nominal)) < 1.5 }) >= count else { return nil }

    let middle = Float(lines - 1) / 2
    func fit(_ peaks: [Float]) -> RuleTrack? {
      guard peaks.count >= 4 else { return nil }
      var localGaps: [Float] = []
      defer { cutoutWipe(&localGaps) }
      for i in peaks.indices.dropFirst() {
        let gap = peaks[i] - peaks[i - 1]
        if abs(gap - Float(nominal)) < Float(nominal) * 0.18 { localGaps.append(gap) }
      }
      guard localGaps.count >= 2 else { return nil }
      localGaps.sort()
      let guess = localGaps[localGaps.count / 2]
      let first = peaks.min(by: { abs($0 - middle) < abs($1 - middle) })!
      var phase = first, pitch = guess
      for _ in 0..<2 {
        var n: Float = 0, x: Float = 0, y: Float = 0, xx: Float = 0, xy: Float = 0
        for peak in peaks {
          let order = ((peak - phase) / pitch).rounded()
          if abs(peak - phase - order * pitch) > 2.3 { continue }
          n += 1; x += order; y += peak; xx += order * order; xy += order * peak
        }
        guard n >= 4, n * 2 >= Float(peaks.count), n * xx - x * x > 0 else { return nil }
        pitch = (n * xy - x * y) / (n * xx - x * x)
        phase = (y - pitch * x) / n
      }
      return RuleTrack(phase: phase, pitch: pitch)
    }

    var fitted: [(Int, RuleTrack)] = []
    for i in strips.indices {
      guard var track = fit(strips[i]) else { continue }
      if let (_, prior) = fitted.last {
        let phase = track.phase + ((prior.phase - track.phase) / track.pitch).rounded() * track.pitch
        track = RuleTrack(phase: phase, pitch: track.pitch)
      }
      fitted.append((centers[i], track))
    }
    guard fitted.count >= 4, let first = fitted.first, let last = fitted.last,
          last.0 - first.0 >= length / 3 else { return nil }

    // Regularize strip measurements to a smooth track. Single-strip noise
    // or occlusion must not turn a straight line into a drifting one.
    func coordinate(_ x: Int) -> Float { 2 * Float(x) / Float(length - 1) - 1 }
    var weights = [Float](repeating: 1, count: fitted.count)
    var coefficients = [SIMD2<Float>](repeating: .zero, count: 4)
    func evaluate(_ t: Float) -> SIMD2<Float> {
      ((coefficients[3] * t + coefficients[2]) * t + coefficients[1]) * t + coefficients[0]
    }
    for _ in 0..<3 {
      var normal = [Float](repeating: 0, count: 16)
      var rhs = [SIMD2<Float>](repeating: .zero, count: 4)
      for (i, observation) in fitted.enumerated() {
        let t = coordinate(observation.0)
        let basis: [Float] = [1, t, t * t, t * t * t]
        let point = SIMD2(observation.1.phase, observation.1.pitch)
        for x in 0..<4 {
          let weight = basis[x] * weights[i]
          rhs[x] += point * weight
          for y in 0..<4 { normal[x * 4 + y] += weight * basis[y] }
        }
      }
      normal[10] += 0.035
      normal[15] += 0.07
      for x in 0..<4 {
        guard normal[x * 4 + x] > 0 else { return nil }
        for y in (x + 1)..<4 {
          let multiplier = normal[y * 4 + x] / normal[x * 4 + x]
          for j in (x + 1)..<4 { normal[y * 4 + j] -= multiplier * normal[x * 4 + j] }
          rhs[y] -= multiplier * rhs[x]
        }
      }
      for x in (0..<4).reversed() {
        for y in (x + 1)..<4 { rhs[x] -= normal[x * 4 + y] * rhs[y] }
        rhs[x] /= normal[x * 4 + x]
      }
      coefficients = rhs
      for (i, observation) in fitted.enumerated() {
        let error = evaluate(coordinate(observation.0)) - SIMD2(observation.1.phase, observation.1.pitch)
        let edgeError = abs(error.x) + middle / Float(nominal) * abs(error.y)
        weights[i] = 1 / (1 + edgeError * edgeError)
      }
    }
    let center = evaluate(0)
    guard fitted.contains(where: {
      let projected = evaluate(coordinate($0.0)) - center
      return abs(projected.x) + middle / center.y * abs(projected.y) > 0.42
    }) else { return nil }
    return (0..<length).map {
      let tracked = evaluate(coordinate($0))
      return RuleTrack(phase: tracked.x, pitch: max(8, tracked.y))
    }
  }

  private struct CurvedRules {
    let tracks: [RuleTrack]
    let firstLine: Int
    var profile: [SIMD3<Float>]
    var spread: [SIMD3<Float>]

    func gain(_ line: Int, _ along: Int) -> SIMD3<Float> {
      let track = tracks[along]
      let d = track.distance(line) * 2 + 8
      guard d >= 0, d < 16 else { return SIMD3(repeating: 1) }
      let index = 17 * (track.line(line) - firstLine) + Int(d), t = d - Float(Int(d))
      guard profile.indices.contains(index + 1), index >= 0 else { return SIMD3(repeating: 1) }
      return profile[index] * (1 - t) + profile[index + 1] * t
    }
  }

  private func curvedRules(_ rgb: [SIMD3<Float>], samples: [UInt8], vertical: Bool,
                           tracks supplied: [RuleTrack]? = nil) -> CurvedRules? {
    guard let tracks = supplied ?? ruleTracks(rgb, samples: samples, vertical: vertical) else { return nil }
    let lines = vertical ? width : height
    let first = tracks.map { $0.line(0) }.min()!
    let last = tracks.map { $0.line(lines - 1) }.max()!
    var observations = [[SIMD3<Float>]](repeating: [], count: 17)
    var lineObservations = [[SIMD3<Float>]](repeating: [], count: 17 * (last - first + 1))
    defer {
      for i in observations.indices { cutoutWipe(&observations[i]) }
      for i in lineObservations.indices { cutoutWipe(&lineObservations[i]) }
    }
    func pixel(_ line: Int, _ along: Int) -> Int { vertical ? along * width + line : line * width + along }
    for along in stride(from: 0, to: tracks.count, by: 2) {
      for line in 5..<(lines - 5) {
        let d = tracks[along].distance(line)
        guard abs(d) <= 4 else { continue }
        let a = pixel(line - 5, along), b = pixel(line + 5, along), i = pixel(line, along)
        guard samples[a] != 0, samples[b] != 0,
              cutoutMagnitude(rgb[a] - 235) < 24, cutoutMagnitude(rgb[b] - 235) < 24 else { continue }
        let ratio = rgb[i] / ((rgb[a] + rgb[b]) / 2)
        if ratio.min() > 0.68 && ratio.max() < 1.18 {
          let bin = Int((2 * d).rounded()) + 8
          observations[bin].append(ratio)
          lineObservations[17 * (tracks[along].line(line) - first) + bin].append(ratio)
        }
      }
    }
    var profile = [SIMD3<Float>](repeating: SIMD3(repeating: 1), count: observations.count)
    var spread = [SIMD3<Float>](repeating: .zero, count: observations.count)
    for i in observations.indices where observations[i].count >= 12 {
      profile[i] = bandMedian(&observations[i])
      for j in observations[i].indices {
        observations[i][j] = absComponents(cutoutResidual(observations[i][j] - profile[i]))
      }
      spread[i] = bandMedian(&observations[i]) * (1.4826 * 235)
    }
    var individual = lineObservations.indices.map { profile[$0 % 17] }
    // A global profile locates the paper signal. Re-measure its color at
    // each repetition where the flanks establish local paper.
    for i in lineObservations.indices where lineObservations[i].count >= 10 {
      let n = Float(lineObservations[i].count)
      individual[i] = (individual[i] * 10 + bandMedian(&lineObservations[i]) * n) / (10 + n)
    }
    cutoutWipe(&profile)
    return CurvedRules(tracks: tracks, firstLine: first, profile: individual, spread: spread)
  }

  /// The isolated notebook margin has no pitch of its own. Once the main
  /// family is found, look for a narrow ridge on the perpendicular axis
  /// with a consistent response along the entire exposed chord.
  private func marginTrack(_ rgb: [SIMD3<Float>], samples: [UInt8], vertical: Bool,
                           crossing: CurvedRules) -> [RuleTrack]? {
    let length = vertical ? height : width, lines = vertical ? width : height
    let middle = Float(length - 1) / 2
    let step = max(4, length / 64)
    let rows = Array(stride(from: step / 2, to: length, by: step))
    guard rows.count >= 12 else { return nil }
    let drift = (crossing.tracks.last!.phase - crossing.tracks[0].phase) / Float(max(1, crossing.tracks.count - 1))
    func pixel(_ line: Int, _ along: Int) -> Int { vertical ? along * width + line : line * width + along }
    var match: (score: Float, phase: Float, slope: Float)?
    let angularResolution = 1 / Float(length)
    for turn in -3...3 {
      let slope = -drift + Float(turn) * angularResolution
      for coordinate in 7..<(lines - 7) {
        var bare = 0, supported = 0, sum: Float = 0
        var ends = 0
        for row in rows {
          let line = Int((Float(coordinate) + (Float(row) - middle) * slope).rounded())
          guard line >= 4, line + 4 < lines else { continue }
          let a = pixel(line - 4, row), b = pixel(line + 4, row)
          guard samples[a] != 0, samples[b] != 0,
                cutoutMagnitude(rgb[a] - 235) < 22, cutoutMagnitude(rgb[b] - 235) < 22 else { continue }
          let deficit = cutoutResidual((rgb[a] + rgb[b]) / 2 - rgb[pixel(line, row)])
          bare += 1
          if deficit.x > 7 && deficit.x < 65 && abs(deficit.y) > 6 {
            supported += 1
            sum += deficit.x
            if row < length / 6 { ends |= 1 }
            if row >= length * 5 / 6 { ends |= 2 }
          }
        }
        guard ends == 3, bare >= rows.count / 2, supported * 5 >= bare * 4 else { continue }
        if sum > (match?.score ?? 0) { match = (sum, Float(coordinate), slope) }
      }
    }
    guard let match else { return nil }
    return (0..<length).map {
      RuleTrack(phase: match.phase + (Float($0) - middle) * match.slope, pitch: Float(lines * 2))
    }
  }

  private func correctCurvedRules(_ rgb: [SIMD3<Float>], paper: inout [SIMD3<Float>], samples: [UInt8],
                                  horizontal: CurvedRules?, vertical: CurvedRules?,
                                  uncertainty: inout [UInt8], ticket: CutoutTicket) -> Bool {
    let sigma = noiseScale(samples) { _, _, i in cutoutResidual(235 - rgb[i]) }
    for y in 0..<height {
      guard !ticket.isCancelled else { return false }
      for x in 0..<width {
        let h = horizontal?.gain(y, x) ?? SIMD3(repeating: 1)
        let v = vertical?.gain(x, y) ?? SIMD3(repeating: 1)
        let gain = h * v
        guard cutoutMagnitude(gain - 1) >= 0.012 else { continue }
        let i = y * width + x
        let expected = paper[i] * gain
        func variation(_ rules: CurvedRules?, _ line: Int, _ along: Int) -> SIMD3<Float> {
          guard let rules else { return .zero }
          let bin = Int((rules.tracks[along].distance(line) * 2).rounded()) + 8
          return (0..<17).contains(bin) ? rules.spread[bin] : .zero
        }
        let tolerance = sigma + variation(horizontal, y, x) + variation(vertical, x, y)
        let departure = cutoutResidual(expected - rgb[i])
        if cutoutStrength(departure / tolerance) < 3 {
          paper[i] = expected
          uncertainty[i] = max(uncertainty[i], gain.min() < 0.975 ? 5 : 1)
        }
      }
    }
    return true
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
    var tiltedRows = curvedRules(rgb, samples: samples, vertical: false)
    var tiltedColumns = curvedRules(rgb, samples: samples, vertical: true)
    if let tiltedRows, tiltedColumns == nil,
       let margin = marginTrack(rgb, samples: samples, vertical: true, crossing: tiltedRows) {
      tiltedColumns = curvedRules(rgb, samples: samples, vertical: true, tracks: margin)
    } else if let tiltedColumns, tiltedRows == nil,
              let margin = marginTrack(rgb, samples: samples, vertical: false, crossing: tiltedColumns) {
      tiltedRows = curvedRules(rgb, samples: samples, vertical: false, tracks: margin)
    }
    defer {
      if tiltedRows != nil {
        cutoutWipe(&tiltedRows!.profile)
        cutoutWipe(&tiltedRows!.spread)
      }
      if tiltedColumns != nil {
        cutoutWipe(&tiltedColumns!.profile)
        cutoutWipe(&tiltedColumns!.spread)
      }
    }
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
    if tiltedRows != nil || tiltedColumns != nil {
      guard correctCurvedRules(rgb, paper: &paper, samples: samples, horizontal: tiltedRows, vertical: tiltedColumns,
                               uncertainty: &uncertainty, ticket: ticket) else { return false }
    }
    // The original raster profile still handles straight margin lines.
    if tiltedRows != nil {
      for y in horizontal.penalties.indices where horizontal.penalties[y] != 0 {
        if abs(tiltedRows!.tracks[width / 2].distance(y)) <= Float(step) { horizontal.penalties[y] = 0 }
      }
    }
    if tiltedColumns != nil {
      for x in vertical.penalties.indices where vertical.penalties[x] != 0 {
        if abs(tiltedColumns!.tracks[height / 2].distance(x)) <= Float(step) { vertical.penalties[x] = 0 }
      }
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
        let h = horizontal.penalties[y] != 0 ? horizontal.gains[y] : SIMD3(repeating: 1)
        let v = vertical.penalties[x] != 0 ? vertical.gains[x] : SIMD3(repeating: 1)
        let gain = h * v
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
  func findInk(_ rgb: [SIMD3<Float>], paper: [SIMD3<Float>], illumination: [SIMD3<Float>], samples: [UInt8], dimming: [UInt8],
               rulePenalty: [UInt8], level: Int, evidence: inout [SIMD3<Float>],
               candidate: inout [UInt8], ink: inout [UInt8], pencil: inout [UInt8],
               queue: inout [Int], ticket: CutoutTicket) -> Int? {
    // Normalization also amplifies noise in shade. Keep the detector's
    // confidence in camera units and measure uncertainty across the field.
    func cameraDeficit(_ i: Int) -> SIMD3<Float> { (paper[i] - rgb[i]) * (illumination[i] / 235) }
    func cameraPaper(_ i: Int) -> SIMD3<Float> { paper[i] * (illumination[i] / 235) }
    for i in rgb.indices { evidence[i] = cutoutResidual(cameraDeficit(i)) }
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
        let slope = (cameraPaper(index(x - 6, y)) + cameraPaper(index(x + 6, y))
          + cameraPaper(index(x, y - 6)) + cameraPaper(index(x, y + 6))) / 4
        let drift = slope - cameraPaper(i)
        let local = cutoutStrength(box[i])
        // A real illumination step raises luminance uncertainty more than
        // chroma uncertainty. Do not relax confidence around printed lines.
        let colorLed = local > box[i].x && rulePenalty[i] == 0 && dimming[i] != 0
        let opponentDrift = cutoutResidual(drift)
        let spread = colorLed ? max(abs(opponentDrift.y), abs(opponentDrift.z)) : cutoutMagnitude(drift)
        let uncertainty = min(10, spread * 0.72) + Float(rulePenalty[i])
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
        let deficit = cameraDeficit(i).max()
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
        let core = queue.count(where: { cameraDeficit($0).max() >= floor })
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
