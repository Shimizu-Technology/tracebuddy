import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Re-encodes picked or saved photos into clean pixel-only JPEG or PNG data (#247):
// - bakes EXIF orientation into the pixel grid;
// - bounds the longest side to maxSide (default 2048 px) without upscaling;
// - drops EXIF, GPS, TIFF, maker notes, XMP, IPTC, comments, embedded thumbnails, and trailing bytes
//   (including the APP1 Exif and APP13 Photoshop blocks Apple's ImageIO adds to new JPEGs);
// - writes atomically via a verified sibling temporary file so an existing photo is never lost.
//
// Plain Foundation + CoreGraphics + ImageIO (no UIKit) so macOS Swift checks run this exact file.
public struct SanitizedPhoto: Sendable {
  public let data: Data
  public let width: Int
  public let height: Int
  public let ext: String
}

public enum PhotoSanitizer {
  public static let defaultMaxSide = 2048
  public static let defaultQuality = 0.85

  private static let maxInputBytes = 48 * 1024 * 1024
  private static let allowedPngChunks: Set<String> = ["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]
  private static let forbiddenMetadataKeys: [CFString] = [
    kCGImagePropertyExifDictionary,
    kCGImagePropertyExifAuxDictionary,
    kCGImagePropertyGPSDictionary,
    kCGImagePropertyTIFFDictionary,
    kCGImagePropertyIPTCDictionary,
    kCGImagePropertyMakerAppleDictionary,
    kCGImagePropertyMakerCanonDictionary,
    kCGImagePropertyMakerNikonDictionary,
    kCGImagePropertyMakerMinoltaDictionary,
    kCGImagePropertyMakerFujiDictionary,
    kCGImagePropertyMakerOlympusDictionary,
    kCGImagePropertyMakerPentaxDictionary,
  ]

  /// Target upright pixel dimensions capped at `maxSide`, without upscaling.
  public static func targetDimensions(width: Int, height: Int, orientation: Int, maxSide: Int = defaultMaxSide) -> (width: Int, height: Int)? {
    guard width > 0, height > 0, maxSide > 0 else { return nil }
    let turned = orientation >= 5 && orientation <= 8
    let uprightW = turned ? height : width
    let uprightH = turned ? width : height
    let longest = max(uprightW, uprightH)
    if longest <= maxSide { return (uprightW, uprightH) }
    let scale = Double(maxSide) / Double(longest)
    return (max(1, Int((Double(uprightW) * scale).rounded())), max(1, Int((Double(uprightH) * scale).rounded())))
  }

  /// Decodes any ImageIO-supported photo, bakes EXIF orientation into upright sRGB pixels, caps size,
  /// and encodes a fresh JPEG (opaque photos) or lossless PNG (PNG inputs or transparent images) with
  /// zero metadata segments or chunks. Truncated/incomplete inputs return nil so they are never damaged.
  public static func sanitize(_ data: Data, maxSide: Int = defaultMaxSide, quality: Double = defaultQuality) -> SanitizedPhoto? {
    guard !data.isEmpty, data.count <= maxInputBytes, maxSide > 0 else { return nil }
    let inputBytes = [UInt8](data)
    guard isStructurallyComplete(inputBytes) else { return nil }
    let isPng = isPngSignature(inputBytes)
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else { return nil }
    guard CGImageSourceGetStatus(source) == .statusComplete else { return nil }
    guard let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let rawWidth = props[kCGImagePropertyPixelWidth] as? Int,
          let rawHeight = props[kCGImagePropertyPixelHeight] as? Int else { return nil }
    let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
    let orientation = (props[kCGImagePropertyOrientation] as? Int)
      ?? (tiff?[kCGImagePropertyTIFFOrientation] as? Int)
      ?? 1
    guard let target = targetDimensions(width: rawWidth, height: rawHeight, orientation: orientation, maxSide: maxSide) else { return nil }

    let clampedQuality = min(1.0, max(0.1, quality))
    let decoded = decodeUpright(source: source, orientation: orientation, targetWidth: target.width, targetHeight: target.height)
    guard let cgImage = decoded else { return nil }

    // Render into a fresh 8-bit sRGB RGBA buffer so orientation, dimensions, and transparency are exact.
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let bytesPerRow = target.width * 4
    var rgba = [UInt8](repeating: 0, count: bytesPerRow * target.height)
    let drewRgba = rgba.withUnsafeMutableBytes { rawBuffer -> Bool in
      guard let base = rawBuffer.baseAddress,
            let ctx = CGContext(
              data: base,
              width: target.width,
              height: target.height,
              bitsPerComponent: 8,
              bytesPerRow: bytesPerRow,
              space: colorSpace,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
            ) else { return false }
      ctx.interpolationQuality = .high
      ctx.clear(CGRect(x: 0, y: 0, width: target.width, height: target.height))
      ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: target.width, height: target.height))
      return true
    }
    guard drewRgba else { return nil }

    var hasTransparency = false
    for idx in stride(from: 3, to: rgba.count, by: 4) {
      if rgba[idx] < 255 {
        hasTransparency = true
        break
      }
    }

    if hasTransparency {
      guard let provider = CGDataProvider(data: Data(rgba) as CFData),
            let freshPngImage = CGImage(
              width: target.width,
              height: target.height,
              bitsPerComponent: 8,
              bitsPerPixel: 32,
              bytesPerRow: bytesPerRow,
              space: colorSpace,
              bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
              provider: provider,
              decode: nil,
              shouldInterpolate: true,
              intent: .defaultIntent
            ),
            let encoded = encode(image: freshPngImage, type: UTType.png, options: nil),
            let stripped = stripPngChunks(encoded),
            isCleanImageData(stripped) else { return nil }
      return SanitizedPhoto(data: stripped, width: target.width, height: target.height, ext: "png")
    }

    // Opaque photo or PNG: composite onto white in a fresh sRGB RGB context. Keep PNG inputs lossless PNG;
    // encode non-PNG opaque photos as JPEG.
    guard let opaqueCtx = CGContext(
      data: nil,
      width: target.width,
      height: target.height,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else { return nil }
    opaqueCtx.interpolationQuality = .high
    opaqueCtx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    opaqueCtx.fill(CGRect(x: 0, y: 0, width: target.width, height: target.height))
    opaqueCtx.draw(cgImage, in: CGRect(x: 0, y: 0, width: target.width, height: target.height))
    guard let freshOpaqueImage = opaqueCtx.makeImage() else { return nil }

    if isPng {
      guard let encoded = encode(image: freshOpaqueImage, type: UTType.png, options: nil),
            let stripped = stripPngChunks(encoded),
            isCleanImageData(stripped) else { return nil }
      return SanitizedPhoto(data: stripped, width: target.width, height: target.height, ext: "png")
    }

    guard let encoded = encode(
            image: freshOpaqueImage,
            type: UTType.jpeg,
            options: [kCGImageDestinationLossyCompressionQuality: clampedQuality]
          ),
          let stripped = stripJpegMetadata(encoded),
          isCleanImageData(stripped) else { return nil }
    return SanitizedPhoto(data: stripped, width: target.width, height: target.height, ext: "jpg")
  }

  /// Sanitizes `sourceURL` into `destinationURL` using a verified sibling temporary file and atomic replacement.
  /// If `destinationURL` already exists, it stays untouched unless the clean copy is written and verified first.
  public static func sanitizeFile(
    from sourceURL: URL,
    to destinationURL: URL,
    maxSide: Int = defaultMaxSide,
    quality: Double = defaultQuality
  ) -> SanitizedPhoto? {
    guard sourceURL.isFileURL, destinationURL.isFileURL else { return nil }
    guard let raw = try? Data(contentsOf: sourceURL),
          let clean = sanitize(raw, maxSide: maxSide, quality: quality) else { return nil }
    return writeVerified(clean, to: destinationURL) ? clean : nil
  }

  /// Writes an already-sanitized photo to `destinationURL` via a verified sibling temporary file and atomic swap.
  public static func writeVerified(_ clean: SanitizedPhoto, to destinationURL: URL) -> Bool {
    guard destinationURL.isFileURL else { return false }
    let parent = destinationURL.deletingLastPathComponent()
    let tempURL = parent.appendingPathComponent(".clean-\(UUID().uuidString).pending")
    let manager = FileManager.default
    do {
      try manager.createDirectory(at: parent, withIntermediateDirectories: true)
      try clean.data.write(to: tempURL, options: .atomic)
      // Verify the written file on disk before publishing or replacing an existing original.
      let written = try Data(contentsOf: tempURL)
      guard written == clean.data, isCleanImageData(written),
            let verifySource = CGImageSourceCreateWithURL(tempURL as CFURL, nil),
            let verifyProps = CGImageSourceCopyPropertiesAtIndex(verifySource, 0, nil) as? [CFString: Any],
            (verifyProps[kCGImagePropertyPixelWidth] as? Int) == clean.width,
            (verifyProps[kCGImagePropertyPixelHeight] as? Int) == clean.height else {
        try? manager.removeItem(at: tempURL)
        return false
      }
      if manager.fileExists(atPath: destinationURL.path) {
        _ = try manager.replaceItemAt(destinationURL, withItemAt: tempURL)
      } else {
        try manager.moveItem(at: tempURL, to: destinationURL)
      }
      return true
    } catch {
      try? manager.removeItem(at: tempURL)
      return false
    }
  }

  /// Verifies an already-staged clean temp file and atomically replaces `destinationURL` with it.
  public static func replaceVerifiedFile(from tempURL: URL, to destinationURL: URL) -> Bool {
    guard tempURL.isFileURL, destinationURL.isFileURL else { return false }
    let manager = FileManager.default
    do {
      let written = try Data(contentsOf: tempURL)
      guard isCleanImageData(written),
            let verifySource = CGImageSourceCreateWithURL(tempURL as CFURL, nil),
            let verifyProps = CGImageSourceCopyPropertiesAtIndex(verifySource, 0, nil) as? [CFString: Any],
            (verifyProps[kCGImagePropertyPixelWidth] as? Int ?? 0) > 0,
            (verifyProps[kCGImagePropertyPixelHeight] as? Int ?? 0) > 0 else {
        try? manager.removeItem(at: tempURL)
        return false
      }
      try manager.createDirectory(at: destinationURL.deletingLastPathComponent(), withIntermediateDirectories: true)
      if manager.fileExists(atPath: destinationURL.path) {
        _ = try manager.replaceItemAt(destinationURL, withItemAt: tempURL)
      } else {
        try manager.moveItem(at: tempURL, to: destinationURL)
      }
      return true
    } catch {
      try? manager.removeItem(at: tempURL)
      return false
    }
  }

  /// Returns `"jpg"` or `"png"` when `data` is a verified clean JPEG or PNG; nil otherwise.
  public static func detectedCleanExtension(_ data: Data) -> String? {
    guard isCleanImageData(data) else { return nil }
    let bytes = [UInt8](data)
    if isPngSignature(bytes) { return "png" }
    if bytes.count >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff { return "jpg" }
    return nil
  }

  /// True only when `data` is a complete JPEG or PNG with zero metadata segments/chunks and no ImageIO metadata dictionaries.
  public static func isCleanImageData(_ data: Data) -> Bool {
    guard !data.isEmpty else { return false }
    let bytes = [UInt8](data)
    let rawClean: Bool
    if bytes.count >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
      rawClean = isCleanJpeg(bytes)
    } else if bytes.count >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47
      && bytes[4] == 0x0d && bytes[5] == 0x0a && bytes[6] == 0x1a && bytes[7] == 0x0a {
      rawClean = isCleanPng(bytes)
    } else {
      return false
    }
    guard rawClean else { return false }
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          (props[kCGImagePropertyPixelWidth] as? Int ?? 0) > 0,
          (props[kCGImagePropertyPixelHeight] as? Int ?? 0) > 0 else { return false }
    if let orientation = props[kCGImagePropertyOrientation] as? Int, orientation != 1 { return false }
    for key in forbiddenMetadataKeys where props[key] != nil {
      return false
    }
    if let metadata = CGImageSourceCopyMetadataAtIndex(source, 0, nil),
       let tags = CGImageMetadataCopyTags(metadata) as? [Any], !tags.isEmpty {
      return false
    }
    return true
  }

  // MARK: - Decoding & encoding helpers

  private static func decodeUpright(source: CGImageSource, orientation: Int, targetWidth: Int, targetHeight: Int) -> CGImage? {
    let thumbOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: max(targetWidth, targetHeight),
      kCGImageSourceShouldCacheImmediately: true,
    ]
    if let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) {
      return thumb
    }
    guard let raw = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
    return orient(image: raw, orientation: orientation)
  }

  private static func orient(image: CGImage, orientation: Int) -> CGImage? {
    guard orientation >= 2 && orientation <= 8 else { return image }
    let w = image.width
    let h = image.height
    let turned = orientation >= 5 && orientation <= 8
    let outW = turned ? h : w
    let outH = turned ? w : h
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
      data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    ) else { return nil }
    switch orientation {
    case 2:
      ctx.translateBy(x: CGFloat(outW), y: 0)
      ctx.scaleBy(x: -1, y: 1)
    case 3:
      ctx.translateBy(x: CGFloat(outW), y: CGFloat(outH))
      ctx.rotate(by: .pi)
    case 4:
      ctx.translateBy(x: 0, y: CGFloat(outH))
      ctx.scaleBy(x: 1, y: -1)
    case 5:
      ctx.translateBy(x: CGFloat(outW), y: CGFloat(outH))
      ctx.rotate(by: -.pi / 2)
      ctx.scaleBy(x: -1, y: 1)
    case 6:
      ctx.translateBy(x: 0, y: CGFloat(outH))
      ctx.rotate(by: -.pi / 2)
    case 7:
      ctx.rotate(by: .pi / 2)
      ctx.scaleBy(x: -1, y: 1)
    case 8:
      ctx.translateBy(x: CGFloat(outW), y: 0)
      ctx.rotate(by: .pi / 2)
    default:
      break
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage()
  }

  private static func encode(image: CGImage, type: UTType, options: [CFString: Any]?) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, options as CFDictionary?)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
  }

  // MARK: - Byte-level JPEG and PNG allowlist stripping & validation

  private static func isPngSignature(_ bytes: [UInt8]) -> Bool {
    bytes.count >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47
      && bytes[4] == 0x0d && bytes[5] == 0x0a && bytes[6] == 0x1a && bytes[7] == 0x0a
  }

  public static func isStructurallyComplete(_ bytes: [UInt8]) -> Bool {
    if bytes.count >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
      return isCompleteJpeg(bytes)
    }
    if isPngSignature(bytes) {
      return isCompletePng(bytes)
    }
    if bytes.count >= 12, String(bytes: bytes[4..<8], encoding: .ascii) == "ftyp" {
      return isCompleteIsoBmff(bytes)
    }
    if bytes.count >= 12,
       String(bytes: bytes[0..<4], encoding: .ascii) == "RIFF",
       String(bytes: bytes[8..<12], encoding: .ascii) == "WEBP" {
      let riffSize = UInt64(bytes[4]) | (UInt64(bytes[5]) << 8) | (UInt64(bytes[6]) << 16) | (UInt64(bytes[7]) << 24)
      return riffSize >= 4 && 8 + riffSize <= UInt64(bytes.count)
    }
    if bytes.count >= 6, String(bytes: bytes[0..<4], encoding: .ascii) == "GIF8" {
      return bytes.count >= 14 && bytes[bytes.count - 1] == 0x3b
    }
    return true
  }

  private static func isCompleteJpeg(_ bytes: [UInt8]) -> Bool {
    var i = 2
    while i + 1 < bytes.count {
      guard bytes[i] == 0xff else { return false }
      var markerIdx = i + 1
      while markerIdx < bytes.count && bytes[markerIdx] == 0xff { markerIdx += 1 }
      guard markerIdx < bytes.count else { return false }
      let marker = bytes[markerIdx]
      if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) { i = markerIdx + 1; continue }
      guard marker != 0xd9, markerIdx + 2 < bytes.count else { return false }
      let length = (Int(bytes[markerIdx + 1]) << 8) | Int(bytes[markerIdx + 2])
      let end = markerIdx + 1 + length
      guard length >= 2, end <= bytes.count else { return false }
      if marker == 0xda {
        let (eoi, _) = findJpegEoi(bytes, scanStart: end)
        return eoi >= end
      }
      i = end
    }
    return false
  }

  private static func isCompletePng(_ bytes: [UInt8]) -> Bool {
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while i + 12 <= bytes.count {
      let length = (Int(bytes[i]) << 24) | (Int(bytes[i + 1]) << 16) | (Int(bytes[i + 2]) << 8) | Int(bytes[i + 3])
      guard length >= 0, i + 12 + length <= bytes.count else { return false }
      let type = String(bytes: bytes[(i + 4)..<(i + 8)], encoding: .ascii) ?? ""
      if type == "IHDR" { sawIhdr = true }
      if type == "IDAT" { sawIdat = true }
      i += 12 + length
      if type == "IEND" { return sawIhdr && sawIdat }
    }
    return false
  }

  private static func isCompleteIsoBmff(_ bytes: [UInt8]) -> Bool {
    var offset: UInt64 = 0
    let total = UInt64(bytes.count)
    var sawMeta = false
    var sawMdat = false
    while offset + 8 <= total {
      let pos = Int(offset)
      let size32 = (UInt64(bytes[pos]) << 24) | (UInt64(bytes[pos + 1]) << 16) | (UInt64(bytes[pos + 2]) << 8) | UInt64(bytes[pos + 3])
      let type = String(bytes: bytes[(pos + 4)..<(pos + 8)], encoding: .ascii) ?? ""
      let boxSize: UInt64
      if size32 == 0 {
        boxSize = total - offset
      } else if size32 == 1 {
        guard offset + 16 <= total else { return false }
        let hi = (UInt64(bytes[pos + 8]) << 24) | (UInt64(bytes[pos + 9]) << 16) | (UInt64(bytes[pos + 10]) << 8) | UInt64(bytes[pos + 11])
        let lo = (UInt64(bytes[pos + 12]) << 24) | (UInt64(bytes[pos + 13]) << 16) | (UInt64(bytes[pos + 14]) << 8) | UInt64(bytes[pos + 15])
        let size64 = (hi << 32) | lo
        guard size64 >= 16 else { return false }
        boxSize = size64
      } else {
        guard size32 >= 8 else { return false }
        boxSize = size32
      }
      guard offset <= total - boxSize else { return false }
      if type == "meta" { sawMeta = true }
      if type == "mdat" { sawMdat = true }
      offset += boxSize
    }
    return offset == total && sawMeta && sawMdat
  }

  private static func isMinimalJfifApp0(_ bytes: [UInt8], payloadStart: Int, length: Int) -> Bool {
    guard length == 16, payloadStart + 14 <= bytes.count else { return false }
    return bytes[payloadStart] == 0x4a && bytes[payloadStart + 1] == 0x46
      && bytes[payloadStart + 2] == 0x49 && bytes[payloadStart + 3] == 0x46
      && bytes[payloadStart + 4] == 0x00
      && bytes[payloadStart + 12] == 0 && bytes[payloadStart + 13] == 0
  }

  private static func findJpegEoi(_ bytes: [UInt8], scanStart: Int) -> (eoi: Int, hasMeta: Bool) {
    var i = scanStart
    var hasMeta = false
    while i + 1 < bytes.count {
      if bytes[i] != 0xff { i += 1; continue }
      var next = i + 1
      while next < bytes.count && bytes[next] == 0xff { next += 1 }
      guard next < bytes.count else { return (-1, hasMeta) }
      let marker = bytes[next]
      if marker == 0x00 || marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) {
        i = next + 1
        continue
      }
      if marker == 0xd9 { return (next - 1, hasMeta) }
      guard next + 3 <= bytes.count else { return (-1, hasMeta) }
      if (marker >= 0xe0 && marker <= 0xef) || marker == 0xfe { hasMeta = true }
      let size = (Int(bytes[next + 1]) << 8) | Int(bytes[next + 2])
      guard size >= 2, next + 1 + size <= bytes.count else { return (-1, hasMeta) }
      i = next + 1 + size
    }
    return (-1, hasMeta)
  }

  public static func stripJpegMetadata(_ data: Data) -> Data? {
    let bytes = [UInt8](data)
    guard bytes.count >= 4, bytes[0] == 0xff, bytes[1] == 0xd8 else { return nil }
    var out = Data([0xff, 0xd8])
    var i = 2
    while i + 1 < bytes.count {
      guard bytes[i] == 0xff else { return nil }
      let start = i
      var markerIdx = i + 1
      while markerIdx < bytes.count && bytes[markerIdx] == 0xff { markerIdx += 1 }
      guard markerIdx < bytes.count else { return nil }
      let marker = bytes[markerIdx]
      if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) {
        out.append(contentsOf: bytes[start...markerIdx])
        i = markerIdx + 1
        continue
      }
      guard marker != 0xd9, markerIdx + 2 < bytes.count else { return nil }
      let length = (Int(bytes[markerIdx + 1]) << 8) | Int(bytes[markerIdx + 2])
      let end = markerIdx + 1 + length
      guard length >= 2, end <= bytes.count else { return nil }
      if marker == 0xda {
        let (eoi, hasMeta) = findJpegEoi(bytes, scanStart: end)
        guard eoi >= end, !hasMeta else { return nil }
        out.append(contentsOf: bytes[start..<(eoi + 2)])
        return out
      }
      let payloadStart = markerIdx + 3
      let keep: Bool
      if marker == 0xe0 {
        keep = isMinimalJfifApp0(bytes, payloadStart: payloadStart, length: length)
      } else if (marker >= 0xe1 && marker <= 0xef) || marker == 0xfe {
        keep = false
      } else {
        keep = true
      }
      if keep { out.append(contentsOf: bytes[start..<end]) }
      i = end
    }
    return nil
  }

  private static func isCleanJpeg(_ bytes: [UInt8]) -> Bool {
    var i = 2
    while i + 1 < bytes.count {
      guard bytes[i] == 0xff else { return false }
      var markerIdx = i + 1
      while markerIdx < bytes.count && bytes[markerIdx] == 0xff { markerIdx += 1 }
      guard markerIdx < bytes.count else { return false }
      let marker = bytes[markerIdx]
      if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) { i = markerIdx + 1; continue }
      guard marker != 0xd9, markerIdx + 2 < bytes.count else { return false }
      let length = (Int(bytes[markerIdx + 1]) << 8) | Int(bytes[markerIdx + 2])
      let end = markerIdx + 1 + length
      guard length >= 2, end <= bytes.count else { return false }
      if marker == 0xda {
        let (eoi, hasMeta) = findJpegEoi(bytes, scanStart: end)
        return eoi >= end && !hasMeta && eoi + 2 == bytes.count
      }
      if marker == 0xe0 {
        if !isMinimalJfifApp0(bytes, payloadStart: markerIdx + 3, length: length) { return false }
      } else if (marker >= 0xe1 && marker <= 0xef) || marker == 0xfe {
        return false
      }
      i = end
    }
    return false
  }

  public static func stripPngChunks(_ data: Data) -> Data? {
    let bytes = [UInt8](data)
    guard bytes.count >= 8 else { return nil }
    var out = Data(bytes[0..<8])
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while i + 12 <= bytes.count {
      let length = (Int(bytes[i]) << 24) | (Int(bytes[i + 1]) << 16) | (Int(bytes[i + 2]) << 8) | Int(bytes[i + 3])
      guard length >= 0, i + 12 + length <= bytes.count else { return nil }
      let type = String(bytes: bytes[(i + 4)..<(i + 8)], encoding: .ascii) ?? ""
      let end = i + 12 + length
      if type == "IHDR" { sawIhdr = true }
      if type == "IDAT" { sawIdat = true }
      if allowedPngChunks.contains(type) { out.append(contentsOf: bytes[i..<end]) }
      i = end
      if type == "IEND" { return sawIhdr && sawIdat ? out : nil }
    }
    return nil
  }

  private static func isCleanPng(_ bytes: [UInt8]) -> Bool {
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while i + 12 <= bytes.count {
      let length = (Int(bytes[i]) << 24) | (Int(bytes[i + 1]) << 16) | (Int(bytes[i + 2]) << 8) | Int(bytes[i + 3])
      guard length >= 0, i + 12 + length <= bytes.count else { return false }
      let type = String(bytes: bytes[(i + 4)..<(i + 8)], encoding: .ascii) ?? ""
      if !allowedPngChunks.contains(type) { return false }
      if type == "IHDR" { sawIhdr = true }
      if type == "IDAT" { sawIdat = true }
      i += 12 + length
      if type == "IEND" { return sawIhdr && sawIdat && i == bytes.count }
    }
    return false
  }
}
