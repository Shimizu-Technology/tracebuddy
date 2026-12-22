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
    let step = max(6, min(width, height) / 43)
    var rgb = [UInt8](repeating: 0, count: count * 3)
    var paper = rgb
    var contrast = [UInt8](repeating: 0, count: count)
    var candidate = contrast
    var ink = contrast
    defer {
      cutoutWipe(&rgb)
      cutoutWipe(&paper)
      cutoutWipe(&contrast)
      cutoutWipe(&candidate)
      cutoutWipe(&ink)
    }
    for y in 0..<height {
      guard !ticket.isCancelled, withPixels({ source -> Void in
        for i in (y * width)..<((y + 1) * width) {
          for channel in 0..<3 { rgb[i * 3 + channel] = source[i * 4 + channel] }
        }
      }) != nil else { return .unavailable(.failed) }
    }
    guard image.estimatePaper(rgb, into: &paper, step: step, ticket: ticket) else { return .unavailable(.failed) }
    image.removeRules(from: &rgb, paper: paper, step: step)
    if ticket.isCancelled { return .unavailable(.failed) }

    let weak = [11, 8, 8][sensitivity]
    let strong = [23, 17, 13][sensitivity]
    for i in 0..<count {
      let shadowSlope = image.paperSlope(paper, at: i)
      contrast[i] = UInt8(max(0, cutoutContrast(rgb, paper, at: i * 3) - shadowSlope))
    }
    for i in 0..<count where contrast[i] >= weak {
      if contrast[i] >= strong {
        candidate[i] = 2
      } else {
        let supported = image.neighbors(i, diagonal: true).lazy.filter { contrast[$0] >= weak }.prefix(3).count == 3
        if supported { candidate[i] = 1 }
      }
    }
    // Count seeds per connected group. Stray strong pixels can no longer
    // promote thousands of weak paper pixels across the whole crop.
    let minArea = max(3, step * step / 45)
    let minSeeds = max(2, minArea / 2)
    var foreground = 0
    var queue: [Int] = []
    for i in 0..<count where candidate[i] != 0 {
      let seeds = image.collect(from: i, mask: &candidate, queue: &queue, diagonal: true, ticket: ticket)
      if ticket.isCancelled { return .unavailable(.failed) }
      guard queue.count >= minArea, seeds >= minSeeds else { continue }
      foreground += queue.count
      for pixel in queue { ink[pixel] = 1 }
    }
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
    for i in 0..<count { candidate[i] = ink[i] == 1 && contrast[i] >= 24 ? 0 : 1 }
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
          for c in 0..<3 {
            let k = i * 3 + c
            target[c] = ink[i] == 3 ? 255 : UInt8(min(255, Int(rgb[k]) * 255 / max(1, Int(paper[k]))))
          }
          target[3] = 255
        }
      }
      return true
    }) else { return .unavailable(.failed) }
    return .ready(TraceBuddyCutout(pixels: pixels, left: left, top: top))
  }
}

private func cutoutContrast(_ rgb: [UInt8], _ paper: [UInt8], at i: Int) -> Int {
  let r = Int(paper[i]) - Int(rgb[i])
  let g = Int(paper[i + 1]) - Int(rgb[i + 1])
  let b = Int(paper[i + 2]) - Int(rgb[i + 2])
  return max(r, g, b)
}

private func cutoutWipe(_ values: inout [UInt8]) {
  values.withUnsafeMutableBytes { if let base = $0.baseAddress { traceBuddyZero(base, $0.count) } }
}

private struct CutoutGrid {
  let width: Int
  let height: Int

