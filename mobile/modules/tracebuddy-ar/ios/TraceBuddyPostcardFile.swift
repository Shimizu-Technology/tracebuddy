import CryptoKit
import Foundation

enum TraceBuddyPostcardFile {
  enum Kind: String, Decodable { case cutout }

  struct Reference: Decodable, Equatable {
    let id: String
    let checksum: String
    let kind: Kind?

    init(id: String, checksum: String, kind: Kind? = nil) {
      self.id = id
      self.checksum = checksum
      self.kind = kind
    }

    var valid: Bool {
      UUID(uuidString: id)?.uuidString == id && checksum.utf8.count == 64
        && checksum.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
  }

  struct Prepared {
    let reference: Reference
    let png: Data

    init(id: String, png: Data, kind: Kind? = nil) {
      self.reference = Reference(id: id, checksum: Self.checksum(png), kind: kind)
      self.png = png
    }

    static func checksum(_ bytes: Data) -> String {
      SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }
  }

  enum WriteResult: String { case saved, revoked, full }

  private struct Version: Decodable { let version: Int }
  private struct Scene: Decodable {
    struct Slot: Decodable {
      struct Friend: Decodable { let postcard: Reference? }
      let friend: Friend?
      let postcard: Reference?
    }
    struct Paper: Decodable {
      let postcards: [Reference?]
      let recovery: [Reference]
    }
    let slots: [Slot?]
    let paper: Paper?
  }

  // Clear all (including on rollback) owns this directory. Normal gallery
  // cleanup and backup skip it. Files are addressed by validated local IDs.
  static let folder = "tracebuddy-keepsakes/.reef"
  static let sceneVersion = 5
  static let cutoutSceneVersion = 8
  private static let vectorRemovalVersion = 6
  static let maxPostcardBytes = 10 * 1024 * 1024
  private static let maxSceneBytes = 2 * 1024 * 1024
  private static let missing = CocoaError(.fileReadCorruptFile)

  static func directory() throws -> URL {
    try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
      .appendingPathComponent(folder, isDirectory: true)
  }

  private static func references(_ record: Data) throws -> [Reference] {
    let decoder = JSONDecoder()
    let version = try decoder.decode(Version.self, from: record).version
    if (1...3).contains(version) { return [] }
    guard version == sceneVersion || version == vectorRemovalVersion || version == cutoutSceneVersion else { throw missing }
    let scene = try decoder.decode(Scene.self, from: record)
    let slotRefs = scene.slots.compactMap { $0?.friend?.postcard ?? $0?.postcard }
    guard scene.slots.count == 2 else { throw missing }
    if version == vectorRemovalVersion {
      guard scene.paper == nil, slotRefs.isEmpty else { throw missing }
      return []
    }
    guard let paper = scene.paper, paper.postcards.count == 2 else { throw missing }
    let kept = paper.postcards.compactMap { $0 } + paper.recovery + slotRefs
    guard version == cutoutSceneVersion || kept.allSatisfy({ $0.kind == nil }) else { throw missing }
    guard kept.allSatisfy(\.valid), Set(kept.map(\.id)).count == kept.count else { throw missing }
    return kept
  }

  private static func size(_ url: URL) throws -> Int {
    let fields = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
    guard fields.isRegularFile == true, let size = fields.fileSize, size > 0 else { throw missing }
    return size
  }

  private static func file(_ ref: Reference, in directory: URL) -> URL {
    directory.appendingPathComponent(ref.id + (ref.kind == .cutout ? ".cutout.png" : ".png"))
  }

  private static func cutoutKindMarker(_ ref: Reference, in directory: URL) -> URL {
    directory.appendingPathComponent(ref.id + ".cutout-kind")
  }

  private static func hasCutoutKind(_ ref: Reference, in directory: URL) -> Bool {
    let legacy = directory.appendingPathComponent(ref.id + "." + ref.checksum + ".cutout-kind")
    if FileManager.default.fileExists(atPath: legacy.path) { return true }
    let marker = cutoutKindMarker(ref, in: directory)
    return (try? size(marker)) == 64 && (try? Data(contentsOf: marker)) == Data(ref.checksum.utf8)
  }

