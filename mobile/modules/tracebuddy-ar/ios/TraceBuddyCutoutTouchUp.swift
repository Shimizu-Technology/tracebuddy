import Foundation

/// Edits use page coordinates, even where the automatic cutout has no pixels.
/// The only image produced here is a draft in the vault.
enum TraceBuddyCutoutTouchUp {
  static let side = 12
  static let count = side * side
  static let fineSide = side * 3
  static let editCount = count + fineSide * fineSide

  enum Edit: Int {
    case automatic, keep, remove, photo, paper
  }

  private static func wipe<T>(_ values: inout [T]) {
    values.withUnsafeMutableBytes { if let base = $0.baseAddress { traceBuddyZero(base, $0.count) } }
  }

  /// Split kept pixels by local colour and contrast before following the
  /// connected paper under a selected square. A coloured wash, a pencil
  /// ridge and the few pixels around either stay outside the paper layer.
  private static func paperComponents(_ job: TraceBuddyCutoutEditJob<TraceBuddyPaperPixels>,
                                      base: TraceBuddyPaperPixels, edits: [Edit]) -> [UInt8]? {
    let width = job.page.width, height = job.page.height
    let grid = CutoutGrid(width: width, height: height)
    let left = Int(job.origin.x), top = Int(job.origin.y)
    guard var samples = TraceBuddyPaperSamples(page: job.page, side: 24) else { return nil }
    defer { samples.wipe() }
    let paper = samples.reference()
    let saturated = paper.max() - paper.min() > 90
    let pigmentNoise: Float = saturated ? 8 : 6
    let weights = SIMD3(max(0, paper.x - 23), max(0, paper.y - 23), max(0, paper.z - 23))
    let squared = (paper * weights).sum()
    var removed = [UInt8](repeating: 0, count: width * height)
    guard squared > 0 else { return removed }

    var horizontal = [SIMD3<Float>](repeating: .zero, count: removed.count)
    var light = [Float](repeating: 0, count: removed.count)
    var protected = removed
    var spread = removed
    var candidates = removed
    var queue: [Int] = []
    defer {
      wipe(&horizontal)
      wipe(&light)
      wipe(&protected)
      wipe(&spread)
      wipe(&candidates)
      wipe(&queue)
    }
    for y in 0..<height {
      guard !job.ticket.isCancelled, job.page.withPixels({ bytes -> Void in
        func pixel(_ x: Int) -> SIMD3<Float> {
          let p = bytes + grid.index(x, y) * 4
          return SIMD3(Float(p[0]), Float(p[1]), Float(p[2]))
        }
        var sum = SIMD3<Float>.zero
        for x in -2...2 { sum += pixel(x) }
        for x in 0..<width {
          horizontal[y * width + x] = sum
          sum += pixel(x + 3) - pixel(x - 2)
        }
      }) != nil else { return nil }
    }
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        let mean = (horizontal[grid.index(x, y - 2)] + horizontal[grid.index(x, y - 1)] + horizontal[i]
          + horizontal[grid.index(x, y + 1)] + horizontal[grid.index(x, y + 2)]) / 25
        let gain = (mean * weights).sum() / squared
        let pigment = mean - paper * gain
        light[i] = gain * paper.max()
        if max(abs(pigment.x), abs(pigment.y), abs(pigment.z)) > pigmentNoise { protected[i] = 1 }
      }
    }
    let directions = [(1, 0), (0, 1), (1, 1), (1, -1)]
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width where protected[y * width + x] == 0 {
        let i = y * width + x
        for (dx, dy) in directions {
          if [4, 5].contains(where: { r in
            min(light[grid.index(x - r * dx, y - r * dy)], light[grid.index(x + r * dx, y + r * dy)]) > light[i] + 7
          }) {
            protected[i] = 1
            break
          }
        }
      }
    }
    // Expand the protection over the antialiasing skirt of a stroke.
    let skirt = saturated ? 4 : 3
    for y in 0..<height {
      for x in 0..<width {
        if (-skirt...skirt).contains(where: { protected[grid.index(x + $0, y)] != 0 }) { spread[y * width + x] = 1 }
      }
    }
    for y in 0..<base.height {
      guard !job.ticket.isCancelled, base.withPixels({ bytes -> Void in
        for x in 0..<base.width where bytes[(y * base.width + x) * 4 + 3] != 0 {
          let i = (y + top) * width + left + x
          if !(-skirt...skirt).contains(where: { spread[grid.index(x + left, y + top + $0)] != 0 }) {
            candidates[i] = 1
          }
        }
      }) != nil else { return nil }
    }
    // A tap selects the dominant connected paper piece in that area.
    // Smaller, disconnected marks in the same square stay in the preview.
    var labels = [Int](repeating: 0, count: removed.count)
    var winningLabel = [Int](repeating: 0, count: edits.count)
    var winningMass = winningLabel
    var mass = winningLabel
    var occupied: [Int] = []
    var labelCount = 0
    defer {
      wipe(&labels)
      wipe(&winningLabel)
      wipe(&winningMass)
      wipe(&mass)
      wipe(&occupied)
    }
    func square(_ i: Int, side: Int) -> Int {
      (i / width * side / height) * side + (i % width * side / width)
    }
    func add(_ region: Int) {
      guard edits[region] == .paper else { return }
      if mass[region] == 0 { occupied.append(region) }
      mass[region] += 1
    }
    for i in candidates.indices where candidates[i] != 0 {
      _ = grid.collect(from: i, mask: &candidates, queue: &queue, diagonal: false, ticket: job.ticket)
      if job.ticket.isCancelled { return nil }
      labelCount += 1
      for pixel in queue {
        add(square(pixel, side: side))
        if edits.count == editCount { add(count + square(pixel, side: fineSide)) }
      }
      for region in occupied {
        if mass[region] > winningMass[region] {
          winningMass[region] = mass[region]
          winningLabel[region] = labelCount
        }
        mass[region] = 0
      }
      if !occupied.isEmpty {
        for pixel in queue { labels[pixel] = labelCount }
        occupied.removeAll(keepingCapacity: true)
      }
    }
    var selected = [Bool](repeating: false, count: labelCount + 1)
    defer { wipe(&selected) }
    for label in winningLabel where label != 0 { selected[label] = true }
    for i in labels.indices where selected[labels[i]] {
      removed[i] = 1
    }
    return removed
  }

  static func render(_ job: TraceBuddyCutoutEditJob<TraceBuddyPaperPixels>, edits: [Edit]) -> TraceBuddyCutoutExtraction {
    guard edits.count == count || edits.count == editCount, !job.ticket.isCancelled else { return .unavailable(.failed) }
    let width = job.page.width, height = job.page.height
    let left = Int(job.origin.x), top = Int(job.origin.y)
    var removed: [UInt8] = []
    defer { wipe(&removed) }
    if edits.contains(.paper), let base = job.base {
      guard let mask = paperComponents(job, base: base, edits: edits) else { return .unavailable(.failed) }
      removed = mask
    }
    var minX = width, minY = height, maxX = -1, maxY = -1
    let full = TraceBuddyPaperPixels(width: width, height: height) { out, row in
      for y in 0..<height {
        guard !job.ticket.isCancelled else { return false }
        let dest = out + y * row
        let baseY = y - top
        if let base = job.base, (0..<base.height).contains(baseY) {
          guard base.withPixels({ source in
            (dest + left * 4).update(from: source + baseY * base.width * 4, count: base.width * 4)
          }) != nil else { return false }
        }
        if !removed.isEmpty {
          for x in 0..<width where removed[y * width + x] != 0 {
            traceBuddyZero(dest + x * 4, 4)
          }
        }
        // Locks are held for at most one row, and never nested.
        func applyRow(side: Int, offset: Int) -> Bool {
          let rowStart = offset + y * side / height * side
          let edit = edits[rowStart..<(rowStart + side)]
          for (column, action) in edit.enumerated() where action != .automatic && action != .paper {
            let start = (column * width + side - 1) / side
            let end = ((column + 1) * width + side - 1) / side
            let bytes = dest + start * 4
            if action == .remove {
              traceBuddyZero(bytes, (end - start) * 4)
            } else if action == .photo {
              guard job.page.withPixels({ source in
                bytes.update(from: source + y * row + start * 4, count: (end - start) * 4)
              }) != nil else { return false }
            } else {
              guard job.recovery.withPixels({ source -> Void in
                for x in start..<end where dest[x * 4 + 3] == 0 {
                  (dest + x * 4).update(from: source + y * row + x * 4, count: 4)
                }
              }) != nil else { return false }
            }
          }
          return true
        }
        guard applyRow(side: side, offset: 0),
              edits.count == count || applyRow(side: fineSide, offset: count) else { return false }
        for x in 0..<width where dest[x * 4 + 3] != 0 {
          minX = min(minX, x)
          maxX = max(maxX, x)
          minY = min(minY, y)
          maxY = max(maxY, y)
        }
      }
      return true
    }
    guard let full else { return .unavailable(.failed) }
    defer { full.wipe() }
    guard maxX >= minX, maxY >= minY else { return .unavailable(.empty) }
    let pad = max(3, max(maxX - minX, maxY - minY) / 40)
    let x = max(0, minX - pad), y = max(0, minY - pad)
    let w = min(width, maxX + pad + 1) - x, h = min(height, maxY + pad + 1) - y
    guard let pixels = TraceBuddyPaperPixels(width: w, height: h, fill: { out, row in
      full.withPixels { source in
        for dy in 0..<h {
          if job.ticket.isCancelled { return false }
          (out + dy * row).update(from: source + ((y + dy) * width + x) * 4, count: row)
        }
        return true
      } ?? false
    }) else { return .unavailable(.failed) }
    return .ready(TraceBuddyCutout(pixels: pixels, left: x, top: y))
  }
}
