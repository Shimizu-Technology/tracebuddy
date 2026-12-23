import CoreGraphics
import Foundation
import ImageIO

@main
enum CutoutChecks {
  typealias Pixel = (UInt8, UInt8, UInt8, UInt8)
  typealias Ticket = TraceBuddyPaperCropTicket<TraceBuddyPaperPixels>

  @MainActor
  static func main() throws {
    switch CommandLine.arguments.dropFirst().first {
    case "touchup":
      CutoutTouchUpChecks.fragmentClusters()
      CutoutTouchUpChecks.connectedPaper()
      CutoutTouchUpChecks.shadeSafetyAndRuling()
      CutoutTouchUpChecks.flatGreyShapes()
      CutoutTouchUpChecks.shadows()
      CutoutTouchUpChecks.edits()
    case "paper":
      try checkPaper()
    case "captures-paper":
      RealisticCutoutChecks.run()
      RobustCutoutChecks.run()
    case "lighting":
      checkLighting()
    case "art":
      CutoutIlluminationChecks.artPreservation()
    case "stocks":
      checkStocks()
    case "captures":
      checkLighting()
      CutoutIlluminationChecks.artPreservation()
      checkStocks()
    case nil:
      try checkPaper()
      RealisticCutoutChecks.run()
      RobustCutoutChecks.run()
      checkLighting()
      CutoutIlluminationChecks.artPreservation()
      checkStocks()
    default:
      check(false, "expected paper, captures-paper, lighting, art, stocks, or captures")
    }
  }

  @MainActor
  private static func checkPaper() throws {
    try privacy()
    CutoutTouchUpChecks.fragmentClusters()
    CutoutTouchUpChecks.connectedPaper()
    CutoutTouchUpChecks.shadeSafetyAndRuling()
    CutoutTouchUpChecks.flatGreyShapes()
    CutoutTouchUpChecks.shadows()
    CutoutTouchUpChecks.edits()
    try olderBuild()
    approvalReset()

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
      guard let cutout = pixels.cutout(sensitivity: 1, ticket: Ticket()).picture else { fatalError("Missing cutout for \(label)") }
      // The outermost marks are (18, 38) and (195, 109). Allow a little
      // padding so a change to stroke antialiasing cannot break this test.
      let result = cutout.pixels
      check((11...15).contains(cutout.left) && (31...35).contains(cutout.top)
            && (198...203).contains(cutout.left + result.width - 1) && (112...117).contains(cutout.top + result.height - 1),
            "\(label): result trims to the marks")
      func at(_ x: Int, _ y: Int) -> Pixel { pixel(result, x: x - cutout.left, y: y - cutout.top) }
      let ring = at(83, 62)
      check(ring.3 == 255 && ring.0 < 55 && ring.2 > ring.0, "\(label): saturated crayon keeps its color")
      let pencil = at(54, 39)
      check(pencil.3 == 255 && pencil.0 > 172 && pencil.0 < 230, "\(label): faint pencil survives")
      check(at(103, 39).3 == 255, "\(label): connected pale end survives")
      let white = at(83, 85)
      check(white == (247, 244, 238, 255), "\(label): closed white centre uses a neutral paper tone")
      check(at(155, 83).3 == 0 && at(176, 83).3 == 0, "\(label): an open gap stays open")
      check(at(20, 67).3 == 255 && at(193, 107).3 == 255, "\(label): disconnected dots survive")
      check(at(115, 96) == (0, 0, 0, 0) && at(31, 41) == (0, 0, 0, 0), "\(label): paper and shade disappear entirely")
      check(pixel(result, x: 0, y: 0) == (0, 0, 0, 0), "\(label): transparent padding")
    }

    let blank = { (_: Int, _: Int) in (0, 0, 0) }
    for background in [neutral, lighting, shadow, grain] {
      check(sheet(background, blank).cutout(sensitivity: 1, ticket: Ticket()).picture?.pixels == nil, "blank or shaded paper produces no cutout")
    }
    let pale = sheet(neutral) { x, y in
      (90...128).contains(x) && (36...38).contains(y) ? (13, 13, 13) : (0, 0, 0)
    }
    check(pale.cutout(sensitivity: 1, ticket: Ticket()).picture?.pixels == nil, "balanced sensitivity suppresses a very faint isolated mark")
    check(pale.cutout(sensitivity: 2, ticket: Ticket()).picture?.pixels != nil, "more detail can recover the pale mark")

