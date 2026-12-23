import Foundation

/// Edits use page coordinates, even where the automatic cutout has no pixels.
/// The only image produced here is a draft in the vault.
enum TraceBuddyCutoutTouchUp {
  static let side = 12
  static let count = side * side

  enum Edit: Int {
    case automatic, keep, remove, photo
  }

  static func render(_ job: TraceBuddyCutoutEditJob<TraceBuddyPaperPixels>, edits: [Edit]) -> TraceBuddyCutoutExtraction {
    guard edits.count == count, !job.ticket.isCancelled else { return .unavailable(.failed) }
    let width = job.page.width, height = job.page.height
    let left = Int(job.origin.x), top = Int(job.origin.y)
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
        let rowStart = y * side / height * side
        let edit = edits[rowStart..<(rowStart + side)]
        for (column, action) in edit.enumerated() where action != .automatic {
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
            guard job.recovery.withPixels({ source in
              for x in start..<end where dest[x * 4 + 3] == 0 {
                (dest + x * 4).update(from: source + y * row + x * 4, count: 4)
              }
            }) != nil else { return false }
          }
        }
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