  /// The 75th percentile of small tiles is insensitive to bright halos and dark
  /// strokes. Only a chromatic dip supported by both axes borrows from farther
  /// tiles, so solid crayon can be detected without flattening a lighting ramp.
  func estimatePaper(_ rgb: [UInt8], into paper: inout [UInt8], step: Int,
                     ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> Bool {
    let cols = (width + step - 1) / step
    let rows = (height + step - 1) / step
    var tiles = [UInt8](repeating: 0, count: cols * rows * 3)
    var corrected = tiles, horizontal = tiles, vertical = tiles, scratch = tiles
    defer {
      cutoutWipe(&tiles)
      cutoutWipe(&corrected)
      cutoutWipe(&horizontal)
      cutoutWipe(&vertical)
      cutoutWipe(&scratch)
    }
    var hist = [Int](repeating: 0, count: 256 * 3)
    for row in 0..<rows {
      if ticket.isCancelled { return false }
      let y = row * step, yEnd = min(height, y + step)
      for col in 0..<cols {
        let x = col * step, xEnd = min(width, x + step)
        hist.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
        for yy in y..<yEnd {
          for xx in x..<xEnd {
            let i = (yy * width + xx) * 3
            for c in 0..<3 { hist[c * 256 + Int(rgb[i + c])] += 1 }
          }
        }
        let rank = ((yEnd - y) * (xEnd - x) * 3) / 4
        for c in 0..<3 {
          tiles[(row * cols + col) * 3 + c] = UInt8(percentile(hist, offset: c * 256, size: 256, rank: rank))
        }
      }
    }
    let radius = max(5, 55 / step)
    tileExtrema(tiles, into: &scratch, lines: rows, length: cols, strideBy: 1, radius: radius, dilate: true)
    tileExtrema(scratch, into: &horizontal, lines: rows, length: cols, strideBy: 1, radius: radius, dilate: false)
    tileExtrema(tiles, into: &scratch, lines: cols, length: rows, strideBy: cols, radius: radius, dilate: true)
    tileExtrema(scratch, into: &vertical, lines: cols, length: rows, strideBy: cols, radius: radius, dilate: false)
    for i in stride(from: 0, to: tiles.count, by: 3) {
      let r = Int(min(horizontal[i], vertical[i])) - Int(tiles[i])
      let g = Int(min(horizontal[i + 1], vertical[i + 1])) - Int(tiles[i + 1])
      let b = Int(min(horizontal[i + 2], vertical[i + 2])) - Int(tiles[i + 2])
      let change = max(r, g, b) - min(r, g, b) > 12 && min(r, g, b) <= 12
      for c in 0..<3 { corrected[i + c] = change ? min(horizontal[i + c], vertical[i + c]) : tiles[i + c] }
    }
    let xs = axisWeights(size: width, step: step, tiles: cols)
    let ys = axisWeights(size: height, step: step, tiles: rows)
    for y in 0..<height {
      if ticket.isCancelled { return false }
      let (ay, by, wy) = ys[y]
      for x in 0..<width {
        let (ax, bx, wx) = xs[x]
        for c in 0..<3 {
          let upper = Float(corrected[(ay * cols + ax) * 3 + c]) * (1 - wx) + Float(corrected[(ay * cols + bx) * 3 + c]) * wx
          let lower = Float(corrected[(by * cols + ax) * 3 + c]) * (1 - wx) + Float(corrected[(by * cols + bx) * 3 + c]) * wx
          paper[(y * width + x) * 3 + c] = UInt8((upper * (1 - wy) + lower * wy).rounded())
        }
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

  private func axisWeights(size: Int, step: Int, tiles: Int) -> [(Int, Int, Float)] {
    var lower = 0
    let centers = (0..<tiles).map { tile -> Float in
      let start = tile * step
      return Float(start + min(size, start + step) - 1) / 2
    }
    return (0..<size).map { coordinate in
      let value = Float(coordinate)
      while lower + 1 < tiles && value > centers[lower + 1] { lower += 1 }
      let upper = min(tiles - 1, lower + 1)
      let weight: Float = lower == upper ? 0 : max(0, (value - centers[lower]) / (centers[upper] - centers[lower]))
      return (lower, upper, weight)
    }
  }

  private func tileExtrema(_ input: [UInt8], into out: inout [UInt8], lines: Int, length: Int,
                           strideBy: Int, radius: Int, dilate: Bool) {
    for line in 0..<lines {
      let origin = strideBy == 1 ? line * length : line
      for x in 0..<length {
        for c in 0..<3 {
          var value: UInt8 = dilate ? 0 : 255
          for sample in max(0, x - radius)...min(length - 1, x + radius) {
            let next = input[(origin + sample * strideBy) * 3 + c]
            value = dilate ? max(value, next) : min(value, next)
          }
          out[(origin + x * strideBy) * 3 + c] = value
        }
      }
    }
  }

  /// Recover paper ruling from repeated, thin bands that run across most of the
  /// crop. Undo the median tint on each band instead of erasing its crossings.
  func removeRules(from rgb: inout [UInt8], paper: [UInt8], step: Int) {
    let h = ruleBands(rgb, paper: paper, lines: height, length: width, strideBy: 1, maxThickness: max(3, step / 2))
    let positions = h.map(\.lowerBound)
    let gaps = zip(positions.dropFirst(), positions).map { $0 - $1 }
    guard zip(gaps, gaps.dropFirst()).contains(where: { abs($0 - $1) <= max(2, min($0, $1) / 8) }) else { return }
    let v = ruleBands(rgb, paper: paper, lines: width, length: height, strideBy: width, maxThickness: max(3, step / 2 + 1))
    correctRules(&rgb, paper: paper, bands: h, lines: height, length: width, strideBy: 1)
    correctRules(&rgb, paper: paper, bands: v, lines: width, length: height, strideBy: width)
  }

  private func ruleBands(_ rgb: [UInt8], paper: [UInt8], lines: Int, length: Int, strideBy: Int,
                         maxThickness: Int) -> [ClosedRange<Int>] {
    var groups: [ClosedRange<Int>] = []
    var start: Int?
    for line in 0..<lines {
      let first = strideBy == 1 ? line * length : line
      var darker = 0
      for sample in 0..<length {
        let i = (first + sample * strideBy) * 3
        if cutoutContrast(rgb, paper, at: i) > 7 {
          darker += 1
        }
      }
      if darker * 100 > length * 57 {
        if start == nil { start = line }
      } else if let first = start {
        if line - first <= maxThickness { groups.append(first...(line - 1)) }
        start = nil
      }
    }
    return groups
  }

  private func correctRules(_ rgb: inout [UInt8], paper: [UInt8], bands: [ClosedRange<Int>],
                            lines: Int, length: Int, strideBy: Int) {
    var hist = [Int](repeating: 0, count: 512)
    var last = -1
    for band in bands {
      // Include the narrow bright and dark halos from in-camera sharpening.
      let firstLine = max(last + 1, band.lowerBound - 3)
      let end = min(lines - 1, band.upperBound + 3)
      guard firstLine <= end else { continue }
      last = end
      for line in firstLine...end {
        let first = strideBy == 1 ? line * length : line
        for c in 0..<3 {
          hist.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
          for sample in 0..<length {
            let i = (first + sample * strideBy) * 3 + c
            hist[min(511, Int(rgb[i]) * 256 / max(1, Int(paper[i])))] += 1
          }
          let gain = min(271, max(115, percentile(hist, offset: 0, size: 512, rank: length * 54 / 100)))
          for sample in 0..<length {
            let i = (first + sample * strideBy) * 3 + c
            rgb[i] = UInt8(min(255, (Int(rgb[i]) * 256 + gain / 2) / gain))
          }
        }
      }
    }
  }

  /// Leave a larger margin for interpolation error at the edge of a shadow.
  func paperSlope(_ paper: [UInt8], at i: Int) -> Int {
    let x = i % width, y = i / width
    let a = (y * width + max(0, x - 3)) * 3
    let b = (y * width + min(width - 1, x + 3)) * 3
    let c = (max(0, y - 3) * width + x) * 3
    let d = (min(height - 1, y + 3) * width + x) * 3
    var maximum = 0
    for channel in 0..<3 {
      let horizontal = abs(Int(paper[a + channel]) - Int(paper[b + channel]))
      let vertical = abs(Int(paper[c + channel]) - Int(paper[d + channel]))
      maximum = max(maximum, horizontal, vertical)
    }
    return maximum > 7 ? min(8, maximum / 2) : 0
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
