import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Native iOS/macOS photo metadata check (#247): feeds synthetic photos carrying GPS, EXIF, TIFF,
// IPTC, XMP, COM, trailing bytes, EXIF orientation 6, and an UNAPPROVED-<random> marker through the
// production PhotoSanitizer. Not part of the pod. `npm run check:photo-metadata-native` runs it on a Mac.

@main
enum PhotoSanitizerChecks {
  static func main() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("photo-sanitizer-check-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    let token = "UNAPPROVED-" + UUID().uuidString.prefix(12)
    try jpegWithMetadataAndOrientationIsCleanedAndBaked(token: token)
    try isolatedComCommentIsDetectedAndStripped(token: token)
    try truncatedJpegIsRejectedWithoutReplacingOriginal(root: root, token: token)
    try oversizedPhotoIsCappedWithoutUpscaling(token: token)
    try transparentPngKeepsAlphaAndLosesMetadata(token: token)
    try opaquePngStaysLosslessPngWithoutMetadata(token: token)
    try sanitizeFileReplacesSafelyAndPreservesOriginalOnFailure(root: root, token: token)
    print("Photo metadata native checks passed: GPS/EXIF/TIFF/IPTC/XMP/COM/marker stripped, orientation baked, truncated rejected, opaque PNG preserved, size capped, atomic replace safe")
  }

  static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

  /// Creates a synthetic 400x300 RGBA image with a 60x60 magenta square in the stored top-left corner.
  static func makeCornerTestImage(width: Int, height: Int, transparentCorner: Bool = false) -> CGImage {
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    )!
    ctx.setFillColor(red: 0.96, green: 0.95, blue: 0.92, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    // CoreGraphics origin is bottom-left, so top-left in stored top-down pixels is y = height - 60.
    ctx.setFillColor(red: 1, green: 0, blue: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: height - 60, width: 60, height: 60))
    if transparentCorner {
      ctx.clear(CGRect(x: width - 40, y: 0, width: 40, height: 40))
    }
    return ctx.makeImage()!
  }

  /// Encodes a JPEG with ImageIO metadata (GPS, EXIF, TIFF, IPTC, orientation) plus raw XMP, COM, and trailing markers.
  static func makeDirtyJpeg(width: Int, height: Int, orientation: Int, token: String) -> Data {
    let img = makeCornerTestImage(width: width, height: height)
    let encoded = NSMutableData()
    let dest = CGImageDestinationCreateWithData(encoded, UTType.jpeg.identifier as CFString, 1, nil)!
    let properties: [CFString: Any] = [
      kCGImageDestinationLossyCompressionQuality: 0.9,
      kCGImagePropertyOrientation: orientation,
      kCGImagePropertyGPSDictionary: [
        kCGImagePropertyGPSLatitude: 13.4443,
        kCGImagePropertyGPSLatitudeRef: "N",
        kCGImagePropertyGPSLongitude: 144.7937,
        kCGImagePropertyGPSLongitudeRef: "E",
      ],
      kCGImagePropertyExifDictionary: [
        kCGImagePropertyExifUserComment: token,
        kCGImagePropertyExifLensModel: "TraceLens-\(token)",
        kCGImagePropertyExifDateTimeOriginal: "2026:12:22 10:00:00",
      ],
      kCGImagePropertyTIFFDictionary: [
        kCGImagePropertyTIFFMake: "TraceCam",
        kCGImagePropertyTIFFModel: "Model-\(token)",
        kCGImagePropertyTIFFImageDescription: token,
        kCGImagePropertyTIFFOrientation: orientation,
      ],
      kCGImagePropertyIPTCDictionary: [
        kCGImagePropertyIPTCCaptionAbstract: token,
      ],
    ]
    CGImageDestinationAddImage(dest, img, properties as CFDictionary)
    check(CGImageDestinationFinalize(dest), "dirty JPEG fixture finalized")

    // Also inject raw XMP (APP1), COM comment, and trailing bytes carrying the token.
    let base = encoded as Data
    let xmpPayload = Data("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><dc:description>\(token)</dc:description></x:xmpmeta>".utf8)
    let comPayload = Data("comment:\(token)".utf8)
    var dirty = Data(base.prefix(2))
    func appendSegment(_ marker: UInt8, _ payload: Data) {
      let len = payload.count + 2
      dirty.append(contentsOf: [0xff, marker, UInt8((len >> 8) & 0xff), UInt8(len & 0xff)])
      dirty.append(payload)
    }
    appendSegment(0xe1, xmpPayload)
    appendSegment(0xfe, comPayload)
    dirty.append(base.dropFirst(2))
    dirty.append(Data("TRAILING-\(token)".utf8))
    return dirty
  }

  static func assertZeroMetadata(_ data: Data, token: String, label: String) {
    check(PhotoSanitizer.isCleanImageData(data), "\(label): PhotoSanitizer.isCleanImageData is true")
    for forbidden in [token, "UNAPPROVED-", "TraceCam", "Photoshop", "8BIM", "http://ns.adobe.com/xap", "Exif\0\0"] {
      check(data.range(of: Data(forbidden.utf8)) == nil, "\(label): output bytes must not contain \(forbidden)")
    }
    guard let src = CGImageSourceCreateWithData(data as CFData, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else {
      check(false, "\(label): output must decode with ImageIO")
      return
    }
    for key in [
      kCGImagePropertyExifDictionary,
      kCGImagePropertyExifAuxDictionary,
      kCGImagePropertyGPSDictionary,
      kCGImagePropertyTIFFDictionary,
      kCGImagePropertyIPTCDictionary,
      kCGImagePropertyMakerAppleDictionary,
    ] {
      check(props[key] == nil, "\(label): ImageIO must report no \(key)")
    }
    if let orientation = props[kCGImagePropertyOrientation] as? Int {
      check(orientation == 1, "\(label): orientation must be upright (1) or absent, got \(orientation)")
    }
    if let metadata = CGImageSourceCopyMetadataAtIndex(src, 0, nil),
       let tags = CGImageMetadataCopyTags(metadata) as? [Any] {
      check(tags.isEmpty, "\(label): XMP/ImageIO metadata tags must be empty")
    }
  }

  static func pixelRGB(_ image: CGImage, x: Int, y: Int) -> (Int, Int, Int, Int) {
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    var rgba = [UInt8](repeating: 0, count: image.width * image.height * 4)
    rgba.withUnsafeMutableBytes { raw in
      let ctx = CGContext(
        data: raw.baseAddress!, width: image.width, height: image.height, bitsPerComponent: 8,
        bytesPerRow: image.width * 4, space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
      )!
      ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }
    let idx = (y * image.width + x) * 4
    return (Int(rgba[idx]), Int(rgba[idx + 1]), Int(rgba[idx + 2]), Int(rgba[idx + 3]))
  }

  static func jpegWithMetadataAndOrientationIsCleanedAndBaked(token: String) throws {
    let dirty = makeDirtyJpeg(width: 400, height: 300, orientation: 6, token: token)
    check(!PhotoSanitizer.isCleanImageData(dirty), "dirty fixture is detected as needing sanitization")
    check(dirty.range(of: Data(token.utf8)) != nil, "dirty fixture carries the UNAPPROVED marker")

    guard let clean = PhotoSanitizer.sanitize(dirty) else {
      check(false, "PhotoSanitizer.sanitize returned nil on valid dirty JPEG")
      return
    }
    check(clean.ext == "jpg", "opaque JPEG re-encodes to jpg")
    check(clean.width == 300 && clean.height == 400, "orientation 6 swaps 400x300 into upright 300x400 (got \(clean.width)x\(clean.height))")
    assertZeroMetadata(clean.data, token: token, label: "orientation-6 JPEG")

    // Verify orientation 6 (90° CW) actually moved the stored top-left magenta block to upright top-right!
    let src = CGImageSourceCreateWithData(clean.data as CFData, nil)!
    let decoded = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    check(decoded.width == 300 && decoded.height == 400, "decoded pixel grid is 300x400")
    let topRight = pixelRGB(decoded, x: 270, y: 20)
    let topLeft = pixelRGB(decoded, x: 20, y: 20)
    check(topRight.0 > 200 && topRight.1 < 60 && topRight.2 > 200, "top-right pixel is magenta after baking orientation 6, got \(topRight)")
    check(topLeft.0 > 200 && topLeft.1 > 200 && topLeft.2 > 200, "top-left pixel is paper white after baking orientation 6, got \(topLeft)")
  }

  static func isolatedComCommentIsDetectedAndStripped(token: String) throws {
    let base = makeDirtyJpeg(width: 120, height: 90, orientation: 1, token: token)
    guard let cleanBase = PhotoSanitizer.sanitize(base) else {
      check(false, "could not build clean JPEG base for COM test")
      return
    }
    check(PhotoSanitizer.isCleanImageData(cleanBase.data), "clean base JPEG starts clean")

    // Inject ONLY a JPEG COM (0xFF 0xFE) segment carrying the marker into an otherwise clean JPEG.
    let comPayload = Data("comment:\(token)".utf8)
    let len = comPayload.count + 2
    var comOnly = Data(cleanBase.data.prefix(2))
    comOnly.append(contentsOf: [0xff, 0xfe, UInt8((len >> 8) & 0xff), UInt8(len & 0xff)])
    comOnly.append(comPayload)
    comOnly.append(cleanBase.data.dropFirst(2))

    check(!PhotoSanitizer.isCleanImageData(comOnly), "COM-only JPEG must fail isCleanImageData")
    guard let stripped = PhotoSanitizer.stripJpegMetadata(comOnly) else {
      check(false, "stripJpegMetadata failed on COM-only JPEG")
      return
    }
    assertZeroMetadata(stripped, token: token, label: "COM-only stripped JPEG")
    guard let sanitized = PhotoSanitizer.sanitize(comOnly) else {
      check(false, "sanitize failed on COM-only JPEG")
      return
    }
    assertZeroMetadata(sanitized.data, token: token, label: "COM-only sanitized JPEG")
  }

  static func truncatedJpegIsRejectedWithoutReplacingOriginal(root: URL, token: String) throws {
    let dirty = makeDirtyJpeg(width: 240, height: 180, orientation: 1, token: token)
    // Cut off the tail of the entropy scan and EOI marker.
    let truncated = dirty.prefix(dirty.count / 2)
    check(!PhotoSanitizer.isStructurallyComplete([UInt8](truncated)), "truncated JPEG fails structural completeness")
    check(PhotoSanitizer.sanitize(Data(truncated)) == nil, "truncated JPEG must return nil instead of grey-row re-encode")

    let target = root.appendingPathComponent("truncated.jpg")
    defer { try? FileManager.default.removeItem(at: target) }
    try Data(truncated).write(to: target)
    check(PhotoSanitizer.sanitizeFile(from: target, to: target) == nil, "sanitizeFile refuses truncated JPEG")
    let after = try Data(contentsOf: target)
    check(after == Data(truncated), "truncated original file left untouched")
  }

  static func opaquePngStaysLosslessPngWithoutMetadata(token: String) throws {
    let img = makeCornerTestImage(width: 160, height: 120, transparentCorner: false)
    let encoded = NSMutableData()
    let dest = CGImageDestinationCreateWithData(encoded, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, img, [
      kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "TraceCam", kCGImagePropertyTIFFImageDescription: token],
    ] as CFDictionary)
    check(CGImageDestinationFinalize(dest), "dirty opaque PNG fixture finalized")

    let raw = encoded as Data
    let iendStart = raw.count - 12
    var dirtyPng = Data(raw.prefix(iendStart))
    let textBody = Data("Comment\0\(token)".utf8)
    var len = UInt32(textBody.count).bigEndian
    dirtyPng.append(Data(bytes: &len, count: 4))
    dirtyPng.append(Data("tEXt".utf8))
    dirtyPng.append(textBody)
    dirtyPng.append(Data([0, 0, 0, 0]))
    dirtyPng.append(raw.suffix(12))

    check(!PhotoSanitizer.isCleanImageData(dirtyPng), "dirty opaque PNG detected")
    guard let clean = PhotoSanitizer.sanitize(dirtyPng) else {
      check(false, "opaque PNG sanitize failed")
      return
    }
    check(clean.ext == "png", "opaque PNG must remain lossless png (not lossy jpg), got \(clean.ext)")
    check(clean.width == 160 && clean.height == 120, "opaque PNG keeps dimensions")
    assertZeroMetadata(clean.data, token: token, label: "opaque PNG")
    check(PhotoSanitizer.detectedCleanExtension(clean.data) == "png", "detectedCleanExtension identifies clean PNG")
  }

  static func oversizedPhotoIsCappedWithoutUpscaling(token: String) throws {
    let big = makeDirtyJpeg(width: 3000, height: 2250, orientation: 1, token: token)
    guard let clean = PhotoSanitizer.sanitize(big, maxSide: 2048, quality: 0.85) else {
      check(false, "oversized JPEG sanitize failed")
      return
    }
    check(clean.width == 2048 && clean.height == 1536, "3000x2250 caps to 2048x1536 (got \(clean.width)x\(clean.height))")
    assertZeroMetadata(clean.data, token: token, label: "oversized JPEG")

    let small = makeDirtyJpeg(width: 120, height: 80, orientation: 1, token: token)
    guard let smallClean = PhotoSanitizer.sanitize(small, maxSide: 2048, quality: 0.85) else {
      check(false, "small JPEG sanitize failed")
      return
    }
    check(smallClean.width == 120 && smallClean.height == 80, "small image is not upscaled")
    assertZeroMetadata(smallClean.data, token: token, label: "small JPEG")
  }

  static func transparentPngKeepsAlphaAndLosesMetadata(token: String) throws {
    let img = makeCornerTestImage(width: 160, height: 120, transparentCorner: true)
    let encoded = NSMutableData()
    let dest = CGImageDestinationCreateWithData(encoded, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, img, [
      kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "TraceCam", kCGImagePropertyTIFFImageDescription: token],
    ] as CFDictionary)
    check(CGImageDestinationFinalize(dest), "dirty PNG fixture finalized")

    // Inject a PNG tEXt chunk before IEND carrying the token.
    let raw = encoded as Data
    let iendStart = raw.count - 12
    var dirtyPng = Data(raw.prefix(iendStart))
    let textBody = Data("Comment\0\(token)".utf8)
    var len = UInt32(textBody.count).bigEndian
    dirtyPng.append(Data(bytes: &len, count: 4))
    dirtyPng.append(Data("tEXt".utf8))
    dirtyPng.append(textBody)
    dirtyPng.append(Data([0, 0, 0, 0]))
    dirtyPng.append(raw.suffix(12))

    check(!PhotoSanitizer.isCleanImageData(dirtyPng), "dirty PNG detected")
    guard let clean = PhotoSanitizer.sanitize(dirtyPng) else {
      check(false, "transparent PNG sanitize failed")
      return
    }
    check(clean.ext == "png", "transparent PNG stays png")
    check(clean.width == 160 && clean.height == 120, "transparent PNG keeps dimensions")
    assertZeroMetadata(clean.data, token: token, label: "transparent PNG")
    let src = CGImageSourceCreateWithData(clean.data as CFData, nil)!
    let decoded = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    // Cleared corner was bottom-right in CG coords (top-down y = height - 10).
    let transparent = pixelRGB(decoded, x: 150, y: 110)
    check(transparent.3 == 0, "transparent corner preserved alpha == 0, got \(transparent)")
  }

  static func sanitizeFileReplacesSafelyAndPreservesOriginalOnFailure(root: URL, token: String) throws {
    let target = root.appendingPathComponent("existing.jpg")
    let dirty = makeDirtyJpeg(width: 240, height: 180, orientation: 6, token: token)
    try dirty.write(to: target)

    // In-place replacement succeeds and leaves no .pending temp files behind.
    guard let clean = PhotoSanitizer.sanitizeFile(from: target, to: target) else {
      check(false, "in-place sanitizeFile failed")
      return
    }
    let stored = try Data(contentsOf: target)
    check(stored == clean.data, "stored file matches verified clean bytes")
    assertZeroMetadata(stored, token: token, label: "in-place sanitized file")
    let left = try FileManager.default.contentsOfDirectory(atPath: root.path)
    check(left == ["existing.jpg"], "no temporary .pending file left behind: \(left)")

    // Failure on an unreadable/corrupt input leaves an existing destination intact.
    let corrupt = root.appendingPathComponent("corrupt.jpg")
    try Data("not an image".utf8).write(to: corrupt)
    check(PhotoSanitizer.sanitizeFile(from: corrupt, to: target) == nil, "corrupt input fails cleanly")
    let afterCorrupt = try Data(contentsOf: target)
    check(afterCorrupt == stored, "existing destination stayed untouched after failure")
    let afterFailure = Set(try FileManager.default.contentsOfDirectory(atPath: root.path))
    check(afterFailure == ["existing.jpg", "corrupt.jpg"], "no temp file left after failure: \(afterFailure)")
  }
}
