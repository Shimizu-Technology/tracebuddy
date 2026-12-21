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
    let paper: Paper
  }

  // Clear all (including on rollback) owns this directory. Normal gallery
  // cleanup and backup skip it. Files are addressed by validated local IDs.
  static let folder = "tracebuddy-keepsakes/.reef"
  static let sceneVersion = 5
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
    guard version == sceneVersion else { throw missing }
    let scene = try decoder.decode(Scene.self, from: record)
    var kept = scene.paper.postcards.compactMap { $0 } + scene.paper.recovery
    kept += scene.slots.compactMap { $0?.friend?.postcard ?? $0?.postcard }
    guard scene.slots.count == 2, scene.paper.postcards.count == 2,
          kept.allSatisfy(\.valid), Set(kept.map(\.id)).count == kept.count else { throw missing }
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
                    isCurrent: () -> Bool = { true }) throws -> WriteResult {
    let bytes = Data(record.utf8)
    guard bytes.count <= maxSceneBytes else { return .full }
    let refs = try references(bytes)
    // Moving or undoing existing references does not read the PNGs. A fresh
    // import may carry a missing reference forward, but cannot introduce one.
    if let incoming {
      guard refs.contains(incoming.reference) else { throw missing }
      var total = incoming.png.count
      var previous: [Reference]?
      for ref in refs where ref != incoming.reference {
        do {
          total += try size(file(ref.id, in: directory))
        } catch {
          if previous == nil { previous = try load(in: directory).1 }
          guard previous?.contains(ref) == true else { throw error }
        }
      }
      if total > maxPostcardBytes { return .full }
    }

    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let sceneStage = directory.appendingPathComponent("scene.pending")
    let imageStage = directory.appendingPathComponent("postcard.pending")
    let scene = directory.appendingPathComponent("scene.json")
    var unpublishedImage: URL?
    defer {
      try? removeIfPresent(sceneStage)
      try? removeIfPresent(imageStage)
      if let unpublishedImage { try? removeIfPresent(unpublishedImage) }
    }
    try stage(bytes, at: sceneStage)
    if let incoming {
      let target = file(incoming.reference.id, in: directory)
      // A published file is immutable. An interrupted retry can reuse the
      // already complete file with the exact checksum.
      if FileManager.default.fileExists(atPath: target.path) {
        _ = try postcardURL(incoming.reference, in: directory)
      } else {
        try stage(incoming.png, at: imageStage)
        try publish(imageStage, to: target)
        unpublishedImage = target
      }
      // A backup may run between the two renames. Its scene must never
      // reference a PNG still excluded from backup, including reused files.
      try includeInBackup(target)
    }
    guard isCurrent() else { return .revoked }
    try publish(sceneStage, to: scene)
    unpublishedImage = nil
    // Publication already landed. A failed scene attribute update is not a retry.
    try? includeInBackup(scene)
    return .saved
  }

  /// Run after the surrounding operation can no longer undo its scene write,
  /// or at startup. A failed read leaves all possibly owned files alone.
  static func sweep(in directory: URL) throws {
    try removeIfPresent(directory.appendingPathComponent("scene.pending"))
    try removeIfPresent(directory.appendingPathComponent("postcard.pending"))
    let (_, refs) = try load(in: directory)
    let kept = Set(refs.map(\.id))
    for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) where url.pathExtension == "png" {
      let name = url.deletingPathExtension().lastPathComponent
      if UUID(uuidString: name)?.uuidString == name && !kept.contains(name) { try removeIfPresent(url) }
    }
  }

  private static func stage(_ bytes: Data, at url: URL) throws {
    try removeIfPresent(url)
    var target = url
    try Data().write(to: target)
    var protection = URLResourceValues()
    protection.isExcludedFromBackup = true
    try target.setResourceValues(protection)
    try bytes.write(to: target)
  }

  private static func publish(_ stage: URL, to target: URL) throws {
    guard rename(stage.path, target.path) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
  }

  private static func includeInBackup(_ url: URL) throws {
    var target = url
    var protection = URLResourceValues()
    protection.isExcludedFromBackup = false
    try target.setResourceValues(protection)
  }

  private static func removeIfPresent(_ url: URL) throws {
    do { try FileManager.default.removeItem(at: url) }
    catch let error as CocoaError where error.code == .fileNoSuchFile { }
  }
}