  /// Kind is added only to the view of the v5 scene sent to JS. The original bytes stay on disk.
  private static func bridgeScene(_ record: Data, cutouts: Set<String>) throws -> Data {
    guard var scene = try JSONSerialization.jsonObject(with: record) as? [String: Any],
          let slots = scene["slots"] as? [Any], var paper = scene["paper"] as? [String: Any],
          let cards = paper["postcards"] as? [Any], let recovery = paper["recovery"] as? [Any] else { throw missing }

    func paperRef(_ value: Any) -> Any {
      guard var ref = value as? [String: Any], let id = ref["id"] as? String else { return value }
      ref["kind"] = cutouts.contains(id) ? Kind.cutout.rawValue : nil
      return ref
    }
    func friendWithRef(_ object: [String: Any]) -> [String: Any] {
      var friend = object
      if let card = friend["postcard"] { friend["postcard"] = paperRef(card) }
      return friend
    }

    scene["version"] = cutoutSceneVersion
    scene["slots"] = slots.map { slot -> Any in
      guard var object = slot as? [String: Any] else { return slot }
      if let friend = object["friend"] as? [String: Any] {
        object["friend"] = friendWithRef(friend)
        return object
      }
      return friendWithRef(object)
    }
    paper["postcards"] = cards.map(paperRef)
    paper["recovery"] = recovery.map(paperRef)
    scene["paper"] = paper
    return try JSONSerialization.data(withJSONObject: scene, options: [.withoutEscapingSlashes])
  }

  private static func load(in directory: URL) throws -> (Data, [Reference]) {
    let url = directory.appendingPathComponent("scene.json")
    guard try size(url) <= maxSceneBytes else { throw missing }
    let record = try Data(contentsOf: url)
    let refs = try references(record)

    let classified = refs.map { ref in
      let cutout = Reference(id: ref.id, checksum: ref.checksum, kind: .cutout)
      if ref.kind == .cutout || hasCutoutKind(ref, in: directory) { return cutout }
      let path = file(cutout, in: directory).path
      return FileManager.default.fileExists(atPath: path) && (try? postcardURL(cutout, in: directory)) != nil ? cutout : ref
    }
    return (record, classified)
  }

  static func read(in directory: URL) throws -> String {
    let (record, refs) = try load(in: directory)
    let cutouts = Set(refs.filter { $0.kind == .cutout }.map(\.id))
    let version = try JSONDecoder().decode(Version.self, from: record).version
    let bridgeRecord = cutouts.isEmpty || version == cutoutSceneVersion ? record : try bridgeScene(record, cutouts: cutouts)
    guard let value = String(data: bridgeRecord, encoding: .utf8) else { throw missing }
    return value
  }

  static func artworkURL(_ ref: Reference, in directory: URL) throws -> URL {
    guard try load(in: directory).1.contains(ref) else { throw missing }
    let target = file(ref, in: directory)
    // Development v8 scenes used the original PNG name. An explicit save can preserve their kind without moving that file.
    if ref.kind == .cutout && !FileManager.default.fileExists(atPath: target.path) {
      return try postcardURL(Reference(id: ref.id, checksum: ref.checksum), in: directory)
    }
    return try postcardURL(ref, in: directory)
  }

  static func postcardURL(_ ref: Reference, in directory: URL) throws -> URL {
    guard ref.valid else { throw missing }
    let url = file(ref, in: directory)
    guard try size(url) <= maxPostcardBytes,
          Prepared.checksum(try Data(contentsOf: url)) == ref.checksum else { throw missing }
    return url
  }

