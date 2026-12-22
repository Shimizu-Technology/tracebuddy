import CryptoKit
import Foundation

enum TraceBuddyPostcardFile {
  struct Reference: Decodable, Equatable {
    let id: String
    let checksum: String

    var valid: Bool {
      UUID(uuidString: id)?.uuidString == id && checksum.utf8.count == 64
        && checksum.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
  }

  struct Prepared {
    let reference: Reference
    let png: Data

    init(id: String, png: Data) {
      self.reference = Reference(id: id, checksum: Self.checksum(png))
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
    guard version == sceneVersion || version == vectorRemovalVersion else { throw missing }
    let scene = try decoder.decode(Scene.self, from: record)
    let slotRefs = scene.slots.compactMap { $0?.friend?.postcard ?? $0?.postcard }
    guard scene.slots.count == 2 else { throw missing }
    if version == vectorRemovalVersion {
      guard scene.paper == nil, slotRefs.isEmpty else { throw missing }
      return []
    }
    guard let paper = scene.paper, paper.postcards.count == 2 else { throw missing }
    let kept = paper.postcards.compactMap { $0 } + paper.recovery + slotRefs
    guard kept.allSatisfy(\.valid), Set(kept.map(\.id)).count == kept.count else { throw missing }
    return kept
  }

  private static func size(_ url: URL) throws -> Int {
    let fields = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
    guard fields.isRegularFile == true, let size = fields.fileSize, size > 0 else { throw missing }
    return size
  }

  private static func file(_ id: String, in directory: URL) -> URL {
    directory.appendingPathComponent(id + ".png")
  }

  private static func load(in directory: URL) throws -> (Data, [Reference]) {
    let url = directory.appendingPathComponent("scene.json")
    guard try size(url) <= maxSceneBytes else { throw missing }
    let record = try Data(contentsOf: url)
    // The scene owns references even when a PNG is missing. The image reader
    // handles unavailable bytes without blocking other drawing operations.
    return (record, try references(record))
  }

  static func read(in directory: URL) throws -> String {
    let (record, _) = try load(in: directory)
    guard let value = String(data: record, encoding: .utf8) else { throw missing }
    return value
  }

  static func postcardURL(_ ref: Reference, in directory: URL) throws -> URL {
    guard ref.valid else { throw missing }
    let url = file(ref.id, in: directory)
    guard try size(url) <= maxPostcardBytes,
          Prepared.checksum(try Data(contentsOf: url)) == ref.checksum else { throw missing }
    return url
  }

  /// The JS library queue orders scene writes with drawing recovery and Clear all.
  /// All disk operations here run on the module's file queue. The caller checks
  /// the grown-up request again at the final publication boundary.
  static func write(_ record: String, in directory: URL, incoming: Prepared? = nil,
                    verifyBackup: (URL) throws -> Void = requireBackupEligibility,
                    isCurrent: () -> Bool = { true }) throws -> WriteResult {
    let bytes = Data(record.utf8)
    guard bytes.count <= maxSceneBytes else { return .full }
    let refs = try references(bytes)
    // An edit may carry a missing reference forward, but cannot introduce one.
    if let incoming, !refs.contains(incoming.reference) { throw missing }
    var total = incoming?.png.count ?? 0
    var previous: [Reference]?
    for ref in refs where ref != incoming?.reference {
      do {
        total += try size(file(ref.id, in: directory))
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
    try bytes.write(to: sceneStage)

    // Exclude the staging directory, not its files. Clearing a file's
    // exclusion can return before macOS clears the on-disk attribute.
    let target = incoming.map { file($0.reference.id, in: directory) }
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
    guard isCurrent() else { return .revoked }
    try publish(readyScene, to: scene)
    unpublishedImage = nil
    return .saved
  }

  /// Removes exactly the files a grown-up's removal names (#248). Nothing in TraceBuddy deletes reef files on its own:
  /// this runs only for Remove postcard for good and Remove leftover pictures (Clear all removes the whole folder).
  /// `record` is the scene JS read, or nil when no scene is in force (no reef pointer). With a record, `scene.json` must
  /// still be exactly those bytes, and no name may belong to a postcard it names. Every name must be a plain entry of
  /// this folder other than `scene.json`. If any check fails, nothing is removed.
  static func remove(_ names: [String], in directory: URL, record: String?) throws {
    var named = Set<String>()
    if let record {
      let bytes = Data(record.utf8)
      let scene = directory.appendingPathComponent("scene.json")
      guard bytes.count <= maxSceneBytes, try size(scene) <= maxSceneBytes, try Data(contentsOf: scene) == bytes else { throw missing }
      named = Set(try references(bytes).map(\.id))
    }
    guard names.allSatisfy({ plainEntry($0) && owner(of: $0).map { !named.contains($0) } != false }) else { throw missing }
    for name in names { try removeIfPresent(directory.appendingPathComponent(name)) }
  }

  /// A direct entry of the reef folder other than its scene: no path separator, no `.` or `..`, no NUL.
  static func plainEntry(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".." && name != "scene.json" && !name.utf8.contains(47) && !name.utf8.contains(0)
  }

  /// The postcard a file name belongs to, or nil (#248). The same rule as postcardFileOwner in reefPostcardRecord.ts:
  /// `^<UUID>(\.[a-z0-9-]+)*\.png$` over ASCII bytes, where `<UUID>` is upper case as this app writes it.
  static func owner(of name: String) -> String? {
    let bytes = Array(name.utf8)
    let suffix = Array(".png".utf8)
    guard bytes.count >= 36 + suffix.count, Array(bytes.suffix(suffix.count)) == suffix else { return nil }
    for (index, byte) in bytes.prefix(36).enumerated() {
      let ok = [8, 13, 18, 23].contains(index) ? byte == 45 : (48...57).contains(byte) || (65...70).contains(byte)
      guard ok else { return nil }
    }
    let middle = bytes[36..<(bytes.count - suffix.count)]
    if !middle.isEmpty {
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
