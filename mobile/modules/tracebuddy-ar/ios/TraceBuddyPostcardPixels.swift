import CoreGraphics
import Foundation
import ImageIO

extension TraceBuddyPaperPixels {
  /// A kept photo or upload, decoded upright into a bitmap of our own: pixels only, none of the file's metadata.
  /// `documents` is the app's Documents folder; the privacy checks (#130) pass a folder of their own.
  static func existingPhoto(_ url: URL, documents: URL? = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first) -> TraceBuddyPaperPixels? {
    guard url.isFileURL, let documents else { return nil }
    let parent = url.resolvingSymlinksInPath().deletingLastPathComponent().path
    let roots = ["tracebuddy-keepsakes", "tracebuddy-uploads"].map {
      documents.appendingPathComponent($0).resolvingSymlinksInPath().path
    }
    guard roots.contains(parent), let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1600
          ] as CFDictionary) else { return nil }
    return drawn(width: image.width, height: image.height) {
      $0.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }
  }

  /// A lossless encoding of the opaque page shown in the final review. Copy only
  /// required PNG chunks, so encoder defaults cannot introduce metadata either.
  func postcardPNG() -> Data? {
    withPixels { _ in
      let encoded = NSMutableData()
      guard let destination = CGImageDestinationCreateWithData(encoded, "public.png" as CFString, 1, nil) else { return nil }
      CGImageDestinationAddImage(destination, image, nil)
      guard CGImageDestinationFinalize(destination) else { return nil }
      return Self.imageChunks(encoded as Data)
    } ?? nil
  }

  static func imageChunks(_ png: Data) -> Data? {
    let signature: [UInt8] = [137, 80, 78, 71, 13, 10, 26, 10]
    guard png.starts(with: signature) else { return nil }
    var clean = Data(signature)
    var offset = signature.count
    while offset + 12 <= png.count {
      let length = png[offset..<offset + 4].reduce(0) { ($0 << 8) | Int($1) }
      let end = offset + length + 12
      guard end <= png.count else { return nil }
      switch String(decoding: png[offset + 4..<offset + 8], as: UTF8.self) {
      case "IHDR", "PLTE", "IDAT": clean.append(png[offset..<end])
      case "IEND":
        clean.append(png[offset..<end])
        return clean
      default: break
      }
      offset = end
    }
    return nil
  }
}