  /// The JS library queue orders scene writes with drawing recovery and Clear all.
  /// All disk operations here run on the module's file queue. The caller checks
  /// the grown-up request again at the final publication boundary.
  /// `carried` is the reef setting a migration moves into this file (#248, round 10): JS reads it in the same library queue
  /// turn, since native can't open it. A postcard can lose its picture and keep its name (a restore, or a sidecar left alone).
  static func write(_ record: String, in directory: URL, incoming: Prepared? = nil, carried: String? = nil,
                    verifyBackup: (URL) throws -> Void = requireBackupEligibility,
                    readBack: (URL) throws -> Data = { try Data(contentsOf: $0) },
                    isCurrent: () -> Bool = { true },
                    commit: ((@Sendable () throws -> Void) throws -> Bool)? = nil) throws -> WriteResult {
    let bytes = Data(record.utf8)
    guard bytes.count <= maxSceneBytes else { return .full }
    let refs = try references(bytes)
    // New paper scenes are written as the exact, rollback-readable v5 record checked by JS.
    guard try JSONDecoder().decode(Version.self, from: bytes).version != cutoutSceneVersion else { throw missing }
    func samePicture(_ lhs: Reference, _ rhs: Reference) -> Bool {
      lhs.id == rhs.id && lhs.checksum == rhs.checksum
    }
    if let incoming, !refs.contains(where: { samePicture($0, incoming.reference) }) { throw missing }
    let sceneURL = directory.appendingPathComponent("scene.json")
    let previous = FileManager.default.fileExists(atPath: sceneURL.path) ? try load(in: directory).1 : []
    var known = previous
    if let carried {
      let setting = Data(carried.utf8)
      guard setting.count <= maxSceneBytes else { throw missing }
      known.append(contentsOf: try references(setting))
    }
    let byID = Dictionary(known.map { ($0.id, $0) }, uniquingKeysWith: { disk, _ in disk })
    var total = incoming?.png.count ?? 0
    var kindsToWrite: [Reference] = []
    for ref in refs {
      if let incoming, samePicture(ref, incoming.reference) {
        if incoming.reference.kind == .cutout { kindsToWrite.append(incoming.reference) }
        continue
      }
      let prior = byID[ref.id].flatMap { samePicture($0, ref) ? $0 : nil }
      let cutout = Reference(id: ref.id, checksum: ref.checksum, kind: .cutout)
      let hasSidecar = FileManager.default.fileExists(atPath: file(cutout, in: directory).path)
      // Count owned bytes under both established names, including any development-era PNG that still exists.
      let ordinary = try? size(file(ref, in: directory))
      let separate = try? size(file(cutout, in: directory))
      guard ordinary != nil || prior != nil else { throw missing }
      total += (ordinary ?? 0) + (separate ?? 0)
      if prior?.kind == .cutout && !hasSidecar && !hasCutoutKind(cutout, in: directory) {
        kindsToWrite.append(cutout)
      }
    }
    if incoming != nil, total > maxPostcardBytes { return .full }

    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    // Every write names its own staging folder and finished scene (#248). It removes only what it created, never another
    // write's: a `.staging` or `scene.ready` already here (main's names, or one an interrupted write left) stays, and Recently
    // Deleted lists it as a leftover file.
    let token = UUID().uuidString
    var staging = directory.appendingPathComponent(".staging-" + token, isDirectory: true)
    let sceneStage = staging.appendingPathComponent("scene.json")
    let imageStage = staging.appendingPathComponent("postcard.png")
    let readyScene = directory.appendingPathComponent("scene." + token + ".ready")
    let scene = directory.appendingPathComponent("scene.json")
    var created: [URL] = []
    var unpublished: [URL] = []
    defer {
      for url in created { try? removeIfPresent(url) }
      for url in unpublished { try? removeIfPresent(url) }
    }
    // Fails if the name is somehow taken: nothing already here is ever replaced.
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false)
    created.append(staging)
    var protection = URLResourceValues()
    protection.isExcludedFromBackup = true
    try staging.setResourceValues(protection)
    guard try isExcludedFromBackup(staging) else { throw CocoaError(.fileWriteUnknown) }
    try bytes.write(to: sceneStage)

    // Exclude the staging directory, not its files. Clearing a file's
    // exclusion can return before macOS clears the on-disk attribute.
    let target = incoming.map { file($0.reference, in: directory) }
    var hadImage = false
    var stageImage = false
    if let incoming, let target {
      hadImage = FileManager.default.fileExists(atPath: target.path)
      if hadImage {
        _ = try postcardURL(incoming.reference, in: directory)
      }
      // A retry from an older writer may have left an explicitly excluded PNG.
      stageImage = try !hadImage || isExcludedFromBackup(target)
      if stageImage { try incoming.png.write(to: imageStage) }
    }
    guard isCurrent() else { return .revoked }
    // The completed record leaves staging before its PNG. The previous scene
    // remains authoritative until both files are ready and approval is current.
    guard !FileManager.default.fileExists(atPath: readyScene.path) else { throw CocoaError(.fileWriteFileExists) }
    created.append(readyScene)
    try publish(sceneStage, to: readyScene)
    // Never publish an unverified record at the final name (#248, round 11): read it back under this write's own name first.
    // If the bytes differ, nothing is published, and only this write's own staging was ever there (removed below).
    guard try readBack(readyScene) == bytes else { throw CocoaError(.fileWriteUnknown) }
    try verifyBackup(readyScene)
    if let target {
      if stageImage {
        try publish(imageStage, to: target)
        if !hadImage { unpublished.append(target) }
      }
      try verifyBackup(target)
    }
    for ref in kindsToWrite {
      if hasCutoutKind(ref, in: directory) { continue }
      let marker = cutoutKindMarker(ref, in: directory)
      guard !FileManager.default.fileExists(atPath: marker.path) else { throw CocoaError(.fileWriteFileExists) }
      let kindStage = staging.appendingPathComponent(marker.lastPathComponent)
      try Data(ref.checksum.utf8).write(to: kindStage)
      try publish(kindStage, to: marker)
      unpublished.append(marker)
      try verifyBackup(marker)
    }
    if let commit {
      guard try commit({ try publish(readyScene, to: scene) }) else { return .revoked }
    } else {
      guard isCurrent() else { return .revoked }
      try publish(readyScene, to: scene)
    }
    unpublished.removeAll()
    return .saved
  }

