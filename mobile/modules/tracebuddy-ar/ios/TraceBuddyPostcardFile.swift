import Foundation

enum TraceBuddyPostcardFile {
  // Existing Clear all (including on rollback) removes this directory. The normal
  // drawing-image sweep skips the dot directory, and no drawing path can name it.
  static let folder = "tracebuddy-keepsakes/.reef"
  static let maxBytes = 16 * 1024 * 1024

  static func directory() throws -> URL {
    try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
      .appendingPathComponent(folder, isDirectory: true)
  }

  static func read(in directory: URL) throws -> String {
    try discardStage(in: directory)
    let url = directory.appendingPathComponent("scene.json")
    let length = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    guard length > 0, length <= maxBytes else { throw CocoaError(.fileReadCorruptFile) }
    return try String(contentsOf: url, encoding: .utf8)
  }

  static func write(_ record: String, in directory: URL) throws {
    let bytes = Data(record.utf8)
    guard bytes.count <= maxBytes else { throw CocoaError(.fileWriteOutOfSpace) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try discardStage(in: directory)
    var stage = directory.appendingPathComponent("scene.pending")
    defer { try? discardStage(in: directory) }
    // An interrupted staging file must not travel with a device backup.
    try Data().write(to: stage)
    var protection = URLResourceValues()
    protection.isExcludedFromBackup = true
    try stage.setResourceValues(protection)
    try bytes.write(to: stage)
    var target = directory.appendingPathComponent("scene.json")
    // Same-volume rename is one publication, even when the destination exists.
    guard rename(stage.path, target.path) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    // Publication already landed. Backup inclusion is best effort and never
    // turns a committed action into a retry or a duplicate.
    protection.isExcludedFromBackup = false
    try? target.setResourceValues(protection)
  }

  private static func discardStage(in directory: URL) throws {
    do { try FileManager.default.removeItem(at: directory.appendingPathComponent("scene.pending")) }
    catch let error as CocoaError where error.code == .fileNoSuchFile { }
  }
}
