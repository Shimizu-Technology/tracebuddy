import CoreGraphics
import Foundation
import ImageIO

@main
enum PostcardChecks {
  static func main() throws {
    try checkNames()
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("reef-postcard-check-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }

    let source = TraceBuddyPaperPixels(width: 100, height: 100) { pixels, row in
      for y in 0..<100 {
        for x in 0..<100 {
          let inside = (20..<80).contains(x) && (20..<80).contains(y)
          let at = pixels + y * row + x * 4
          at[0] = inside ? 12 : 250 // A bright red target in the surrounding frame.
          at[1] = inside && x < 50 ? 130 : 52
          at[2] = inside ? 178 : 0
          at[3] = 255
        }
      }
      return true
    }!
    let quad = TraceBuddyPaperQuad([0.2, 0.2, 0.8, 0.2, 0.8, 0.8, 0.2, 0.8])!
    let preview = source.page(quad, maxSide: 40, opaque: true)!
    let encoded = preview.postcardPNG()!
    let card = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded)
    let ref = card.reference
    let json = scene(card.reference)
    let pathBeforePublish = folder.appendingPathComponent(ref.id + ".png")
    var publishChecks = 0
    check(try TraceBuddyPostcardFile.write(json, in: folder, incoming: card, isCurrent: {
      publishChecks += 1
      let excluded = try? URL(fileURLWithPath: pathBeforePublish.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
      if publishChecks == 1 {
        let staging = entry(folder, isStaging)!
        let stageExcluded = try? staging.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
        check(stageExcluded == true && FileManager.default.fileExists(atPath: staging.appendingPathComponent("postcard.png").path)
              && !FileManager.default.fileExists(atPath: pathBeforePublish.path),
              "both staged files are excluded before approval is rechecked")
      } else {
        let ready = entry(folder, isReady)!
        check((try? ready.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == false,
              "the new record is included before publication")
        check(excluded == false, "a new PNG is included in backups before scene publication")
      }
      check(!FileManager.default.fileExists(atPath: folder.appendingPathComponent("scene.json").path),
            "the first scene is still unpublished")
      return true
    }) == .saved, "publish a postcard")
    check(publishChecks == 2, "approval is checked after backup marking and before publication")
    check(try TraceBuddyPostcardFile.read(in: folder) == json && !json.contains(encoded.base64EncodedString()), "scene contains references only")
    let path = try TraceBuddyPostcardFile.postcardURL(ref, in: folder)
    let stored = try Data(contentsOf: path)
    check(stored == encoded, "the file contains the exact approved PNG")
    let scenePath = folder.appendingPathComponent("scene.json")
    check(try scenePath.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == false,
          "the published scene is included in backups")

    let retried = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded)
    var retryPath = folder.appendingPathComponent(retried.reference.id + ".png")
    try encoded.write(to: retryPath)
    var excluded = URLResourceValues()
    excluded.isExcludedFromBackup = true
    try retryPath.setResourceValues(excluded)
    let withRetried = scene(ref, other: retried.reference)
    var retryChecks = 0
    check(try TraceBuddyPostcardFile.write(withRetried, in: folder, incoming: retried, isCurrent: {
      retryChecks += 1
      let backup = try? URL(fileURLWithPath: retryPath.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup
      check(backup == (retryChecks == 1), "a reused PNG is included in backups before the new scene")
      check((try? TraceBuddyPostcardFile.read(in: folder)) == json, "the previous scene is still published")
      return true
    }) == .saved, "publish a verified file left after an interrupted save")
    check(try TraceBuddyPostcardFile.write(json, in: folder) == .saved, "restore the first scene for the recovery checks")
    try removeLeftovers(folder, keeping: [ref])

    let revoked = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded)
    let revokedPath = folder.appendingPathComponent(revoked.reference.id + ".png")
    expectFailure("a failed record backup check aborts publication") {
      try TraceBuddyPostcardFile.write(scene(revoked.reference), in: folder, incoming: revoked, verifyBackup: { url in
        check(isReady(url.lastPathComponent), "the record must be eligible for backup before the PNG")
        check(!FileManager.default.fileExists(atPath: revokedPath.path), "the new PNG remains in staging if the record cannot be included")
        throw CocoaError(.fileWriteNoPermission)
      })
    }
    check(try TraceBuddyPostcardFile.read(in: folder) == json && !FileManager.default.fileExists(atPath: revokedPath.path),
          "failed record marking leaves the previous scene and reclaims the staged PNG")

    expectFailure("a failed PNG backup check aborts publication") {
      try TraceBuddyPostcardFile.write(scene(revoked.reference), in: folder, incoming: revoked, verifyBackup: { url in
        if isReady(url.lastPathComponent) { return }
        check(url == revokedPath && FileManager.default.fileExists(atPath: url.path), "the backup check sees the installed PNG")
        throw CocoaError(.fileWriteNoPermission)
      })
    }
    check(try TraceBuddyPostcardFile.read(in: folder) == json && !FileManager.default.fileExists(atPath: revokedPath.path),
          "a failed PNG backup check keeps the previous record and reclaims the new file")
    check(entry(folder, isReady) == nil && entry(folder, isStaging) == nil, "a failed publication removes its own temporary record and staging immediately")

    check(try TraceBuddyPostcardFile.write(scene(revoked.reference), in: folder, incoming: revoked, isCurrent: { false }) == .revoked,
          "revocation before scene publication")
    check(try TraceBuddyPostcardFile.read(in: folder) == json && !FileManager.default.fileExists(atPath: revokedPath.path),
          "revocation keeps the old scene and removes its unpublished PNG")
    expectFailure("a fresh import cannot add another missing file") {
      try TraceBuddyPostcardFile.write(scene(card.reference, other: revoked.reference), in: folder, incoming: card)
    }
    expectFailure("a metadata-only write cannot add a reference to a missing PNG") {
      try TraceBuddyPostcardFile.write(scene(card.reference, other: revoked.reference), in: folder)
    }
    expectFailure("a fresh import must be named in the record") {
      try TraceBuddyPostcardFile.write(json, in: folder, incoming: revoked)
    }
    expectFailure("duplicate IDs cannot publish") {
      try TraceBuddyPostcardFile.write(scene(ref, other: ref), in: folder)
    }
    let invalidID = TraceBuddyPostcardFile.Prepared(id: "not-a-uuid", png: encoded)
    expectFailure("a postcard ID must be a UUID before using it as a path") {
      try TraceBuddyPostcardFile.write(scene(invalidID.reference), in: folder, incoming: invalidID)
    }
    let oversizedScene = scene(nil) + String(repeating: " ", count: 2 * 1024 * 1024)
    check(try TraceBuddyPostcardFile.write(oversizedScene, in: folder) == .full, "bound the metadata record separately")
    let tooBig = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: Data(count: TraceBuddyPostcardFile.maxPostcardBytes + 1))
    check(try TraceBuddyPostcardFile.write(scene(tooBig.reference), in: folder, incoming: tooBig) == .full, "report a full postcard store")
    check(try TraceBuddyPostcardFile.read(in: folder) == json, "rejected publications leave the committed scene intact")

    // Simulate what interrupted writes leave: main's fixed names, and this build's own per-write names. #248, round 8: a write
    // never removes or replaces any of them, so a staged postcard survives the next save. They stay until a grown-up's Remove
    // leftover files names them.
    let oldStaging = folder.appendingPathComponent(".staging", isDirectory: true)
    try FileManager.default.createDirectory(at: oldStaging, withIntermediateDirectories: false)
    let stagedCard = oldStaging.appendingPathComponent("postcard.png")
    try encoded.write(to: stagedCard)
    let oldReady = folder.appendingPathComponent("scene.ready")
    try Data(json.utf8).write(to: oldReady)
    let ownStaging = folder.appendingPathComponent(".staging-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: ownStaging, withIntermediateDirectories: false)
    try encoded.write(to: ownStaging.appendingPathComponent("postcard.png"))
    let ownReady = folder.appendingPathComponent("scene." + UUID().uuidString + ".ready")
    try Data(json.utf8).write(to: ownReady)
    let temporaries = [oldStaging, oldReady, ownStaging, ownReady]
    check(try TraceBuddyPostcardFile.write(json, in: folder) == .saved, "a save beside what interrupted writes left")
    let fresh = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded)
    check(try TraceBuddyPostcardFile.write(scene(ref, other: fresh.reference), in: folder, incoming: fresh) == .saved, "a postcard save too")
    check(try TraceBuddyPostcardFile.write(json, in: folder) == .saved, "and the scene goes back")
    try FileManager.default.removeItem(at: folder.appendingPathComponent(fresh.reference.id + ".png"))
    check(temporaries.allSatisfy { FileManager.default.fileExists(atPath: $0.path) }, "a write never removes another write's staging or finished scene")
    let stagedBytes = try Data(contentsOf: stagedCard)
    let readyBytes = try Data(contentsOf: oldReady)
    check(stagedBytes == encoded && readyBytes == Data(json.utf8), "and never replaces what is in them")
    check(try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { isStaging($0) || isReady($0) }.count == 2,
          "each write removes only its own staging and finished scene")

    let pending = folder.appendingPathComponent("scene.pending")
    let imagePending = folder.appendingPathComponent("postcard.pending")
    try Data("interrupted write".utf8).write(to: pending)
    try encoded.write(to: imagePending)
    try encoded.write(to: revokedPath)
    let unrelated = folder.appendingPathComponent("unrelated.png")
    try Data("other data".utf8).write(to: unrelated)
    // #248: `<id>.<anything>.png` (such as #245's cutout sidecar) belongs to `<id>`.
    let sidecar = folder.appendingPathComponent(ref.id + ".cutout.png")
    let orphan = UUID().uuidString
    let orphanFiles = [orphan + ".png", orphan + ".cutout.png", orphan + ".later.thumb.png"].map { folder.appendingPathComponent($0) }
    for url in [sidecar] + orphanFiles { try Data("sidecar".utf8).write(to: url) }
    // #248: names that aren't strictly a postcard's or a write's belong to none, and native never removes them one by one.
    // Another unkept ID, so no name differs from an orphan's only by case (the macOS test volume ignores case).
    let stray = UUID().uuidString
    let strays = [stray + "..png", stray + ".Cutout.png", stray + ".png.tmp", stray.lowercased() + ".png",
                  ".staging-" + stray.lowercased(), "scene." + stray.lowercased() + ".ready", ".staging.old"].map { folder.appendingPathComponent($0) }
    for url in strays { try Data("not ours".utf8).write(to: url) }
    let unrecognised = [pending, imagePending, unrelated] + strays
    let everything = temporaries + [revokedPath, sidecar] + orphanFiles + unrecognised
    let record = try String(contentsOf: folder.appendingPathComponent("scene.json"), encoding: .utf8)
    // Round 8: native refuses the whole list unless every source JS read is exactly what is there now, every postcard they
    // name is kept, and every name is one the strict rules recognise whose postcard no source keeps or mentions.
    expectFailure("a removal refuses a scene that changed since JS read it") {
      try remove(folder, scene: record + " ", keep: [ref.id], names: [orphan + ".png"])
    }
    expectFailure("a removal refuses a missing scene when there is one") {
      try remove(folder, scene: nil, setting: nil, keep: [], names: [orphan + ".png"])
    }
    expectFailure("a removal refuses a keep list that leaves out a postcard the scene names") {
      try remove(folder, scene: record, keep: [], names: [orphan + ".png"])
    }
    for broken in [#"{"scene":null,"keep":[],"names":[]}"#, #"{"scene":null,"setting":null,"keep":[],"names":[],"skip":true}"#,
                   #"{"scene":1,"setting":null,"keep":[],"names":[]}"#, "[]"] {
      // The request itself is refused, before any folder check could refuse it for another reason.
      expectFailure("a removal request with a key missing, added or of the wrong type: \(broken)") {
        _ = try TraceBuddyPostcardFile.Removal(broken)
      }
    }
    for name in [ref.id + ".png", ref.id + ".cutout.png", "scene.json", "../" + orphan + ".png", "a/" + orphan + ".png", "", ".", ".."]
      + unrecognised.map(\.lastPathComponent) {
      expectFailure("a removal refuses \(name.debugDescription)") {
        try remove(folder, scene: record, keep: [ref.id], names: [orphan + ".png", name])
      }
    }
    // An inline scene in the setting names a postcard too (Codex, round 8). Native checks what it names and refuses.
    let inline = scene(nil, other: TraceBuddyPostcardFile.Reference(id: orphan, checksum: ref.checksum))
    expectFailure("a postcard the setting's inline scene names is never a leftover") {
      try remove(folder, scene: record, setting: inline, keep: [ref.id], names: [orphan + ".png"])
    }
    expectFailure("even when JS keeps it") {
      try remove(folder, scene: record, setting: inline, keep: [ref.id, orphan], names: [orphan + ".png"])
    }
    // A postcard mentioned anywhere in a source, even where no reader looks or behind a JSON escape, is never removed.
    let escaped = "\\u00" + String(orphan.unicodeScalars.first!.value, radix: 16) + orphan.dropFirst()
    for hidden in [
      #"{"version":2,"slots":[{"sessionId":"a","createdAt":"b","updatedAt":"c","revision":"0123456789abcdef-1","snapshot":{"postcard":{"id":"\#(orphan)"}}},null]}"#,
      #"{"version":2,"slots":[null,null],"\#(orphan.lowercased())":true}"#,
      #"{"version":2,"slots":[null,null],"note":"\#(escaped)"}"#,
    ] {
      expectFailure("a source mentioning the postcard anywhere keeps it: \(hidden)") {
        try remove(folder, scene: record, setting: hidden, keep: [ref.id], names: [orphan + ".png"])
      }
    }
    expectFailure("a setting native can't read refuses the removal") {
      try remove(folder, scene: record, setting: "{\"version\":2", keep: [ref.id], names: [orphan + ".png"])
    }
    check(everything.allSatisfy { FileManager.default.fileExists(atPath: $0.path) }, "a refused removal removes nothing")
    try removeNamed(folder, orphanFiles.map(\.lastPathComponent))
    check(!orphanFiles.contains { FileManager.default.fileExists(atPath: $0.path) }, "a removal takes exactly the names it is given")
    check((everything.filter { !orphanFiles.contains($0) }).allSatisfy { FileManager.default.fileExists(atPath: $0.path) }, "and nothing else")
    try removeLeftovers(folder, keeping: [ref])
    check(FileManager.default.fileExists(atPath: sidecar.path) && FileManager.default.fileExists(atPath: path.path),
          "Remove leftover files keeps a named postcard and its sidecar")
    check(!(temporaries + [revokedPath]).contains { FileManager.default.fileExists(atPath: $0.path) },
          "and removes what interrupted writes left, staging folders included, and pictures no source names")
    check(unrecognised.allSatisfy { FileManager.default.fileExists(atPath: $0.path) }, "names the rules don't recognise stay for Clear all")
    check(try TraceBuddyPostcardFile.read(in: folder) == record, "a removal leaves the committed scene intact")
    for url in unrecognised { try FileManager.default.removeItem(at: url) }

    // With no scene file, native checks that there is none, and a pointer with no scene is refused.
    let bare = FileManager.default.temporaryDirectory.appendingPathComponent("reef-postcard-bare-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: bare) }
    try FileManager.default.createDirectory(at: bare, withIntermediateDirectories: true)
    let restored = bare.appendingPathComponent(orphan + ".png")
    try encoded.write(to: restored)
    expectFailure("a pointer whose scene is gone refuses every removal") {
      try remove(bare, scene: nil, setting: #"{"version":5,"paperFile":true}"#, keep: [], names: [orphan + ".png"])
    }
    try remove(bare, scene: nil, setting: #"{"version":2,"slots":[null,null]}"#, keep: [], names: [orphan + ".png"])
    check(!FileManager.default.fileExists(atPath: restored.path), "with no scene and a vector setting, a picture no source names can go")

    let recovery = scene(ref, recovered: true)
    check(try TraceBuddyPostcardFile.write(recovery, in: folder) == .saved, "moving to recovery needs only a reference")
    expectFailure("a postcard in Recently Deleted is named, so it can't be removed as a leftover") {
      try remove(folder, scene: recovery, keep: ids(recovery), names: [ref.id + ".png"])
    }
    check(try TraceBuddyPostcardFile.postcardURL(ref, in: folder) == path, "recovery retains the same file")
    let pendingRemoval = """
    {"version":5,"slots":[{"recoveryKey":"kept.json","removing":true,"friend":{"postcard":{"id":"\(ref.id)","checksum":"\(ref.checksum)"}}},null],"paper":{"postcards":[null,null],"recovery":[]}}
    """
    check((try? TraceBuddyPostcardFile.write(pendingRemoval, in: folder)) == .saved, "the native store accepts a pending postcard removal")
    expectFailure("a pending removal record still names its postcard") {
      try remove(folder, scene: pendingRemoval, keep: ids(pendingRemoval), names: [ref.id + ".png"])
    }
    check(try TraceBuddyPostcardFile.read(in: folder) == pendingRemoval && FileManager.default.fileExists(atPath: path.path),
          "the pending removal record owns its approved PNG")
    let mislabeled = pendingRemoval.replacingOccurrences(of: "\"version\":5", with: "\"version\":6")
    expectFailure("a pending vector scene with postcard references cannot replace the current record") {
      try TraceBuddyPostcardFile.write(mislabeled, in: folder)
    }
    let newerFile = pendingRemoval.replacingOccurrences(of: "\"version\":5", with: "\"version\":7")
    expectFailure("the v7 setting marker is never a native scene format") {
      try TraceBuddyPostcardFile.write(newerFile, in: folder)
    }
    check(try TraceBuddyPostcardFile.write(json, in: folder) == .saved, "restore uses the same file")
    try Data("different bytes".utf8).write(to: path)
    expectFailure("wrong checksum cannot draw") { try TraceBuddyPostcardFile.postcardURL(ref, in: folder) }
    try encoded.write(to: path)
    try FileManager.default.removeItem(at: path)
    expectFailure("only the missing postcard is unreadable") { try TraceBuddyPostcardFile.postcardURL(ref, in: folder) }
    check((try? TraceBuddyPostcardFile.read(in: folder)) == json, "the missing postcard leaves the metadata readable and unchanged")
    check((try? TraceBuddyPostcardFile.write(recovery, in: folder)) == .saved, "metadata changes never need a missing PNG")
    check(try TraceBuddyPostcardFile.read(in: folder) == recovery, "a missing postcard can keep its recovery reference")
    let besideMissing = scene(ref, other: retried.reference)
    check((try? TraceBuddyPostcardFile.write(besideMissing, in: folder, incoming: retried)) == .saved,
          "a new import can carry a previously missing reference forward")
    check(try TraceBuddyPostcardFile.read(in: folder) == besideMissing, "publishing new art does not remove the missing card")
    try encoded.write(to: path)
    try Data("sidecar".utf8).write(to: sidecar)
    check(try TraceBuddyPostcardFile.write(scene(nil), in: folder) == .saved, "erase removes the reference first")
    try removeNamed(folder, [ref.id + ".png", ref.id + ".cutout.png"])
    check(!FileManager.default.fileExists(atPath: path.path), "permanent removal reclaims the PNG")
    check(!FileManager.default.fileExists(atPath: sidecar.path), "and its sidecar")

    let vectorRemoval = """
    {"version":6,"slots":[{"recoveryKey":"kept.json","removing":true,"friend":{}},null]}
    """
    check((try? TraceBuddyPostcardFile.write(vectorRemoval, in: folder)) == .saved,
          "the native store can seed a migration from a pending vector removal")
    check(try TraceBuddyPostcardFile.read(in: folder) == vectorRemoval, "the pending vector record is preserved across migration")

    // Round 10 (#248): an inline setting can name a postcard whose picture is gone. The migration's first record carries it,
    // because the setting it moves names it; nothing else may introduce a missing picture.
    let seed = FileManager.default.temporaryDirectory.appendingPathComponent("reef-postcard-seed-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: seed) }
    let gone = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded).reference
    let seeded = scene(gone, recovered: true)
    expectFailure("a seeding write can't name a missing picture that no source names") {
      try TraceBuddyPostcardFile.write(seeded, in: seed)
    }
    expectFailure("nor one the carried setting doesn't name") {
      try TraceBuddyPostcardFile.write(seeded, in: seed, carried: #"{"version":2,"slots":[null,null]}"#)
    }
    check(!FileManager.default.fileExists(atPath: seed.appendingPathComponent("scene.json").path), "a refused seed writes no scene")
    check((try? TraceBuddyPostcardFile.write(seeded, in: seed, carried: seeded)) == .saved,
          "the migration seeds a postcard whose picture is missing when the setting it moves names it")
    check(try TraceBuddyPostcardFile.read(in: seed) == seeded, "the seeded record is exactly the setting")
    expectFailure("the carried setting can't vouch for another missing picture") {
      try TraceBuddyPostcardFile.write(scene(gone, other: revoked.reference), in: seed, carried: seeded)
    }
    check(try TraceBuddyPostcardFile.write(scene(nil), in: seed) == .saved, "removal drops the name with no picture to remove")

    // Round 11 (#248): the record is read back under the write's own name before it becomes scene.json.
    let before = try TraceBuddyPostcardFile.read(in: seed)
    let replacement = #"{"version":2,"slots":[null,null]}"#
    var triedReadBack = false
    expectFailure("a record that doesn't read back as written is never published") {
      try TraceBuddyPostcardFile.write(replacement, in: seed, readBack: { _ in
        triedReadBack = true
        return Data("{}".utf8)
      })
    }
    check(triedReadBack, "the replacement reached the staged readback")
    check(try TraceBuddyPostcardFile.read(in: seed) == before, "scene.json is untouched")
    check(entry(seed, isReady) == nil && entry(seed, isStaging) == nil, "and the failed write leaves none of its own staging")
    var readBackOf: URL?
    check(try TraceBuddyPostcardFile.write(replacement, in: seed, readBack: { url in
      readBackOf = url
      return try Data(contentsOf: url)
    }) == .saved, "a record that reads back as written is published")
    check(readBackOf.map { isReady($0.lastPathComponent) } == true, "and it was read under the write's own ready name, not scene.json")
    // #248, round 12: the longest record the JS strict reader passes (`maxPostcardSceneLength` in reefSceneRecord.ts, pinned
    // by reef-check), every unit a three-byte character, is never too big for native, so native is never the first to refuse.
    let jsLimit = 663552
    let prefix = #"{"version":5,"slots":[{"pad":""#
    let suffix = #""},null],"paper":{"postcards":[null,null],"recovery":[]}}"#
    let longest = prefix + String(repeating: "\u{20AC}", count: jsLimit - prefix.utf16.count - suffix.utf16.count) + suffix
    check(longest.utf16.count == jsLimit && longest.utf8.count > 3 * jsLimit - 300, "setup: the longest record JS writes, in three-byte characters")
    check(try TraceBuddyPostcardFile.write(longest, in: seed) == .saved, "native saves the longest record JS writes")
    check(try TraceBuddyPostcardFile.read(in: seed) == longest, "and reads it back whole")

    let fillsBudget = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString,
      png: Data(repeating: 77, count: TraceBuddyPostcardFile.maxPostcardBytes), kind: .cutout)
    let still = TraceBuddyPostcardFile.Prepared(id: UUID().uuidString, png: encoded)
    let opaqueCutout = TraceBuddyPostcardFile.Reference(id: fillsBudget.reference.id, checksum: fillsBudget.reference.checksum)
    check(try TraceBuddyPostcardFile.write(scene(opaqueCutout), in: seed, incoming: fillsBudget) == .saved,
          "a cutout can fill the same budget as a still postcard")
    check(try TraceBuddyPostcardFile.write(scene(opaqueCutout, other: still.reference), in: seed, incoming: still) == .full,
          "an existing cutout's sidecar counts against the shared budget")

    let sidecarWithoutPixels = seed.appendingPathComponent(fillsBudget.reference.id + ".cutout.png")
    try FileManager.default.removeItem(at: sidecarWithoutPixels)
    check(try TraceBuddyPostcardFile.read(in: seed).contains(#""kind":"cutout""#), "cutout kind persists without its pixels")

    var types: [String] = []
    var offset = 8
    while offset < stored.count {
      let length = stored[offset..<offset + 4].reduce(0) { ($0 << 8) | Int($1) }
      types.append(String(decoding: stored[offset + 4..<offset + 8], as: UTF8.self))
      offset += length + 12
    }
    precondition(types.first == "IHDR" && types.last == "IEND" && types.contains("IDAT"))
    guard types.allSatisfy({ ["IHDR", "PLTE", "IDAT", "IEND"].contains($0) }) else {
      print("FAILED: Stored PNG contains a metadata chunk: \(types)")
      exit(1)
    }

    // Simulate an ancillary metadata chunk from an encoder. The stored format strips it outright.
    var withMetadata = Data(stored.prefix(33))
    withMetadata.append(contentsOf: [0, 0, 0, 4, 116, 69, 88, 116, 71, 80, 83, 0, 0, 0, 0, 0])
    withMetadata.append(stored.dropFirst(33))
    guard TraceBuddyPaperPixels.imageChunks(withMetadata) == stored else {
      print("FAILED: Metadata must be stripped without changing the stored pixels")
      exit(1)
    }

    let png = CGImageSourceCreateWithData(stored as CFData, nil)!
    let image = CGImageSourceCreateImageAtIndex(png, 0, nil)!
    precondition(image.width == 40 && image.height == 40)
    let decoded = TraceBuddyPaperPixels.drawn(width: image.width, height: image.height) {
      $0.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    }!
    let expected = preview.withPixels { Data(bytes: $0, count: 40 * 40 * 4) }!
    let actual = decoded.withPixels { Data(bytes: $0, count: 40 * 40 * 4) }!
    precondition(actual == expected, "Stored PNG must decode to the exact reviewed pixels")
    for at in stride(from: 0, to: actual.count, by: 4) {
      precondition(actual[at] == 12 && actual[at + 2] == 178 && actual[at + 3] == 255, "Outside red target leaked")
    }
    print("Postcard bytes preserve the reviewed page, exclude the surrounding target and carry no metadata chunks")
  }

  static func isStaging(_ name: String) -> Bool { name.hasPrefix(".staging-") }
  static func isReady(_ name: String) -> Bool { name.hasPrefix("scene.") && name.hasSuffix(".ready") && name != "scene.ready" }
  static func entry(_ folder: URL, _ match: (String) -> Bool) -> URL? {
    (try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.first(where: match).map { folder.appendingPathComponent($0) }
  }

  /// The removal request JS sends (#248): the exact sources it read, every postcard they name, and the names.
  static func remove(_ folder: URL, scene: String?, setting: String? = #"{"version":5,"paperFile":true}"#, keep: [String], names: [String]) throws {
    let request = try JSONSerialization.data(withJSONObject: [
      "scene": scene ?? NSNull(), "setting": setting ?? NSNull(), "keep": keep, "names": names,
    ] as [String: Any])
    try TraceBuddyPostcardFile.remove(TraceBuddyPostcardFile.Removal(String(decoding: request, as: UTF8.self)), in: folder)
  }

  /// Every postcard ID a record names, as JS's keep list carries them.
  static func ids(_ record: String) -> [String] {
    var found: [String] = []
    func visit(_ value: Any) {
      if let object = value as? [String: Any] {
        if let id = object["id"] as? String, object["checksum"] != nil { found.append(id) }
        object.values.forEach(visit)
      } else if let list = value as? [Any] { list.forEach(visit) }
    }
    if let parsed = try? JSONSerialization.jsonObject(with: Data(record.utf8)) { visit(parsed) }
    return found
  }

  /// What JS does for a grown-up's removal (#248): hand native the exact scene bytes it read and the exact names to remove.
  static func removeNamed(_ folder: URL, _ names: [String]) throws {
    let record = String(decoding: try Data(contentsOf: folder.appendingPathComponent("scene.json")), as: UTF8.self)
    try remove(folder, scene: record, keep: ids(record), names: names)
  }

  /// Remove leftover files as JS lists them: every recognised entry besides the scene that no postcard the scene names owns.
  static func removeLeftovers(_ folder: URL, keeping refs: [TraceBuddyPostcardFile.Reference]) throws {
    let named = Set(refs.map(\.id))
    let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
      .filter { $0 != "scene.json" && TraceBuddyPostcardFile.kind(of: $0) != nil && !(TraceBuddyPostcardFile.owner(of: $0).map(named.contains) ?? false) }
    try removeNamed(folder, names)
  }

  /// The same table reef-check.ts runs against postcardFileOwner, so Swift and JS own exactly the same file names.
  static func checkNames() throws {
    guard CommandLine.arguments.count > 1 else { check(false, "pass tests/postcard-file-names.json"); return }
    struct Table: Decodable { struct Row: Decodable { let name: String; let owner: String?; let kind: String? }; let names: [Row] }
    let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
    check(table.names.count >= 30, "the shared name table is loaded")
    for row in table.names {
      check(TraceBuddyPostcardFile.owner(of: row.name) == row.owner, "owner of \(row.name.debugDescription) is \(row.owner ?? "nil")")
      check(TraceBuddyPostcardFile.kind(of: row.name) == row.kind, "kind of \(row.name.debugDescription) is \(row.kind ?? "nil")")
    }
  }

  static func scene(_ ref: TraceBuddyPostcardFile.Reference?, other: TraceBuddyPostcardFile.Reference? = nil,
                    recovered: Bool = false) -> String {
    func json(_ ref: TraceBuddyPostcardFile.Reference?) -> String {
      ref.map { "{\"id\":\"\($0.id)\",\"checksum\":\"\($0.checksum)\"}" } ?? "null"
    }
    let card = json(ref)
    return "{\"version\":5,\"slots\":[null,null],\"paper\":{\"postcards\":[\(recovered ? "null" : card),\(json(other))],\"recovery\":[\(recovered ? card : "")]}}"
  }

  static func check(_ condition: Bool, _ message: String) {
    guard condition else { print("FAILED: \(message)"); exit(1) }
  }

  static func expectFailure<T>(_ message: String, _ action: () throws -> T) {
    do { _ = try action() }
    catch { return }
    check(false, message)
  }
}
