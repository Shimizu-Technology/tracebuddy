import Foundation

extension TraceBuddyPaperPixels {
  /// Estimate the local paper color with a separable morphological close. Its
  /// window spans many stroke widths, so gradual shading stays in the estimate.
  /// Compare channels individually so light saturated colors still have contrast.
  func cutout(sensitivity: Int, ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> TraceBuddyPaperPixels? {
    guard (0...2).contains(sensitivity), !ticket.isCancelled, let white = edgePaperColor() else { return nil }
    let count = width * height
    let radius = min(64, max(8, min(width, height) / 11))
    let strong = [23, 16, 11][sensitivity]
    let weak = [12, 9, 6][sensitivity]
    var paper = [UInt8](repeating: 0, count: count * 3)
    var a = [UInt8](repeating: 0, count: count)
    var b = [UInt8](repeating: 0, count: count)
    var marks = [UInt8](repeating: 0, count: count)
    defer {
      paper.withUnsafeMutableBytes { traceBuddyZero($0.baseAddress!, $0.count) }
      a.withUnsafeMutableBytes { traceBuddyZero($0.baseAddress!, $0.count) }
      b.withUnsafeMutableBytes { traceBuddyZero($0.baseAddress!, $0.count) }
      marks.withUnsafeMutableBytes { traceBuddyZero($0.baseAddress!, $0.count) }
    }
    for channel in 0..<3 {
      for y in 0..<height {
        guard !ticket.isCancelled, withPixels({ bytes -> Void in
          for x in 0..<width {
            let i = y * width + x
            a[i] = bytes[i * 4 + channel]
          }
        }) != nil else { return nil }
      }
      // Max across, max down, min down, min across. A monotone deque makes
      // each pass linear, independent of window size.
      guard Self.extrema(a, into: &b, lines: height, length: width, step: 1, radius: radius, max: true, ticket: ticket),
            Self.extrema(b, into: &a, lines: width, length: height, step: width, radius: radius, max: true, ticket: ticket),
            Self.extrema(a, into: &b, lines: width, length: height, step: width, radius: radius, max: false, ticket: ticket),
            Self.extrema(b, into: &a, lines: height, length: width, step: 1, radius: radius, max: false, ticket: ticket) else { return nil }
      for i in 0..<count { paper[i * 3 + channel] = a[i] }
    }

    // One flood starts at all strong marks, so small disconnected marks survive.
    // It follows connected weak marks, keeping pale stroke ends without keeping
    // isolated paper grain. A second flood finds paper connected to the edges.
    var queue: [Int] = []
    for y in 0..<height {
      guard !ticket.isCancelled, withPixels({ bytes -> Void in
        for x in 0..<width {
          let i = y * width + x
          let contrast = (0..<3).reduce(0) { max($0, Int(paper[i * 3 + $1]) - Int(bytes[i * 4 + $1])) }
          // A solid crayon area can be wider than the close. Its chroma
          // still differs from the bright paper at the page margin, even in shade.
          let red = Int(bytes[i * 4]) * 255 / white[0]
          let green = Int(bytes[i * 4 + 1]) * 255 / white[1]
          let blue = Int(bytes[i * 4 + 2]) * 255 / white[2]
          let colored = max(red, green, blue) - min(red, green, blue) >= 38
          if colored || contrast >= strong {
            marks[i] = colored ? 4 : 2
            queue.append(i)
          } else if contrast >= weak {
            marks[i] = 1
          }
        }
      }) != nil else { return nil }
    }

    // A near-empty page (including a single speck) or a mostly foreground
    // page needs review with a different setting, crop, or the still option.
    guard queue.count >= 4,
          flood(&marks, queue: &queue, diagonal: true, ticket: ticket, from: 1, to: 2),
          queue.count < count * 4 / 5 else { return nil }
    var left = width, right = 0, top = height, bottom = 0
    for i in queue {
      left = min(left, i % width)
      right = max(right, i % width)
      top = min(top, i / width)
      bottom = max(bottom, i / width)
    }
    queue.removeAll(keepingCapacity: true)
    for y in 0..<height {
      for x in 0..<width where x == 0 || y == 0 || x == width - 1 || y == height - 1 {
        let i = y * width + x
        if marks[i] < 2 {
          marks[i] = 3
          queue.append(i)
        }
      }
    }
    // Four-connected paper complements the eight-connected strokes. Open gaps
    // remain transparent, while truly enclosed white details stay opaque.
    guard flood(&marks, queue: &queue, diagonal: false, ticket: ticket, from: 0, to: 3) else { return nil }
    let padding = max(3, max(right - left, bottom - top) / 40)
    left = max(0, left - padding)
    top = max(0, top - padding)
    right = min(width - 1, right + padding)
    bottom = min(height - 1, bottom + padding)
    return TraceBuddyPaperPixels(width: right - left + 1, height: bottom - top + 1) { out, rowBytes in
      for y in top...bottom {
        guard !ticket.isCancelled, withPixels({ bytes -> Void in
          for x in left...right {
            let i = y * width + x
            if marks[i] == 3 { continue }
            let pixel = out + (y - top) * rowBytes + (x - left) * 4
            for channel in 0..<3 {
              let local = Int(paper[i * 3 + channel])
              let ground = marks[i] == 4 ? max(local, white[channel]) : local
              // Normalize the retained ink against its local paper color.
              pixel[channel] = marks[i] >= 2
                ? UInt8(min(255, Int(bytes[i * 4 + channel]) * 255 / max(1, ground)))
                : 255
            }
            pixel[3] = 255
          }
        }) != nil else { return false }
      }
      return true
    }
  }

  /// Average only the brighter margin samples, where the plain paper's tint
  /// is most apparent. The separate local estimate handles luminance gradients.
  private func edgePaperColor() -> [Int]? {
    let rows = stride(from: 0, to: height, by: max(1, height / 16))
    let columns = stride(from: 0, to: width, by: max(1, width / 16))
    var indexes: [Int] = []
    for y in rows {
      indexes.append(y * width)
      indexes.append(y * width + width - 1)
    }
    let lastRow = (height - 1) * width
    for x in columns {
      indexes.append(x)
      indexes.append(lastRow + x)
    }
    return withPixels { bytes in
      func light(_ i: Int) -> Int {
        (Int(bytes[i * 4]) + Int(bytes[i * 4 + 1]) + Int(bytes[i * 4 + 2])) / 3
      }
      let threshold = (indexes.map(light).max() ?? 0) - 24
      var sum = [0, 0, 0], count = 0
      for i in indexes where light(i) >= threshold {
        for channel in 0..<3 { sum[channel] += Int(bytes[i * 4 + channel]) }
        count += 1
      }
      return sum.map { max(64, $0 / max(1, count)) }
    }
  }

  private static func extrema(_ input: [UInt8], into out: inout [UInt8], lines: Int, length: Int, step: Int,
                              radius: Int, max takeMax: Bool, ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>) -> Bool {
    var deque = [Int](repeating: 0, count: length)
    for line in 0..<lines {
      if ticket.isCancelled { return false }
      let start = step == 1 ? line * length : line
      var head = 0, tail = 0, next = 0
      for x in 0..<length {
        // Shrink symmetrically at the boundary so closing a lighting ramp
        // cannot invent a dark border where the window runs off the page.
        let reach = min(radius, min(x, length - 1 - x))
        while head < tail && deque[head] < x - reach { head += 1 }
        while next <= x + reach {
          let value = input[start + next * step]
          while head < tail {
            let last = input[start + deque[tail - 1] * step]
            if takeMax ? last > value : last < value { break }
            tail -= 1
          }
          deque[tail] = next
          tail += 1
          next += 1
        }
        out[start + x * step] = input[start + deque[head] * step]
      }
    }
    return true
  }

  private func flood(_ mask: inout [UInt8], queue: inout [Int], diagonal: Bool,
                     ticket: TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>, from: UInt8, to: UInt8) -> Bool {
    var next = 0
    while next < queue.count {
      if next % 1024 == 0 && ticket.isCancelled { return false }
      let i = queue[next], x = i % width, y = i / width
      next += 1
      for row in max(0, y - 1)...min(height - 1, y + 1) {
        for col in max(0, x - 1)...min(width - 1, x + 1) {
          if !diagonal && row != y && col != x { continue }
          let neighbor = row * width + col
          // For the exterior flood, unused weak pixels are paper too.
          if mask[neighbor] == from || (from == 0 && mask[neighbor] == 1) {
            mask[neighbor] = to
            queue.append(neighbor)
          }
        }
      }
    }
    return true
  }
}
