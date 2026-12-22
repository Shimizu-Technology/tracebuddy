import CoreGraphics
import Foundation
import ImageIO

@main
enum CutoutChecks {
  typealias Pixel = (UInt8, UInt8, UInt8, UInt8)
  typealias Ticket = TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>

  static func main() throws {
    let neutral = { (_: Int, _: Int) in 245 }
    let artwork = { (x: Int, y: Int) -> (Int, Int, Int) in
      let circle = hypot(Double(x - 83), Double(y - 85))
      let open = hypot(Double(x - 155), Double(y - 83))
      if (18...22).contains(x) && (65...69).contains(y) || (191...195).contains(x) && (105...109).contains(y) {
        return (198, 125, 20)
      }
      if (20...24).contains(circle) || ((19...23).contains(open) && !(x > 160 && abs(y - 83) < 4)) {
        return (207, 140, 32)
      }
      if (40...110).contains(x) && (38...40).contains(y) {
        let delta = x < 78 ? 19 : 9
        return (delta, delta, delta)
      }
      return (0, 0, 0)
    }
    let lighting = { (x: Int, y: Int) in 145 + x / 4 + y / 5 }
    let shadow = { (x: Int, _: Int) in 237 - Int(65 * exp(-pow(Double(x - 117) / 66, 2))) }
    let grain = { (x: Int, y: Int) in 242 + (13 * x + 29 * y) % 9 - 4 }

    for (label, ground) in [("neutral", neutral), ("lighting ramp", lighting), ("soft shadow", shadow), ("paper grain", grain)] {
      let pixels = sheet(ground, artwork)
      guard let result = pixels.cutout(sensitivity: 1, ticket: Ticket()) else { fatalError("Missing cutout for \(label)") }
      // The outermost marks are (18, 38) and (195, 109), plus four pixels of padding.
      check(result.width == 186 && result.height >= 80, "\(label): result trims to the marks")
      func at(_ x: Int, _ y: Int) -> Pixel { pixel(result, x: x - 14, y: y - 34) }
      let ring = at(83, 62)
      check(ring.3 == 255 && ring.0 < 55 && ring.2 > ring.0, "\(label): saturated crayon keeps its color")
      let pencil = at(54, 39)
      check(pencil.3 == 255 && pencil.0 > 205 && pencil.0 < 246, "\(label): faint pencil survives")
      check(at(103, 39).3 == 255, "\(label): connected pale end survives")
      let white = at(83, 85)
      check(white == (255, 255, 255, 255), "\(label): closed white centre stays white")
      check(at(155, 83).3 == 0 && at(176, 83).3 == 0, "\(label): an open gap stays open")
      check(at(20, 67).3 == 255 && at(193, 107).3 == 255, "\(label): disconnected dots survive")
      check(at(115, 96) == (0, 0, 0, 0) && at(31, 41) == (0, 0, 0, 0), "\(label): paper and shade disappear entirely")
      check(pixel(result, x: 0, y: 0) == (0, 0, 0, 0), "\(label): transparent padding")
    }

    let blank = { (_: Int, _: Int) in (0, 0, 0) }
    for background in [neutral, lighting, shadow, grain] {
      check(sheet(background, blank).cutout(sensitivity: 1, ticket: Ticket()) == nil, "blank or shaded paper produces no cutout")
    }
    let pale = sheet(neutral) { x, y in
      (90...128).contains(x) && (36...38).contains(y) ? (13, 13, 13) : (0, 0, 0)
    }
    check(pale.cutout(sensitivity: 1, ticket: Ticket()) == nil, "balanced sensitivity suppresses a very faint isolated mark")
    check(pale.cutout(sensitivity: 2, ticket: Ticket()) != nil, "more detail can recover the pale mark")

    let crayon = sheet(shadow) { x, y in
      (64...153).contains(x) && (53...112).contains(y) ? (143, 106, 7) : (0, 0, 0)
    }
    let filled = crayon.cutout(sensitivity: 1, ticket: Ticket())!
    let center = pixel(filled, x: filled.width / 2, y: filled.height / 2)
    check(center.3 == 255 && center.2 > center.0, "solid crayon wider than the filter stays filled")
    check(pixel(filled, x: 0, y: 0).3 == 0, "paper around a solid fill disappears")

    try privacy()
    print("Cutout pixels, metadata, backup staging and revocation checks passed")
  }

