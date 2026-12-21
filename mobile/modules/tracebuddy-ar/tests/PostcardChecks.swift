import CoreGraphics
import Foundation
import ImageIO

@main
enum PostcardChecks {
  static func main() throws {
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
    let id = UUID().uuidString
    let json = "{\"version\":4,\"postcards\":[{\"id\":\"\(id)\",\"png\":\"\(encoded.base64EncodedString())\"}]}"
    try TraceBuddyPostcardFile.write(json, in: folder)
    // A stop before rename leaves the last committed file, and read removes the abandoned stage.
    let pending = folder.appendingPathComponent("scene.pending")
    try Data("interrupted write".utf8).write(to: pending)
    let persisted = try TraceBuddyPostcardFile.read(in: folder)
    precondition(!FileManager.default.fileExists(atPath: pending.path))
    let record = try JSONSerialization.jsonObject(with: Data(persisted.utf8)) as! [String: Any]
    let card = (record["postcards"] as! [[String: String]])[0]
    precondition(card["id"] == id)
    let stored = Data(base64Encoded: card["png"]!)!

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
    try TraceBuddyPostcardFile.write("{}", in: folder)
    let replaced = try TraceBuddyPostcardFile.read(in: folder)
    precondition(replaced == "{}")
    print("Postcard bytes preserve the reviewed page, exclude the surrounding target and carry no metadata chunks")
  }
}