    let crayon = sheet(shadow) { x, y in
      (64...153).contains(x) && (53...112).contains(y) ? (143, 106, 7) : (0, 0, 0)
    }
    let filled = crayon.cutout(sensitivity: 1, ticket: Ticket()).picture!.pixels
    let center = pixel(filled, x: filled.width / 2, y: filled.height / 2)
    check(center.3 == 255 && center.2 > center.0, "solid crayon wider than the filter stays filled")
    check(pixel(filled, x: 0, y: 0).3 == 0, "paper around a solid fill disappears")

    let full = sheet(neutral) { x, y in
      let margin = min(x, 219 - x, y, 165 - y)
      return (5...8).contains(margin) ? (180, 180, 180) : (0, 0, 0)
    }
    if case .unavailable(.tooMuch) = full.cutout(sensitivity: 1, ticket: Ticket()) {} else {
      check(false, "a paper-sized filled region reports over-detection")
    }

    CutoutPaperStructureChecks.run()
    CutoutPaperColorChecks.run()
    print("Cutout pixels, metadata, backup staging and revocation checks passed")
  }

  private static func checkLighting() {
    CutoutEdgePaperChecks.run()
    CutoutIlluminationChecks.run()
    print("Cutout lighting and ruling checks passed")
  }

  private static func checkStocks() {
    CutoutSafetyChecks.run()
    CutoutWarmStockChecks.run()
    print("Cutout warm stocks and input-safety checks passed")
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
    let discarded = first.page.cutout(sensitivity: 1, ticket: first.ticket).picture!.pixels
    first.ticket.deliver(discarded)
    check(vault.selectResult(id, revision: 1, cropVersion: "approved-page", result: 2, moving: true), "adjust result")
    check(first.ticket.isCancelled && discarded.wiped && !vault.extracted(first, version: "stale"), "the old result is wiped even before main accepts it")
    let second = vault.cutoutJob()!
    let extracted = second.page.cutout(sensitivity: 2, ticket: second.ticket, recovery: second.recovery).picture!
    let cutout = extracted.pixels
    second.ticket.deliver(cutout)
    check(vault.extracted(second, version: "cutout", origin: CGPoint(x: extracted.left, y: extracted.top)), "replacement result ready")
    check(vault.cutoutPixels(id, revision: 1, version: "cutout") == nil, "ready pixels need a drawn preview")
    check(vault.present(view, id: id, part: "cutout", revision: 1, result: 1, visible: true).pixels == nil, "stale view generation is blank")
    check(vault.present(view, id: id, part: "cutout", revision: 1, result: 2, visible: true).pixels === cutout, "show exact result")
    check(vault.cutoutPixels(id, revision: 1, version: "stale") == nil, "stale approval can't read pixels")
    check(vault.postcard(id, revision: 1, version: "approved-page") == nil, "no postcard while cutout is selected")

    check(vault.editCutout(id, revision: 1, previous: 1, result: 3) == nil, "no edit from a stale generation")
    let edit = vault.editCutout(id, revision: 1, previous: 2, result: 3)!
    check(vault.cutoutPixels(id, revision: 1, version: "cutout") == nil, "an edit immediately revokes the earlier save")
    var edits = [TraceBuddyCutoutTouchUp.Edit](repeating: .automatic, count: TraceBuddyCutoutTouchUp.count)
    edits[0] = .photo
    let touched = TraceBuddyCutoutTouchUp.render(edit, edits: edits).picture!
    edit.ticket.deliver(touched.pixels)
    check(vault.edited(edit, version: "touchup", issue: .empty,
      origin: CGPoint(x: touched.left, y: touched.top), useBase: false), "edited image belongs to this request")
    check(vault.cutoutPixels(id, revision: 1, version: "touchup") == nil, "the edited image has to draw before it can be kept")
    let shown = vault.present(view, id: id, part: "cutout", revision: 1, result: 3, visible: true)
    let approved = vault.cutoutPixels(id, revision: 1, version: "touchup")!
    check(approved === shown.pixels && approved === touched.pixels, "the encoder receives the touched-up preview itself")
    check(shown.report?["editable"] as? Bool == true, "a drawn cutout with a matte reports editability")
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

    check(vault.selectResult(id, revision: 1, cropVersion: "approved-page", result: 4, moving: true), "retry extraction")
    let drawOnly = vault.cutoutJob()!
    let plain = drawOnly.page.cutout(sensitivity: 1, ticket: drawOnly.ticket).picture!
    drawOnly.ticket.deliver(plain.pixels)
    check(vault.extracted(drawOnly, version: "draw-only", origin: CGPoint(x: plain.left, y: plain.top)), "a missing matte does not reject the result")
    let drawOnlyView = vault.present(view, id: id, part: "cutout", revision: 1, result: 4, visible: true)
    check(drawOnlyView.pixels === plain.pixels && drawOnlyView.report?["editable"] as? Bool == false,
      "the view reports a drawable cutout without a recovery matte")
    check(vault.editCutout(id, revision: 1, previous: 4, result: 5) == nil, "a no-matte edit is refused")
    check(vault.cutoutPixels(id, revision: 1, version: "draw-only") === plain.pixels,
      "a refused edit leaves the automatic preview available to approve")

    let incoming = TraceBuddyPostcardFile.Prepared(id: id, png: png, kind: .cutout)
    let ref = incoming.reference
    let record = """
      {"version":5,"slots":[null,null],"paper":{"postcards":[{"id":"\(id)","checksum":"\(ref.checksum)"},null],"recovery":[]}}
      """
    let oldRecord = "{\"version\":2,\"slots\":[null,null]}"
    check(try TraceBuddyPostcardFile.write(oldRecord, in: folder) == .saved, "prior reef")
    check(try TraceBuddyPostcardFile.write(record, in: folder, incoming: incoming, readBack: { ready in
      let entries = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
      let stage = entries.first { $0.lastPathComponent.hasPrefix(".staging-") }
      check((try stage?.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true,
            "staging excluded before the file can leave the directory")
      return try Data(contentsOf: ready)
    }, commit: { _ in
      _ = vault.end(id)
      return false
    }) == .revoked, "cancel at publication revokes result")
    check(approved.wiped && cutout.wiped && edit.recovery.wiped && page.wiped && full.wiped, "cancel wipes both cutouts, the recovery matte, crop and raw frame")
    check(try TraceBuddyPostcardFile.read(in: folder) == oldRecord, "cancellation leaves previous reef")
    check(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["scene.json"], "cancel leaves no temporary file or unpublished PNG")
    check(try TraceBuddyPostcardFile.write(record, in: folder, incoming: incoming) == .saved, "authorized fixture persists")
    let stored = try TraceBuddyPostcardFile.artworkURL(ref, in: folder)
    check(try Data(contentsOf: stored) == png, "saved PNG is exactly the preview")
    let mislabeled = TraceBuddyPostcardFile.Reference(id: id, checksum: ref.checksum)
    check((try? TraceBuddyPostcardFile.artworkURL(mislabeled, in: folder)) == nil, "cutout won't resolve as a postcard")
    let exact = try String(contentsOf: folder.appendingPathComponent("scene.json"), encoding: .utf8)
    check(exact == record, "the exact accepted v5 record lands on disk")
    let marker = folder.appendingPathComponent(id + ".cutout-kind")
    let orphan = UUID().uuidString
    let strayImage = folder.appendingPathComponent(orphan + ".cutout.png")
    let strayMarker = folder.appendingPathComponent(orphan + ".cutout-kind")
    try png.write(to: strayImage)
    try Data(ref.checksum.utf8).write(to: strayMarker)
    let names = [stored.lastPathComponent, marker.lastPathComponent]
    func removal(_ scene: String, keep: [String], names: [String]) throws -> TraceBuddyPostcardFile.Removal {
      let json = try JSONSerialization.data(withJSONObject: ["scene": scene, "setting": NSNull(), "keep": keep, "names": names])
      return try TraceBuddyPostcardFile.Removal(String(decoding: json, as: UTF8.self))
    }
    let listed = try removal(exact, keep: [id], names: names)
    check((try? TraceBuddyPostcardFile.remove(listed, in: folder)) == nil, "native refuses named cutout files")
    check(try TraceBuddyPostcardFile.write(oldRecord, in: folder) == .saved, "explicit removal publishes the reference change")
    _ = try TraceBuddyPostcardFile.read(in: folder)
    let manager = FileManager.default
    check([stored, marker, strayImage, strayMarker].allSatisfy { manager.fileExists(atPath: $0.path) },
          "publication and reads never sweep owned or orphan cutout files")
    try TraceBuddyPostcardFile.remove(removal(oldRecord, keep: [], names: names), in: folder)
    check([stored, marker].allSatisfy { !manager.fileExists(atPath: $0.path) }, "permanent removal deletes both files")
    check([strayImage, strayMarker].allSatisfy { manager.fileExists(atPath: $0.path) }, "permanent removal leaves other cutout orphans")
    try TraceBuddyPostcardFile.remove(removal(oldRecord, keep: [], names: [strayImage.lastPathComponent, strayMarker.lastPathComponent]), in: folder)
    check([strayImage, strayMarker].allSatisfy { !manager.fileExists(atPath: $0.path) }, "explicit leftover removal needs both names")
  }

  /// An older build can read, edit, and sweep the scene while it owns both an
  /// active cutout and one in recovery. Its UUID-only image reader sees neither.
  static func olderBuild() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("reef-rollback-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let bytes = Data("approved test pixels".utf8)
    let first = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: bytes, kind: .cutout)
    let second = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: bytes, kind: .cutout)
    func ref(_ prepared: TraceBuddyPostcardFile.Prepared, kind: Bool = false) -> String {
      let mark = kind ? #","kind":"cutout""# : ""
      return "{\"id\":\"\(prepared.reference.id)\",\"checksum\":\"\(prepared.reference.checksum)\"\(mark)}"
    }
    func containing(_ active: TraceBuddyPostcardFile.Prepared, _ recovery: TraceBuddyPostcardFile.Prepared? = nil, version: Int = 5) -> String {
      let card = ref(active, kind: version == 8)
      let deleted = recovery.map { ref($0, kind: version == 8) } ?? ""
      return "{\"version\":\(version),\"slots\":[null,null],\"paper\":{\"postcards\":[\(card),null],\"recovery\":[\(deleted)]}}"
    }
    let firstScene = containing(first)
    let both = containing(second, first)
    check(try TraceBuddyPostcardFile.write(firstScene, in: folder, incoming: first) == .saved, "first cutout is published")
    check(try TraceBuddyPostcardFile.write(both, in: folder, incoming: second) == .saved, "scene owns active and recovered cutouts")
    let onRollback = try TraceBuddyLegacyPostcardFile.read(in: folder)
    let oldScene = try JSONSerialization.jsonObject(with: Data(onRollback.utf8)) as! [String: Any]
    check(oldScene["version"] as? Int == 5 && !onRollback.contains("kind"), "main can read both references as v5")
    for ref in [first.reference, second.reference] {
      let oldRef = TraceBuddyLegacyPostcardFile.Reference(id: ref.id, checksum: ref.checksum)
      check((try? TraceBuddyLegacyPostcardFile.postcardURL(oldRef, in: folder)) == nil, "main cannot resolve cutout pixels")
    }
    check(try TraceBuddyLegacyPostcardFile.write(onRollback, in: folder) == .saved, "main can carry the opaque references into its next write")
    try TraceBuddyLegacyPostcardFile.sweep(in: folder)
    check(try TraceBuddyPostcardFile.read(in: folder).contains("cutout"), "new builds recover the kind after main rewrites the scene")
    for ref in [first.reference, second.reference] {
      check(try Data(contentsOf: TraceBuddyPostcardFile.artworkURL(ref, in: folder)) == bytes, "main's sweep preserves the separate file")
    }

    // Simulate an opted-in build that used the initial v8 disk layout.
    let active = try TraceBuddyPostcardFile.artworkURL(second.reference, in: folder)
    let oldLocation = folder.appendingPathComponent(second.reference.id + ".png")
    try FileManager.default.moveItem(at: active, to: oldLocation)
    let image = try TraceBuddyPostcardFile.artworkURL(first.reference, in: folder)
    try FileManager.default.removeItem(at: image)
    for prepared in [first, second] {
      try FileManager.default.removeItem(at: folder.appendingPathComponent(prepared.reference.id + ".cutout-kind"))
    }
    let legacy = containing(second, first, version: 8)
    let sceneURL = folder.appendingPathComponent("scene.json")
    try Data(legacy.utf8).write(to: sceneURL)
    let namesBefore = try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted()
    check((try? TraceBuddyLegacyPostcardFile.read(in: folder)) == nil, "the real main reader rejects the original v8 record")
    check(try TraceBuddyPostcardFile.read(in: folder) == legacy, "legacy v8 can open with the cutout kind")
    check(try TraceBuddyPostcardFile.artworkURL(second.reference, in: folder).path == oldLocation.path, "legacy artwork can open at its old name")
    check(try Data(contentsOf: sceneURL) == Data(legacy.utf8), "opening never migrates scene bytes")
    check(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() == namesBefore, "opening never moves, writes or deletes legacy files")
    check(try TraceBuddyPostcardFile.write(both, in: folder) == .saved, "an explicit save puts legacy references in v5")
    check(FileManager.default.fileExists(atPath: oldLocation.path), "an explicit save leaves the original PNG in place")
    let reopenedByMain = try TraceBuddyLegacyPostcardFile.read(in: folder)
    check(try TraceBuddyLegacyPostcardFile.write(reopenedByMain, in: folder) == .saved, "main can edit a saved scene with missing art")
    let reopened = try TraceBuddyPostcardFile.read(in: folder)
    let record = try JSONSerialization.jsonObject(with: Data(reopened.utf8)) as! [String: Any]
    let paper = record["paper"] as? [String: Any]
    let recovery = paper?["recovery"] as? [[String: Any]]
    check(recovery?.first?["kind"] as? String == "cutout", "the missing image keeps its cutout kind across reopen and an older write")
    check((try? TraceBuddyPostcardFile.artworkURL(first.reference, in: folder)) == nil, "the kind marker never resolves as artwork")

  }

  @MainActor
  static func approvalReset() {
    let id = UUID().uuidString
    let page = sheet({ _, _ in 245 }, { _, _ in (0, 0, 0) })
    let core = TraceBuddyPaperReviewCore<TraceBuddyPaperPixels>(appActive: true, newID: { id }) { job, done in
      job.ticket.deliver(page)
      done()
    }
    _ = core.begin(.synthetic)
    check(core.deposit(id, from: .synthetic, frame: sheet({ _, _ in 230 }, { _, _ in (0, 0, 0) })), "capture for reset")
    let quad = TraceBuddyPaperQuad([0.1, 0.1, 0.9, 0.1, 0.9, 0.9, 0.1, 0.9])!
    check(core.setCrop(id, revision: 1, quad: quad), "crop for reset")
    let edges = TraceBuddyPaperPart.cropParts.map { _ in NSObject() }
    let viewer = NSObject()
    func show(_ owner: NSObject, _ part: TraceBuddyPaperPart) {
      _ = core.present(ObjectIdentifier(owner), id: id, part: part.rawValue, revision: 1, visible: true)
    }
    show(edges[0], .page)
    for (owner, part) in zip(edges, TraceBuddyPaperPart.cropParts) { show(owner, part) }
    check(core.confirm(id, revision: 1, quad: quad, preview: id), "approved crop")
    show(viewer, .postcard)
    let reference = TraceBuddyPostcardFile.Prepared(id: id, png: Data([1])).reference
    check(core.approvePostcard(reference, revision: 1, version: id), "still was approved")
    check(core.canPublishPostcard(reference), "original still can publish")
    check(core.selectResult(id, revision: 1, cropVersion: id, result: 1, moving: true), "switch to a cutout")
    check(core.selectResult(id, revision: 1, cropVersion: id, result: 2, moving: false), "return to same still crop")
    show(viewer, .postcard)
    check(core.postcard(id, revision: 1, version: id) != nil, "same preview is drawable again")
    check(!core.canPublishPostcard(reference), "changing results invalidates the previous still approval")
    check(core.approvePostcard(reference, revision: 1, version: id) && core.canPublishPostcard(reference), "a new gesture can approve")
    core.end(id)
  }

  static func check(_ condition: Bool, _ message: String) {
    if !condition { print("FAILED: \(message)"); exit(1) }
  }
}