  static func sheet(_ ground: (Int, Int) -> Int, _ ink: (Int, Int) -> (Int, Int, Int)) -> TraceBuddyPaperPixels {
    TraceBuddyPaperPixels(width: 220, height: 166) { bytes, row in
      for y in 0..<166 {
        for x in 0..<220 {
          let light = ground(x, y)
          let (r, g, b) = ink(x, y)
          let at = bytes + y * row + x * 4
          at[0] = UInt8(max(0, light - r))
          at[1] = UInt8(max(0, light - g))
          at[2] = UInt8(max(0, light - b))
          at[3] = 255
        }
      }
      return true
    }!
  }

  static func pixel(_ pixels: TraceBuddyPaperPixels, x: Int, y: Int) -> Pixel {
    precondition((0..<pixels.width).contains(x) && (0..<pixels.height).contains(y))
    return pixels.withPixels {
      let i = (y * pixels.width + x) * 4
      return ($0[i], $0[i + 1], $0[i + 2], $0[i + 3])
    }!
  }

  static func privacy() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("reef-cutout-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let full = sheet({ _, _ in 239 }) { x, y in
      if x < 36 || x > 184 { return (0, 190, 188) } // Red outside the page.
      if (83...134).contains(x) && (78...84).contains(y) { return (198, 125, 12) }
      return (0, 0, 0)
    }
    let id = UUID().uuidString
    var vault = TraceBuddyPaperVault<TraceBuddyPaperPixels>(appActive: true)
    let viewer = NSObject()
    let view = ObjectIdentifier(viewer)
    let quad = TraceBuddyPaperQuad([0.20, 0.12, 0.80, 0.12, 0.80, 0.88, 0.20, 0.88])!
    _ = vault.begin(id: id, source: .synthetic)
    check(vault.deposit(id, from: .synthetic, frame: full), "capture")
    check(vault.setCrop(id, revision: 1, quad: quad), "crop")
    let crop = vault.present(view, id: id, part: "page", revision: 1, visible: true).crop!
    let page = full.page(quad, maxSide: 180, opaque: true)!
    crop.ticket.deliver(page)
    check(vault.cropped(crop, version: "approved-page"), "crop ready")
    check(!vault.selectResult(id, revision: 1, cropVersion: "approved-page", result: 1, moving: true), "no extraction before crop approval")
    let edges = TraceBuddyPaperPart.cropParts.map { _ in NSObject() }
    for (owner, part) in zip(edges, TraceBuddyPaperPart.cropParts) {
      _ = vault.present(ObjectIdentifier(owner), id: id, part: part.rawValue, revision: 1, visible: true)
    }
    check(vault.confirm(id, revision: 1, quad: quad, version: "approved-page"), "adult confirmed shown crop")
    check(!vault.selectResult(id, revision: 1, cropVersion: "wrong-page", result: 1, moving: true), "reject wrong crop token")
    check(vault.selectResult(id, revision: 1, cropVersion: "approved-page", result: 1, moving: true), "first cutout")
    let first = vault.cutoutJob()!
    check(first.page === page, "worker receives the page only")
    let discarded = first.page.cutout(sensitivity: 1, ticket: first.ticket)!
    first.ticket.deliver(discarded)
    check(vault.selectResult(id, revision: 1, cropVersion: "approved-page", result: 2, moving: true), "adjust result")
    check(first.ticket.isCancelled && discarded.wiped && !vault.extracted(first, version: "stale"), "the old result is wiped even before main accepts it")
    let second = vault.cutoutJob()!
    let cutout = second.page.cutout(sensitivity: 2, ticket: second.ticket)!
    second.ticket.deliver(cutout)
    check(vault.extracted(second, version: "cutout"), "replacement result ready")
    check(vault.cutoutPixels(id, revision: 1, version: "cutout") == nil, "ready pixels need a drawn preview")
    check(vault.present(view, id: id, part: "cutout", revision: 1, result: 1, visible: true).pixels == nil, "stale view generation is blank")
    check(vault.present(view, id: id, part: "cutout", revision: 1, result: 2, visible: true).pixels === cutout, "show exact result")
    check(vault.cutoutPixels(id, revision: 1, version: "stale") == nil, "stale approval can't read pixels")
    check(vault.postcard(id, revision: 1, version: "approved-page") == nil, "no postcard while cutout is selected")

