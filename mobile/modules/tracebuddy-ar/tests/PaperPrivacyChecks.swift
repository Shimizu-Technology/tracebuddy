import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Paper privacy (#130): artificial sheets with markers outside the page, across a page edge and over the drawing go
// through the production crop, postcard encoder and postcard file writer, and a kept photo carrying camera metadata
// goes through the production kept-photo reader. Not part of the pod. `npm run check:paper-privacy-native` runs it on
// a Mac (scripts/paper-privacy-native-check.sh).

@main
enum PaperPrivacyChecks {
  typealias RGB = (Int, Int, Int)

  static let desk: RGB = (140, 120, 102)
  static let paper: RGB = (250, 247, 240)
  static let ink: RGB = (38, 107, 217)
  /// Wholly outside the page.
  static let outside: RGB = (255, 0, 255)
  /// Across the page's top edge.
  static let crossing: RGB = (0, 255, 255)
  /// Over part of the drawing, inside the page: the grown-up sees it in the review and retakes.
  static let covering: RGB = (255, 128, 0)
  /// What a masked sheet paints outside the crop. It must never reach a postcard either.
  static let mask: RGB = (0, 255, 0)

  /// The page in the sheet's top-down pixels: top left, top right, bottom right, bottom left.
  static let page = [(170.0, 210.0), (1040.0, 170.0), (1080.0, 1390.0), (140.0, 1420.0)]
  static let sheetSize = (width: 1200, height: 1600)

  static func main() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("paper-privacy-check-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    try markerSheetsKeepOnlyTheApprovedCrop(root)
    try keptPhotoLosesItsCameraMetadata(root)
    try keptPhotoMustBeTheAppsOwn(root)
    print("Paper privacy: marker sheets keep only the approved crop through preview, PNG and stored postcard, with no camera metadata")
  }

  // MARK: 1. Marker sheets through the crop, encoder and file writer

  static func markerSheetsKeepOnlyTheApprovedCrop(_ root: URL) throws {
    let sheet = markerSheet()
    let w = Double(sheetSize.width), h = Double(sheetSize.height)
    let crops: [(String, [Double])] = [
      ("the page's own corners", page.flatMap { [$0.0 / w, $0.1 / h] }),
      ("the review's starting corners", [0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9]),
      ("a crop inside the page that cuts the covering marker", [0.2, 0.2, 0.55, 0.2, 0.55, 0.5, 0.2, 0.5]),
    ]
    let folder = root.appendingPathComponent("reef", isDirectory: true)
    for (name, values) in crops {
      let quad = TraceBuddyPaperQuad(values)!
      // The same size and fill the review store uses for its page (TraceBuddyPaperReviewStore).
      let preview = sheet.page(quad, maxSide: 900, opaque: true)!
      let maskedPreview = masked(sheet, outside: quad).page(quad, maxSide: 900, opaque: true)!
      check(bytes(preview) == bytes(maskedPreview),
            "\(name): changing every pixel outside the crop changes nothing in the preview (no retained outside portion)")
      check(count(outside, in: preview) == 0 && count(mask, in: preview) == 0, "\(name): no outside marker in the preview")

      let png = preview.postcardPNG()!
      checkNoMetadata(png, name)
      let card = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: png)
      let record = "{\"version\":5,\"slots\":[null,null],\"paper\":{\"postcards\":[{\"id\":\"\(card.reference.id)\",\"checksum\":\"\(card.reference.checksum)\"},null],\"recovery\":[]}}"
      check(try TraceBuddyPostcardFile.write(record, in: folder, incoming: card) == .saved, "\(name): the approved postcard saves")
      let stored = try Data(contentsOf: try TraceBuddyPostcardFile.postcardURL(card.reference, in: folder))
      check(stored == png, "\(name): the stored file is the exact approved PNG")
      checkNoMetadata(stored, name)
      let decoded = decode(stored)
      check(decoded.width == preview.width && decoded.height == preview.height && bytes(decoded) == bytes(preview),
            "\(name): the stored postcard decodes to exactly the reviewed preview")
      check(count(outside, in: decoded) == 0 && count(mask, in: decoded) == 0, "\(name): no outside marker in the stored postcard")
      // No staging folder or temporary record is left beside the postcard: besides the record, only postcards are there.
      let left = Set(try FileManager.default.contentsOfDirectory(atPath: folder.path))
      check(!left.contains { $0.hasPrefix(".staging") || $0.hasSuffix(".ready") || $0.hasSuffix(".pending") }, "\(name): no temporary file is left after the save")
      check(left.contains(card.reference.id + ".png") && left.contains("scene.json")
            && left.allSatisfy { $0 == "scene.json" || ($0.utf8.count == 40 && TraceBuddyPostcardFile.owner(of: $0) != nil) },
            "\(name): after the save the folder holds only postcards and their record")
      // Nothing removes it while the record names it (#248): native refuses, whatever JS asks.
      do {
        let request = try JSONSerialization.data(withJSONObject: [
          "scene": record, "setting": #"{"version":5,"paperFile":true}"#, "keep": [card.reference.id], "names": [card.reference.id + ".png"],
        ] as [String: Any])
        try TraceBuddyPostcardFile.remove(TraceBuddyPostcardFile.Removal(String(decoding: request, as: UTF8.self)), in: folder)
        check(false, "\(name): native refuses to remove a postcard its record names")
      } catch {}
      check(FileManager.default.fileExists(atPath: folder.appendingPathComponent(card.reference.id + ".png").path), "\(name): the postcard stays")
    }

    // The markers inside the page stay visible, so the grown-up's enlarged review can catch them, and the starting
    // corners take in the crossing marker's inside part only.
    let full = sheet.page(TraceBuddyPaperQuad(page.flatMap { [$0.0 / w, $0.1 / h] })!, maxSide: 900, opaque: true)!
    check(count(covering, in: full) > 0, "a marker over the drawing shows in the preview the grown-up checks")
    check(count(crossing, in: full) > 0, "the inside part of a marker across the edge shows in the preview")
    let tight = sheet.page(TraceBuddyPaperQuad(crops[2].1)!, maxSide: 900, opaque: true)!
    check(count(crossing, in: tight) == 0, "a crop below the edge keeps none of the crossing marker")
  }

  // MARK: 2. A kept photo with camera metadata

  static func keptPhotoLosesItsCameraMetadata(_ root: URL) throws {
    let token = "UNAPPROVED-" + UUID().uuidString.prefix(8)
    let documents = root.appendingPathComponent("Documents", isDirectory: true)
    let uploads = documents.appendingPathComponent("tracebuddy-uploads", isDirectory: true)
    try FileManager.default.createDirectory(at: uploads, withIntermediateDirectories: true)
    let photo = uploads.appendingPathComponent("photo.jpg")
    // Stored 400×300 with EXIF orientation 6: shown upright it is 300×400. Magenta in the stored top left.
    let stored = TraceBuddyPaperPixels(width: 400, height: 300) { pixels, row in
      for y in 0..<300 {
        for x in 0..<400 {
          let color = x < 60 && y < 60 ? outside : paper
          let at = pixels + y * row + x * 4
          (at[0], at[1], at[2], at[3]) = (UInt8(color.0), UInt8(color.1), UInt8(color.2), 255)
        }
      }
      return true
    }!
    let properties: [CFString: Any] = [
      kCGImagePropertyOrientation: 6,
      kCGImagePropertyGPSDictionary: [
        kCGImagePropertyGPSLatitude: 13.4443, kCGImagePropertyGPSLatitudeRef: "N",
        kCGImagePropertyGPSLongitude: 144.7937, kCGImagePropertyGPSLongitudeRef: "E",
      ],
      kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: token, kCGImagePropertyExifLensModel: token],
      kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: token, kCGImagePropertyTIFFModel: token,
                                       kCGImagePropertyTIFFImageDescription: token],
    ]
    let jpeg = NSMutableData()
    let destination = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, stored.image, properties as CFDictionary)
    check(CGImageDestinationFinalize(destination), "write the test photo")
    try (jpeg as Data).write(to: photo)
    // The fixture really carries what must be removed, or the check below proves nothing.
    let written = CGImageSourceCopyPropertiesAtIndex(CGImageSourceCreateWithURL(photo as CFURL, nil)!, 0, nil) as! [CFString: Any]
    check(written[kCGImagePropertyGPSDictionary] != nil && written[kCGImagePropertyExifDictionary] != nil
          && written[kCGImagePropertyTIFFDictionary] != nil && (jpeg as Data).range(of: Data(token.utf8)) != nil,
          "the test photo carries GPS, EXIF, TIFF and the marker text")

    let pixels = TraceBuddyPaperPixels.existingPhoto(photo, documents: documents)
    check(pixels?.width == 300 && pixels?.height == 400, "a kept photo is read upright")
    guard let pixels else { return }
    let quad = TraceBuddyPaperQuad([0.25, 0.1, 0.95, 0.1, 0.95, 0.95, 0.25, 0.95])!
    let preview = pixels.page(quad, maxSide: 900, opaque: true)!
    check(bytes(preview) == bytes(masked(pixels, outside: quad).page(quad, maxSide: 900, opaque: true)!),
          "a kept photo's crop keeps nothing from outside its corners")
    // Upright, the stored top left shows at the top right, across this crop's top edge: the comparison above shows
    // only its inside part can remain.
    check(pixels.withPixels { from in
      let at = from + 10 * pixels.width * 4 + 290 * 4
      return at[0] > 200 && at[1] < 60 && at[2] > 200
    } == true, "the kept photo's orientation is applied before the crop")
    let png = preview.postcardPNG()!
    checkNoMetadata(png, "kept photo")
    check(png.range(of: Data(token.utf8)) == nil, "no camera text from the kept photo reaches the postcard")
  }

  static func keptPhotoMustBeTheAppsOwn(_ root: URL) throws {
    let documents = root.appendingPathComponent("Documents", isDirectory: true)
    let source = documents.appendingPathComponent("tracebuddy-uploads/photo.jpg")
    let elsewhere = root.appendingPathComponent("elsewhere", isDirectory: true)
    let reef = documents.appendingPathComponent("tracebuddy-keepsakes/.reef", isDirectory: true)
    try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: reef, withIntermediateDirectories: true)
    let outsideCopy = elsewhere.appendingPathComponent("photo.jpg")
    try FileManager.default.copyItem(at: source, to: outsideCopy)
    let reefCopy = reef.appendingPathComponent("photo.jpg")
    try FileManager.default.copyItem(at: source, to: reefCopy)
    let link = documents.appendingPathComponent("tracebuddy-uploads/link.jpg")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outsideCopy)
    check(TraceBuddyPaperPixels.existingPhoto(outsideCopy, documents: documents) == nil, "a photo outside the app's folders is refused")
    check(TraceBuddyPaperPixels.existingPhoto(reefCopy, documents: documents) == nil, "a reef file is not a kept photo")
    check(TraceBuddyPaperPixels.existingPhoto(link, documents: documents) == nil, "a link out of the uploads folder is refused")
    check(TraceBuddyPaperPixels.existingPhoto(URL(string: "https://example.invalid/photo.jpg")!, documents: documents) == nil,
          "a remote address is refused")
  }

  // MARK: Helpers

  /// The sheet: desk, white page, a blue drawing and the three markers.
  static func markerSheet() -> TraceBuddyPaperPixels {
    let (width, height) = sheetSize
    let corners = page
    return TraceBuddyPaperPixels(width: width, height: height) { pixels, row in
      for y in 0..<height {
        for x in 0..<width {
          let px = Double(x) + 0.5, py = Double(y) + 0.5
          var color = inside(corners, px, py) ? paper : desk
          if (420..<820).contains(x) && (600..<900).contains(y) { color = ink }
          if (20..<110).contains(x) && (20..<110).contains(y) { color = outside }
          if (520..<640).contains(x) && (90..<240).contains(y) { color = crossing }
          if (600..<710).contains(x) && (620..<730).contains(y) { color = covering }
          let at = pixels + y * row + x * 4
          (at[0], at[1], at[2], at[3]) = (UInt8(color.0), UInt8(color.1), UInt8(color.2), 255)
        }
      }
      return true
    }!
  }

  /// The crop's own inside rule (TraceBuddyPaperPixels.page): on the inner side of every edge, or on one.
  static func inside(_ p: [(Double, Double)], _ x: Double, _ y: Double) -> Bool {
    for i in 0..<4 {
      let a = p[i], b = p[(i + 1) % 4]
      if (b.0 - a.0) * (y - a.1) - (b.1 - a.1) * (x - a.0) < 0 { return false }
    }
    return true
  }

  /// A copy with every pixel whose centre is outside `quad` painted the mask colour.
  static func masked(_ source: TraceBuddyPaperPixels, outside quad: TraceBuddyPaperQuad) -> TraceBuddyPaperPixels {
    let w = Double(source.width), h = Double(source.height)
    let corners = quad.points.map { (Double($0.x) * w, Double($0.y) * h) }
    return TraceBuddyPaperPixels(width: source.width, height: source.height) { out, row in
      source.withPixels { from in
        for y in 0..<source.height {
          for x in 0..<source.width {
            let at = y * row + x * 4
            if inside(corners, Double(x) + 0.5, Double(y) + 0.5) {
              for c in 0..<4 { out[at + c] = from[at + c] }
            } else {
              (out[at], out[at + 1], out[at + 2], out[at + 3]) = (UInt8(mask.0), UInt8(mask.1), UInt8(mask.2), 255)
            }
          }
        }
        return true
      } ?? false
    }!
  }

  static func bytes(_ pixels: TraceBuddyPaperPixels) -> Data {
    pixels.withPixels { Data(bytes: $0, count: pixels.width * pixels.height * 4) }!
  }

  /// Pixels within a few levels of `color` (the crop averages, so an exact match would miss blended ones).
  static func count(_ color: RGB, in pixels: TraceBuddyPaperPixels, tolerance: Int = 24) -> Int {
    let data = bytes(pixels)
    var found = 0
    for at in stride(from: 0, to: data.count, by: 4)
    where abs(Int(data[at]) - color.0) <= tolerance && abs(Int(data[at + 1]) - color.1) <= tolerance
      && abs(Int(data[at + 2]) - color.2) <= tolerance {
      found += 1
    }
    return found
  }

  static func decode(_ png: Data) -> TraceBuddyPaperPixels {
    let image = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithData(png as CFData, nil)!, 0, nil)!
    return TraceBuddyPaperPixels.drawn(width: image.width, height: image.height) {
      $0.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }!
  }

  /// Only the PNG's required chunks, and nothing ImageIO reads as camera, location or maker data.
  static func checkNoMetadata(_ png: Data, _ name: String) {
    var types: [String] = []
    var offset = 8
    while offset + 8 <= png.count {
      let length = png[offset..<offset + 4].reduce(0) { ($0 << 8) | Int($1) }
      types.append(String(decoding: png[offset + 4..<offset + 8], as: UTF8.self))
      offset += length + 12
    }
    check(types.first == "IHDR" && types.last == "IEND" && types.allSatisfy { ["IHDR", "PLTE", "IDAT", "IEND"].contains($0) },
          "\(name): the PNG has only IHDR, PLTE, IDAT and IEND chunks, found \(types)")
    let properties = CGImageSourceCopyPropertiesAtIndex(CGImageSourceCreateWithData(png as CFData, nil)!, 0, nil) as? [CFString: Any] ?? [:]
    for key in [kCGImagePropertyExifDictionary, kCGImagePropertyGPSDictionary, kCGImagePropertyTIFFDictionary,
                kCGImagePropertyMakerAppleDictionary, kCGImagePropertyIPTCDictionary, kCGImagePropertyExifAuxDictionary] {
      check(properties[key] == nil, "\(name): no \(key) in the postcard")
    }
    let png = properties[kCGImagePropertyPNGDictionary] as? [CFString: Any] ?? [:]
    for key in [kCGImagePropertyPNGDescription, kCGImagePropertyPNGAuthor, kCGImagePropertyPNGComment,
                kCGImagePropertyPNGCreationTime, kCGImagePropertyPNGSoftware, kCGImagePropertyPNGTitle] {
      check(png[key] == nil, "\(name): no PNG text \(key) in the postcard")
    }
  }

  static func check(_ condition: Bool, _ message: String) {
    guard condition else { print("FAILED: \(message)"); exit(1) }
  }
}
