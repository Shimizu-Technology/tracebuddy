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
  static func paperShade(_ job: TraceBuddyCutoutEditJob<TraceBuddyPaperPixels>, base: TraceBuddyPaperPixels) -> PaperShade? {
    let width = job.page.width, height = job.page.height
    let grid = CutoutGrid(width: width, height: height)
    let left = Int(job.origin.x), top = Int(job.origin.y)
    guard var samples = TraceBuddyPaperSamples(page: job.page, side: 24) else { return nil }
    defer { samples.wipe() }
    let paper = samples.reference()
    let saturated = paper.max() - paper.min() > 90
    let weights = SIMD3(max(0, paper.x - 23), max(0, paper.y - 23), max(0, paper.z - 23))
    let squared = (paper * weights).sum()
    let white = paper.max()
    let empty = [UInt8](repeating: 0, count: width * height)
    guard squared > 0 else { return PaperShade(width: width, height: height, labels: [], canExtend: false) }

    var rgb = [SIMD3<Float>](repeating: .zero, count: empty.count)
    var horizontal = rgb
    var rawLight = [Float](repeating: 0, count: empty.count)
    var light = rawLight
    var previewDeficit = rawLight
    var protected = empty
    var spread = empty
    var candidates = empty
    var opaque = empty
    var ruleEvidence = empty
    var queue: [Int] = []
    defer {
      wipe(&rgb)
      wipe(&horizontal)
      wipe(&rawLight)
      wipe(&light)
      wipe(&previewDeficit)
      wipe(&protected)
      wipe(&spread)
      wipe(&candidates)
      wipe(&opaque)
      wipe(&ruleEvidence)
      wipe(&queue)
    }
    for y in 0..<height {
      guard !job.ticket.isCancelled, job.page.withPixels({ bytes -> Void in
        for i in (y * width)..<((y + 1) * width) {
          let p = bytes + i * 4
          let sample = SIMD3(Float(p[0]), Float(p[1]), Float(p[2]))
          rgb[i] = sample
          rawLight[i] = (sample * weights).sum() * white / squared
        }
      }) != nil else { return nil }
    }

    // Correct the known printed tracks before measuring local tone. The
    // correction uses the same phase across many lines on exposed paper,
    // so a pencil stroke crossing one rule remains a local deficit.
    let rowTracks = grid.touchUpRuleTracks(rawLight, vertical: false)
    let columnTracks = grid.touchUpRuleTracks(rawLight, vertical: true)
    var rowGain = ruleGain(rgb, light: rawLight, grid: grid, tracks: rowTracks, vertical: false)
    var columnGain = ruleGain(rgb, light: rawLight, grid: grid, tracks: columnTracks, vertical: true)
    defer { wipe(&rowGain); wipe(&columnGain) }
    func gain(_ position: Int, track: CutoutGrid.RuleTrack?, profile: [SIMD3<Float>]) -> SIMD3<Float> {
      guard let track else { return SIMD3(repeating: 1) }
      let slot = Int((track.distance(position) * 2).rounded()) + 8
      return profile.indices.contains(slot) ? profile[slot] : SIMD3(repeating: 1)
    }
    // Compare a candidate's line contrast with the printed line on the
    // rest of the sheet. The rule is visible at the same relative contrast
    // through shade. An opaque fill reduces or hides that contrast.
    for y in 0..<height where rowTracks != nil || columnTracks != nil {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        func vote(_ track: CutoutGrid.RuleTrack?, at position: Int, a: Int, b: Int, profile: [SIMD3<Float>]) -> UInt8 {
          guard let track, abs(track.distance(position)) <= 1.5,
                abs(rawLight[a] - rawLight[b]) < 8 else { return 0 }
          let flank = (rawLight[a] + rawLight[b]) / 2
          guard flank > white * 0.59 else { return 0 }
          let estimate = (gain(position, track: track, profile: profile) * paper * weights).sum() / squared
          let delta = 1 - estimate
          guard delta >= 0.025 else { return 0 }
          let actual = 1 - rawLight[i] / flank
          return abs(actual - delta) < max(0.015, delta * 0.35) ? 1 : 0
        }
        if rowTracks != nil && abs(columnTracks?[y].distance(x) ?? 3) > 2 {
          ruleEvidence[i] = vote(rowTracks?[x], at: y, a: grid.index(x, y - 4),
                                 b: grid.index(x, y + 4), profile: rowGain)
        }
        if columnTracks != nil && abs(rowTracks?[x].distance(y) ?? 3) > 2 {
          ruleEvidence[i] |= vote(columnTracks?[y], at: x, a: grid.index(x - 4, y),
                                  b: grid.index(x + 4, y), profile: columnGain)
        }
      }
    }
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        let row = gain(y, track: rowTracks?[x], profile: rowGain)
        let column = gain(x, track: columnTracks?[y], profile: columnGain)
        rgb[i] /= row * column
        rawLight[i] = (rgb[i] * weights).sum() * white / squared
      }
      var sum = SIMD3<Float>.zero
      for x in -2...2 { sum += rgb[grid.index(x, y)] }
      for x in 0..<width {
        horizontal[y * width + x] = sum
        sum += rgb[grid.index(x + 3, y)] - rgb[grid.index(x - 2, y)]
      }
    }
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        let mean = (horizontal[grid.index(x, y - 2)] + horizontal[grid.index(x, y - 1)] + horizontal[i]
          + horizontal[grid.index(x, y + 1)] + horizontal[grid.index(x, y + 2)]) / 25
        let gain = (mean * weights).sum() / squared
        let pigment = mean - paper * gain
        light[i] = gain * white
        if gain < (saturated ? 0.625 : 0.58) || max(abs(pigment.x), abs(pigment.y), abs(pigment.z)) > (saturated ? 8 : 3.5) {
          protected[i] = 1
        }
      }
    }
    wipe(&rgb)
    rgb.removeAll()
    wipe(&horizontal)
    horizontal.removeAll()
    // A broad band of grey reaches both sides of the sheet and becomes
    // lighter again before the top and bottom. Ruling can break a painted
    // band into pieces, but those pieces still share the same band.
    func fullWidthBand(at y: Int) -> Bool {
      let flank = height / 10
      guard flank >= 8, y >= flank, y < height - flank else { return false }
      for mark in [1, 3, 5, 7, 9] {
        let x = width * mark / 10
        let middle = light[grid.index(x, y)]
        let above = light[grid.index(x, y - flank)], below = light[grid.index(x, y + flank)]
        if min(above, below) - middle < white * 0.085 { return false }
      }
      return true
    }
    var bandRows = [Bool](repeating: false, count: height)
    defer { wipe(&bandRows) }
    let bandMargin = height / 14
    for y in stride(from: bandMargin, to: height - bandMargin, by: 5) where fullWidthBand(at: y) {
      for row in (y - bandMargin)...(y + bandMargin) { bandRows[row] = true }
    }
    let directions = [(1, 0), (0, 1), (1, 1), (1, -1)]
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width where protected[y * width + x] == 0 {
        let i = y * width + x
        for (dx, dy) in directions {
          let darkRidge = [4, 5, 7].contains { r in
            let before = grid.index(x - r * dx, y - r * dy)
            let after = grid.index(x + r * dx, y + r * dy)
            return min(light[before], light[after]) > light[i] + 5.5
          }
          let before = grid.index(x - 5 * dx, y - 5 * dy)
          let after = grid.index(x + 5 * dx, y + 5 * dy)
          let contrast = max(light[before], light[after]) - light[i]
          if darkRidge || (contrast > 10 && contrast < 38) { protected[i] = 1; break }
        }
      }
    }
    for y in 0..<base.height {
      guard !job.ticket.isCancelled, base.withPixels({ bytes -> Void in
        for x in 0..<base.width where bytes[(y * base.width + x) * 4 + 3] != 0 {
          let i = (y + top) * width + left + x
          let at = (y * base.width + x) * 4
          let tone = (Float(bytes[at]) + Float(bytes[at + 1]) + Float(bytes[at + 2])) / 3
          opaque[i] = 1
          previewDeficit[i] = rawLight[i] * 255 / white - tone
        }
      }) != nil else { return nil }
    }
    // The extractor's pencil matte carries extra pigment into faint
    // fringes. Preserve that local deficit even when ruling or camera blur
    // makes the fringe difficult to distinguish in the source alone.
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        guard rowTracks == nil, columnTracks == nil, opaque[i] != 0, protected[i] == 0 else { continue }
        for (dx, dy) in directions {
          let a = grid.index(x - dx * 5, y - dy * 5), b = grid.index(x + dx * 5, y + dy * 5)
          if opaque[a] != 0, opaque[b] != 0, previewDeficit[i] > max(previewDeficit[a], previewDeficit[b]) + 11 {
            protected[i] = 1
            break
          }
        }
      }
    }
    // Keep the antialiasing skirt of a stroke or colour boundary, including
    // a faint pencil tip beyond the part that still has a visible ridge.
    let skirt = saturated ? 9 : 7
    for y in 0..<height {
      for x in 0..<width {
        if (-skirt...skirt).contains(where: { protected[grid.index(x + $0, y)] != 0 }) { spread[y * width + x] = 1 }
      }
    }
    for y in 0..<height {
      if job.ticket.isCancelled { return nil }
      for x in 0..<width {
        let i = y * width + x
        if !bandRows[y], opaque[i] != 0, light[i] <= white * 0.97,
           !(-skirt...skirt).contains(where: { spread[grid.index(x, y + $0)] != 0 }) {
          candidates[i] = 1
        }
      }
    }
    var labels = [Int32](repeating: 0, count: empty.count)
    var labelCount: Int32 = 0
    var delivered = false
    defer { if !delivered { wipe(&labels) } }
    for i in candidates.indices where candidates[i] == 1 {
      wipe(&queue)
      queue.removeAll(keepingCapacity: true)
      queue.append(i)
      candidates[i] = 2
      var front = 0
      while front < queue.count {
        if front % 1024 == 0 && job.ticket.isCancelled { return nil }
        let pixel = queue[front]
        front += 1
        for next in grid.neighbors(pixel, diagonal: false) where candidates[next] == 1 {
          // A cast shadow may slope across a sheet. A sudden change to a
          // different tone is a boundary, even when both tones are grey.
          if abs(light[pixel] - light[next]) <= 7 {
            candidates[next] = 2
            queue.append(next)
          }
        }
      }
      let matchedRules = queue.count(where: { ruleEvidence[$0] != 0 })
      let ruledSurface = matchedRules >= 48 && matchedRules * 32 >= queue.count
      guard shadeSurface(queue, light: light, rawLight: rawLight, grid: grid,
                         white: white, ruledSurface: ruledSurface) else { continue }
      labelCount += 1
      for pixel in queue where opaque[pixel] != 0 { labels[pixel] = labelCount }
    }
    // Rejoin narrow gaps left by printed lines and include a shade's
    // brighter fringe where it runs out into already transparent paper.
    // Neither operation can cross a protected ink pixel.
    var joined = labels
    for y in 0..<height {
      if job.ticket.isCancelled { wipe(&joined); return nil }
      for x in 0..<width {
        let i = y * width + x
        guard !bandRows[y], opaque[i] != 0, labels[i] == 0, protected[i] == 0 else { continue }
        if (-skirt...skirt).contains(where: { dy in
          spread[grid.index(x, y + dy)] != 0
        }) { continue }
        for (dx, dy) in directions {
          for radius in [3, 5, 7] {
            let a = grid.index(x - radius * dx, y - radius * dy)
            let b = grid.index(x + radius * dx, y + radius * dy)
            if labels[a] != 0, labels[a] == labels[b], abs(light[a] - light[b]) < 7,
               abs((light[a] + light[b]) / 2 - light[i]) < 3 {
              joined[i] = labels[a]
              break
            }
            // Require a lighter path to the clear side of the boundary.
            // A darker or coloured mark next to the shade is not a fringe.
            for (inside, outside) in [(a, b), (b, a)] {
              if labels[inside] != 0, opaque[outside] == 0, protected[outside] == 0,
                 light[inside] + 1.5 < light[i], light[i] + 2 < light[outside],
                 abs((light[inside] + light[outside]) / 2 - light[i]) < 10 {
                joined[i] = labels[inside]
              }
            }
            if joined[i] != 0 { break }
          }
          if joined[i] != 0 { break }
        }
      }
    }
    wipe(&labels)
    labels = joined
    delivered = true
    return PaperShade(width: width, height: height, labels: labels, canExtend: !saturated)
  }

  /// A neutral component is ambiguous until it has the shape of a cast
  /// surface. Isolated, irregular paint and outlined rectangles stay put.
  private static func shadeSurface(_ pixels: [Int], light: [Float], rawLight: [Float],
                                   grid: CutoutGrid, white: Float, ruledSurface: Bool) -> Bool {
    let width = grid.width, height = grid.height
    guard pixels.count >= max(35, width * height / 760) else { return false }
    var starts = [Int](repeating: width, count: height)
    var ends = [Int](repeating: -1, count: height)
    var tops = [Int](repeating: height, count: width)
    var bottoms = [Int](repeating: -1, count: width)
    var low = white, high: Float = 0
    var leftmost = width, rightmost = 0, topmost = height, bottommost = 0
    var edges = SIMD4<Int32>(repeating: 0)
    defer { wipe(&starts); wipe(&ends); wipe(&tops); wipe(&bottoms) }
    for i in pixels {
      let y = i / width, x = i % width
      starts[y] = min(starts[y], x)
      ends[y] = max(ends[y], x)
      tops[x] = min(tops[x], y)
      bottoms[x] = max(bottoms[x], y)
      leftmost = min(leftmost, x)
      rightmost = max(rightmost, x)
      topmost = min(topmost, y)
      bottommost = max(bottommost, y)
      low = min(low, light[i])
      high = max(high, light[i])
      if y < 2 { edges.x += 1 }
      if y >= height - 2 { edges.y += 1 }
      if x < 2 { edges.z += 1 }
      if x >= width - 2 { edges.w += 1 }
    }
    // Diffuse shade enters from a page edge and brightens smoothly into
    // the sheet. A stripe crossing the whole page supplies no such cue.
    let entersEdge = max(edges.x, edges.y) > width / 4 || max(edges.z, edges.w) > height / 4
    let spansAcross = leftmost <= width / 20 && rightmost >= width * 19 / 20
    let spansDown = topmost <= height / 20 && bottommost >= height * 19 / 20
    let spansPage = (spansAcross && max(edges.x, edges.y) < width / 10)
      || (spansDown && max(edges.z, edges.w) < height / 10)
    if spansPage || pixels.count < width * height / 100 { return false }
    // Look for a penumbra on this component's own boundary. A cast shadow
    // elsewhere on the page says nothing about a solid grey shape here.
    func hasLocalTransition(_ edge: [Int], across: Int, direction: Int, vertical: Bool) -> Bool {
      let reach = min(28, max(12, across / 24))
      var matches = 0
      for along in stride(from: 4, to: edge.count - 4, by: 4) {
        let start = edge[along]
        guard (0..<across).contains(start) else { continue }
        func tone(_ position: Int) -> Float {
          var total: Float = 0
          for offset in -2...2 {
            let parallel = along + offset
            total += rawLight[vertical ? grid.index(parallel, position) : grid.index(position, parallel)]
          }
          return total / 5
        }
        for distance in -2...reach {
          let a = start + direction * distance
          let b = a + direction * 5
          guard (0..<across).contains(a), (0..<across).contains(b) else { continue }
          let dark = tone(a), lit = tone(b), rise = lit - dark
          guard rise > white * 0.065, lit > white * 0.75 else { continue }
          var gradual = 0
          var previous = dark
          var sharp = false
          for step in 1...5 {
            let value = tone(a + direction * step)
            let diff = value - previous
            if diff > rise * 0.11 { gradual += 1 }
            if diff > rise * 0.53 || diff < -rise * 0.16 { sharp = true; break }
            previous = value
          }
          if !sharp && gradual >= 3 { matches += 1; break }
        }
        if matches >= 5 { return true }
      }
      return false
    }
    let localShade = hasLocalTransition(starts, across: width, direction: -1, vertical: false)
      || hasLocalTransition(ends, across: width, direction: 1, vertical: false)
      || hasLocalTransition(tops, across: height, direction: -1, vertical: true)
      || hasLocalTransition(bottoms, across: height, direction: 1, vertical: true)
    let diffuse = entersEdge && high - low > white * 0.09
    guard localShade || (diffuse && ruledSurface) else { return false }
    if entersEdge { return true }

    var outline: [SIMD2<Int32>] = []
    var darkLeft = 0, darkRight = 0
    defer { wipe(&outline) }
    for y in starts.indices where starts[y] <= ends[y] {
      let left = starts[y], right = ends[y]
      outline.append(SIMD2(Int32(left), Int32(y)))
      outline.append(SIMD2(Int32(right), Int32(y)))
      func hasOutline(_ x: Int, direction: Int) -> Bool {
        let inside = light[grid.index(x, y)]
        return (2...15).contains { distance in
          rawLight[grid.index(x + direction * distance, y)] < inside - 25
        }
      }
      if hasOutline(left, direction: -1) { darkLeft += 1 }
      if hasOutline(right, direction: 1) { darkRight += 1 }
    }
    // An often darker border is evidence of an outline drawn around the fill.
    guard outline.count >= 12, min(darkLeft, darkRight) * 7 < outline.count else { return false }
    outline.sort { $0.x == $1.x ? $0.y < $1.y : $0.x < $1.x }
    func hull(_ points: some Sequence<SIMD2<Int32>>) -> [SIMD2<Int32>] {
      var edge: [SIMD2<Int32>] = []
      for next in points {
        while edge.count >= 2 {
          let a = edge[edge.count - 2], b = edge[edge.count - 1]
          let ab = b &- a, an = next &- a
          if ab.x * an.y - ab.y * an.x > 0 { break }
          edge[edge.count - 1] = .zero
          edge.removeLast()
        }
        edge.append(next)
      }
      return edge
    }
    var front = hull(outline), back = hull(outline.reversed())
    defer { wipe(&front); wipe(&back) }
    guard front.count + back.count >= 5 else { return false }
    var corners = Array(front.dropLast())
    corners.append(contentsOf: back.dropLast())
    defer { wipe(&corners) }
    var area: Int32 = 0
    for i in corners.indices {
      let a = corners[i], b = corners[(i + 1) % corners.count]
      area += a.x * b.y - a.y * b.x
    }
    // Rectangular objects can block light even when art cuts a hole in
    // their shadow. Check the silhouette instead of filling those holes.
    for step in 0..<18 {
      let angle = Float(step) * .pi / 36
      let dx = cos(angle), dy = sin(angle)
      var low = SIMD2<Float>(repeating: .infinity)
      var high = SIMD2<Float>(repeating: -.infinity)
      for point in corners {
        let x = Float(point.x), y = Float(point.y)
        let projected = SIMD2(x * dx + y * dy, y * dx - x * dy)
        low = pointwiseMin(low, projected)
        high = pointwiseMax(high, projected)
      }
      let extent = high - low
      let minimumCoverage: Float = ruledSurface ? 0.83 : 0.86
      if Float(abs(area)) > 2 * minimumCoverage * extent.x * extent.y { return true }
    }
    return false
  }

  struct PaperShade {
    let width: Int
    let height: Int
    private(set) var labels: [Int32]
    let canExtend: Bool

    mutating func wipe() { TraceBuddyCutoutTouchUp.wipe(&labels) }

    func mask(for edits: [Edit], regions: Range<Int>? = nil, ticket: CutoutTicket? = nil) -> [UInt8] {
      var removed = [UInt8](repeating: 0, count: labels.count)
      guard !labels.isEmpty else { return removed }
      var counts: [Int32: Int] = [:]
      for index in (regions ?? edits.indices) where edits[index] == .paper {
        let size = index < count ? side : fineSide
        let cell = index < count ? index : index - count
        let col = cell % size, row = cell / size
        func bounds(_ cell: Int, length: Int, padding: Int) -> Range<Int> {
          let start = max(0, cell - padding), end = min(size, cell + 1 + padding)
          return (start * length + size - 1) / size..<(end * length + size - 1) / size
        }
        counts.removeAll(keepingCapacity: true)
        for y in bounds(row, length: height, padding: 0) {
          if ticket?.isCancelled == true { TraceBuddyCutoutTouchUp.wipe(&removed); return [] }
          for x in bounds(col, length: width, padding: 0) {
            let label = labels[y * width + x]
            if label != 0 { counts[label, default: 0] += 1 }
          }
        }
        guard let winner = counts.max(by: { a, b in
          a.value == b.value ? a.key > b.key : a.value < b.value
        })?.key else { continue }
        // Keep the expansion local to the selected area. In the magnified
        // editor, the same action covers a smaller neighbourhood.
        // Strongly tinted stock can shift hue in deep shade. Keep that
        // less certain identification inside the area explicitly picked.
        let margin = canExtend ? (size == side ? 5 : 2) : 0
        for y in bounds(row, length: height, padding: margin) {
          if ticket?.isCancelled == true { TraceBuddyCutoutTouchUp.wipe(&removed); return [] }
          for x in bounds(col, length: width, padding: margin) where labels[y * width + x] == winner {
            removed[y * width + x] = 1
          }
        }
      }
      return removed
    }
  }

  private static func ruleGain(_ rgb: [SIMD3<Float>], light: [Float], grid: CutoutGrid,
                               tracks: [CutoutGrid.RuleTrack]?, vertical: Bool) -> [SIMD3<Float>] {
    guard let tracks else { return [] }
    let across = vertical ? grid.width : grid.height
    var bins = [[SIMD3<Float>]](repeating: [], count: 17)
    defer { for i in bins.indices { wipe(&bins[i]) } }
    func pixel(_ position: Int, _ along: Int) -> Int { vertical ? grid.index(position, along) : grid.index(along, position) }
    for along in stride(from: 1, to: tracks.count, by: 5) {
      for position in 4..<(across - 4) {
        let slot = Int((tracks[along].distance(position) * 2).rounded()) + 8
        guard bins.indices.contains(slot) else { continue }
        let a = pixel(position - 4, along), b = pixel(position + 4, along)
        guard min(light[a], light[b]) > 100, abs(light[a] - light[b]) < 8 else { continue }
        let flank = (rgb[a] + rgb[b]) / 2
        let middle = rgb[pixel(position, along)]
        let ratio = middle / SIMD3(max(15, flank.x), max(15, flank.y), max(15, flank.z))
        guard ratio.min() > 0.65 && ratio.max() < 1.12 else { continue }
        bins[slot].append(ratio)
      }
    }
    return bins.indices.map { i in
      guard bins[i].count >= 16 else { return SIMD3(repeating: 1) }
      var gain = SIMD3<Float>(repeating: 1)
      for c in 0..<3 {
        var ratios = bins[i].map { $0[c] }
        ratios.sort()
        gain[c] = min(1, max(0.75, ratios[ratios.count / 2]))
        wipe(&ratios)
      }
      return gain
    }
  }

  static func render(_ job: TraceBuddyCutoutEditJob<TraceBuddyPaperPixels>, edits: [Edit]) -> TraceBuddyCutoutExtraction {
    guard edits.count == count || edits.count == editCount, !job.ticket.isCancelled else { return .unavailable(.failed) }
    let width = job.page.width, height = job.page.height
    let left = Int(job.origin.x), top = Int(job.origin.y)
    var coarsePaper: [UInt8] = [], finePaper: [UInt8] = []
    defer { wipe(&coarsePaper); wipe(&finePaper) }
    if edits.contains(.paper), let base = job.base {
      guard var shade = paperShade(job, base: base) else { return .unavailable(.failed) }
      let coarse = 0..<count, fine = count..<edits.count
      if edits[coarse].contains(.paper) { coarsePaper = shade.mask(for: edits, regions: coarse, ticket: job.ticket) }
      if edits[fine].contains(.paper) { finePaper = shade.mask(for: edits, regions: fine, ticket: job.ticket) }
      shade.wipe()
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
        // Locks are held for at most one row, and never nested.
        func applyRow(side: Int, offset: Int, paper: [UInt8]) -> Bool {
          if !paper.isEmpty {
            for x in 0..<width where paper[y * width + x] != 0 {
              traceBuddyZero(dest + x * 4, 4)
            }
          }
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
        guard applyRow(side: side, offset: 0, paper: coarsePaper),
              edits.count == count || applyRow(side: fineSide, offset: count, paper: finePaper) else { return false }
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