    let approved = vault.cutoutPixels(id, revision: 1, version: "cutout")!
    check(approved.withPixels { bytes in
      (0..<(approved.width * approved.height)).allSatisfy { bytes[$0 * 4 + 3] == 0 || bytes[$0 * 4] <= bytes[$0 * 4 + 2] }
    } == true, "outside-crop target cannot appear")
    let png = approved.postcardPNG()!
    let native = CGImageSourceCreateWithData(png as CFData, nil)!
    let props = CGImageSourceCopyPropertiesAtIndex(native, 0, nil)! as NSDictionary
    for key in [kCGImagePropertyExifDictionary, kCGImagePropertyGPSDictionary, kCGImagePropertyTIFFDictionary, kCGImagePropertyIPTCDictionary] {
      check(props[key] == nil, "no metadata in PNG")
    }
    let image = CGImageSourceCreateImageAtIndex(native, 0, nil)!
    check(image.width == approved.width && image.height == approved.height && image.alphaInfo != .none, "PNG keeps the trimmed alpha image")

    let incoming = TraceBuddyPostcardFile.Prepared(id: id, png: png, kind: .cutout)
    let ref = incoming.reference
    let record = """
      {"version":8,"slots":[null,null],"paper":{"postcards":[{"id":"\(id)","checksum":"\(ref.checksum)","kind":"cutout"},null],"recovery":[]}}
      """
    let oldRecord = "{\"version\":2,\"slots\":[null,null]}"
    check(try TraceBuddyPostcardFile.write(oldRecord, in: folder) == .saved, "prior reef")
    let stage = folder.appendingPathComponent(".staging", isDirectory: true)
    check(try TraceBuddyPostcardFile.write(record, in: folder, incoming: incoming, isCurrent: {
      check((try? stage.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true,
            "staging excluded before the file can leave the directory")
      return true
    }, commit: { _ in
      _ = vault.end(id)
      return false
    }) == .revoked, "cancel at publication revokes result")
    check(approved.wiped && page.wiped && full.wiped, "cancel wipes the cutout, crop and raw frame")
    check(try TraceBuddyPostcardFile.read(in: folder) == oldRecord, "cancellation leaves previous reef")
    check(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["scene.json"], "cancel leaves no temporary file or unpublished PNG")
    check(try TraceBuddyPostcardFile.write(record, in: folder, incoming: incoming) == .saved, "authorized fixture persists")
    let stored = try TraceBuddyPostcardFile.artworkURL(ref, in: folder)
    check(try Data(contentsOf: stored) == png, "saved PNG is exactly the preview")
    let mislabeled = TraceBuddyPostcardFile.Reference(id: id, checksum: ref.checksum)
    check((try? TraceBuddyPostcardFile.artworkURL(mislabeled, in: folder)) == nil, "cutout won't resolve as a postcard")
    check((try? TraceBuddyPostcardFile.write(record.replacingOccurrences(of: "\"version\":8", with: "\"version\":5"), in: folder)) == nil,
          "a v5 file can't carry a cutout reference")
    check(try TraceBuddyPostcardFile.write(oldRecord, in: folder) == .saved, "erase owned reference")
    try TraceBuddyPostcardFile.sweep(in: folder)
    check(!FileManager.default.fileExists(atPath: stored.path), "permanent removal deletes the cutout file")
  }

  static func check(_ condition: Bool, _ message: String) {
    if !condition { print("FAILED: \(message)"); exit(1) }
  }
}