  /// What a grown-up's removal is checked against (#248): every source JS read to decide which postcards the reef names.
  /// `scene` is the scene file's exact bytes, or nil for "there is none", which is checked too. `setting` is the reef setting's
  /// exact bytes (a pointer, an inline scene, or nil when absent): native can't open it, so JS reads it in the same library
  /// queue turn and native checks what it names. `keep` is every postcard JS found named.
  struct Removal {
    let scene: String?
    let setting: String?
    let keep: Set<String>
    let names: [String]

    /// Decodes JSON `{ scene, setting, keep, names }`. Every key must be there, with nothing else: there is no way to skip a check.
    init(_ json: String) throws {
      guard let object = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
            Set(object.keys) == ["scene", "setting", "keep", "names"],
            let keep = object["keep"] as? [String], let names = object["names"] as? [String] else { throw missing }
      func text(_ key: String) throws -> String? {
        if object[key] is NSNull { return nil }
        guard let value = object[key] as? String else { throw missing }
        return value
      }
      scene = try text("scene")
      setting = try text("setting")
      self.keep = Set(keep)
      self.names = names
    }
  }

  /// The reef setting's two pointer values (reefScenePersistence.ts): the scene is in the file.
  private static let pointers: Set<String> = [#"{"version":5,"paperFile":true}"#, #"{"version":7,"paperFile":true}"#]

  /// Removes exactly the entries a grown-up's removal names (#248). Nothing in TraceBuddy deletes reef files on its own: this
  /// runs only for Remove postcard for good and Remove leftover files (Clear all removes the whole folder). Refused, with
  /// nothing removed, unless: `scene.json` is exactly `removal.scene` (absent when that is nil); a pointer setting has its
  /// scene; every postcard either source names is in `keep`; and every name is a plain entry the strict rules recognise
  /// (`kind(of:)`) whose postcard is neither in `keep` nor mentioned anywhere in either source, at any depth.
  static func remove(_ removal: Removal, in directory: URL) throws {
    let sceneURL = directory.appendingPathComponent("scene.json")
    let onDisk: Data?
    if FileManager.default.fileExists(atPath: sceneURL.path) {
      guard try size(sceneURL) <= maxSceneBytes else { throw missing }
      onDisk = try Data(contentsOf: sceneURL)
    } else {
      onDisk = nil
    }
    guard onDisk == removal.scene.map({ Data($0.utf8) }) else { throw missing }
    var named = Set<String>()
    var mentioned = Set<String>()
    if let scene = removal.scene {
      let bytes = Data(scene.utf8)
      named.formUnion(try references(bytes).map(\.id))
      mentioned.formUnion(try uuids(in: bytes))
    }
    if let setting = removal.setting {
      if pointers.contains(setting) {
        guard removal.scene != nil else { throw missing }
      } else {
        let bytes = Data(setting.utf8)
        guard bytes.count <= maxSceneBytes else { throw missing }
        named.formUnion(try references(bytes).map(\.id))
        mentioned.formUnion(try uuids(in: bytes))
      }
    }
    guard named.isSubset(of: removal.keep) else { throw missing }
    let allowed = removal.names.allSatisfy { name in
      guard plainEntry(name), kind(of: name) != nil else { return false }
      guard let id = owner(of: name) else { return true }
      return !removal.keep.contains(id) && !mentioned.contains(id)
    }
    guard allowed else { throw missing }
    for name in removal.names { try removeIfPresent(directory.appendingPathComponent(name)) }
  }

  /// Every UUID in any string of a JSON record, keys included, upper-cased: a postcard named anywhere, even where no reader looks.
  private static func uuids(in record: Data) throws -> Set<String> {
    let pattern = try NSRegularExpression(pattern: "[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}")
    var found = Set<String>()
    func visit(_ value: Any) {
      if let text = value as? String {
        let range = NSRange(text.startIndex..., in: text)
        for match in pattern.matches(in: text, range: range) {
          if let span = Range(match.range, in: text) { found.insert(text[span].uppercased()) }
        }
      } else if let list = value as? [Any] {
        list.forEach(visit)
      } else if let object = value as? [String: Any] {
        for (key, child) in object { visit(key); visit(child) }
      }
    }
    visit(try JSONSerialization.jsonObject(with: record, options: [.fragmentsAllowed]))
    return found
  }

  /// A direct entry of the reef folder other than its scene: no path separator, no `.` or `..`, no NUL.
  static func plainEntry(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".." && name != "scene.json" && !name.utf8.contains(47) && !name.utf8.contains(0)
  }

  /// What a reef folder entry is by the strict name rules, or nil (#248). The same rule as reefFileKind in
  /// reefPostcardRecord.ts: "picture" for a postcard's own file (`owner(of:)`), "temporary" for what an interrupted scene
  /// write leaves (`.staging`, `scene.ready`, `.staging-<UUID>`, `scene.<UUID>.ready`, with an upper-case UUID).
  static func kind(of name: String) -> String? {
    if owner(of: name) != nil { return "picture" }
    if name == ".staging" || name == "scene.ready" { return "temporary" }
    func uuid(_ text: Substring) -> Bool {
      UUID(uuidString: String(text))?.uuidString == String(text)
    }
    if name.hasPrefix(".staging-"), uuid(name.dropFirst(".staging-".count)) { return "temporary" }
    if name.hasPrefix("scene."), name.hasSuffix(".ready"), name.count == "scene.".count + 36 + ".ready".count,
       uuid(name.dropFirst("scene.".count).dropLast(".ready".count)) { return "temporary" }
    return nil
  }

  /// The postcard a file name belongs to, or nil (#248). The same rule as postcardFileOwner in reefPostcardRecord.ts:
  /// Upper-case UUID plus PNG suffixes, or a cutout kind marker with an optional legacy checksum.
  static func owner(of name: String) -> String? {
    let bytes = Array(name.utf8)
    let marker = Array(".cutout-kind".utf8)
    let isMarker = bytes.suffix(marker.count).elementsEqual(marker)
    let suffix = isMarker ? marker : Array(".png".utf8)
    guard bytes.count >= 36 + suffix.count, bytes.suffix(suffix.count).elementsEqual(suffix) else { return nil }
    for (index, byte) in bytes.prefix(36).enumerated() {
      let ok = [8, 13, 18, 23].contains(index) ? byte == 45 : (48...57).contains(byte) || (65...70).contains(byte)
      guard ok else { return nil }
    }
    let middle = bytes[36..<(bytes.count - suffix.count)]
    if isMarker {
      guard middle.isEmpty || (middle.count == 65 && middle.first == 46
        && middle.dropFirst().allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })) else { return nil }
    } else if !middle.isEmpty {
      guard middle.first == 46 else { return nil }
      for segment in middle.dropFirst().split(separator: 46, omittingEmptySubsequences: false) {
        guard !segment.isEmpty, segment.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }) else { return nil }
      }
    }
    return String(decoding: bytes.prefix(36), as: UTF8.self)
  }

  private static func publish(_ stage: URL, to target: URL) throws {
    guard rename(stage.path, target.path) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
  }

  private static func isExcludedFromBackup(_ url: URL) throws -> Bool {
    guard let excluded = try URL(fileURLWithPath: url.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup else {
      throw CocoaError(.fileWriteUnknown)
    }
    return excluded
  }

  private static func requireBackupEligibility(_ url: URL) throws {
    guard try !isExcludedFromBackup(url) else { throw CocoaError(.fileWriteUnknown) }
  }

  private static func removeIfPresent(_ url: URL) throws {
    do { try FileManager.default.removeItem(at: url) }
    catch let error as CocoaError where error.code == .fileNoSuchFile { }
  }
}
