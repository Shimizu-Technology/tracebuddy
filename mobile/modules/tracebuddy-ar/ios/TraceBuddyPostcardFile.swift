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

  // Older readers ignore this name and can still rewrite the v5 scene.
  // Bind the marker to the same approved reference, including its checksum.
  private static func cutoutKindMarker(_ ref: Reference, in directory: URL) -> URL {
    directory.appendingPathComponent(ref.id + "." + ref.checksum + ".cutout-kind")
  }

  /// The shared scene on disk uses v5's two-field references. The separate file
  /// name carries the kind through older builds' scene edits, which preserve the
  /// reference even when their ordinary postcard file is absent.
  private static func encodeScene(_ record: Data, version: Int, cutouts: Set<String>) throws -> Data {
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

    scene["version"] = version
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
    return try JSONSerialization.data(withJSONObject: scene)
  }

  private static func load(in directory: URL) throws -> (Data, [Reference]) {
    let url = directory.appendingPathComponent("scene.json")
    guard try size(url) <= maxSceneBytes else { throw missing }
    let record = try Data(contentsOf: url)
    let refs = try references(record)
    if try JSONDecoder().decode(Version.self, from: record).version == cutoutSceneVersion {
      // Migrate opted-in development builds. Move existing approved cutouts
      // before publishing a scene an old reader can open. A retry can pick up
      // either name while the version-8 record still owns the asset.
      for ref in refs where ref.kind == .cutout {
        let legacy = file(Reference(id: ref.id, checksum: ref.checksum), in: directory)
        let target = file(ref, in: directory)
        if !FileManager.default.fileExists(atPath: target.path), FileManager.default.fileExists(atPath: legacy.path) {
          try publish(legacy, to: file(ref, in: directory))
        }
        if !FileManager.default.fileExists(atPath: target.path) {
          try Data().write(to: cutoutKindMarker(ref, in: directory), options: .atomic)
        }
      }
      let compatible = try encodeScene(record, version: sceneVersion, cutouts: [])
      try compatible.write(to: url, options: .atomic)
      return (compatible, refs)
    }
    let classified = refs.map { ref in
      let cutout = Reference(id: ref.id, checksum: ref.checksum, kind: .cutout)
      return FileManager.default.fileExists(atPath: file(cutout, in: directory).path)
        || FileManager.default.fileExists(atPath: cutoutKindMarker(ref, in: directory).path) ? cutout : ref
    }
    return (record, classified)
  }

  static func read(in directory: URL) throws -> String {
    let (record, refs) = try load(in: directory)
    let cutouts = Set(refs.filter { $0.kind == .cutout }.map(\.id))
    let bridgeRecord = cutouts.isEmpty ? record : try encodeScene(record, version: cutoutSceneVersion, cutouts: cutouts)
    guard let value = String(data: bridgeRecord, encoding: .utf8) else { throw missing }
    return value
  }

  static func artworkURL(_ ref: Reference, in directory: URL) throws -> URL {
    guard try load(in: directory).1.contains(ref) else { throw missing }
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
  static func write(_ record: String, in directory: URL, incoming: Prepared? = nil,
                    verifyBackup: (URL) throws -> Void = requireBackupEligibility,
                    isCurrent: () -> Bool = { true },
                    commit: ((@Sendable () throws -> Void) throws -> Bool)? = nil) throws -> WriteResult {
    let bytes = Data(record.utf8)
    guard bytes.count <= maxSceneBytes else { return .full }
    let refs = try references(bytes)
    // An edit may carry a missing reference forward, but cannot introduce one.
    if let incoming, !refs.contains(incoming.reference) { throw missing }
    var total = incoming?.png.count ?? 0
    var previous: [Reference]?
    for ref in refs where ref != incoming?.reference {
      do {
        total += try size(file(ref, in: directory))
      } catch {
        if previous == nil { previous = try load(in: directory).1 }
        guard previous?.contains(ref) == true else { throw error }
      }
    }
    if incoming != nil, total > maxPostcardBytes { return .full }

    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var staging = directory.appendingPathComponent(".staging", isDirectory: true)
    let sceneStage = staging.appendingPathComponent("scene.json")
    let imageStage = staging.appendingPathComponent("postcard.png")
    let readyScene = directory.appendingPathComponent("scene.ready")
    let scene = directory.appendingPathComponent("scene.json")
    var unpublishedImage: URL?
    defer {
      try? removeIfPresent(staging)
      try? removeIfPresent(readyScene)
      if let unpublishedImage { try? removeIfPresent(unpublishedImage) }
    }
    try removeIfPresent(staging)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false)
    var protection = URLResourceValues()
    protection.isExcludedFromBackup = true
    try staging.setResourceValues(protection)
    guard try isExcludedFromBackup(staging) else { throw CocoaError(.fileWriteUnknown) }
    let sceneBytes = try JSONDecoder().decode(Version.self, from: bytes).version == cutoutSceneVersion
      ? encodeScene(bytes, version: sceneVersion, cutouts: [])
      : bytes
    try sceneBytes.write(to: sceneStage)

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
    try publish(sceneStage, to: readyScene)
    try verifyBackup(readyScene)
    if let target {
      if stageImage {
        try publish(imageStage, to: target)
        if !hadImage { unpublishedImage = target }
      }
      try verifyBackup(target)
    }
    if let commit {
      guard try commit({ try publish(readyScene, to: scene) }) else { return .revoked }
    } else {
      guard isCurrent() else { return .revoked }
      try publish(readyScene, to: scene)
    }
    unpublishedImage = nil
    return .saved
  }

  /// Run after the surrounding operation can no longer undo its scene write,
  /// or at startup. A failed read leaves all possibly owned files alone.
  static func sweep(in directory: URL) throws {
    try removeIfPresent(directory.appendingPathComponent("scene.pending"))
    try removeIfPresent(directory.appendingPathComponent("postcard.pending"))
    try removeIfPresent(directory.appendingPathComponent(".staging", isDirectory: true))
    try removeIfPresent(directory.appendingPathComponent("scene.ready"))
    let (_, refs) = try load(in: directory)
    let kept = Set(refs.map { file($0, in: directory).lastPathComponent })
    for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) where url.pathExtension == "png" {
      let stem = url.deletingPathExtension().lastPathComponent
      let id = stem.hasSuffix(".cutout") ? String(stem.dropLast(".cutout".count)) : stem
      if UUID(uuidString: id)?.uuidString == id && !kept.contains(url.lastPathComponent) { try removeIfPresent(url) }
    }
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
