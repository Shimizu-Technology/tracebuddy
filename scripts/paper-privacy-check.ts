import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

import { drawingImagePath } from '../mobile/src/data/practiceSource.ts'
import { readPostcard } from '../mobile/src/data/reefPostcardRecord.ts'
import { readDrawingBackupImage } from '../mobile/src/data/drawingBackupModel.ts'

// Paper privacy (#130): the boundaries that keep an unapproved paper photo off disk, out of device backups and out of
// drawing backups and exports. The pixel checks (marker sheets, camera metadata) are in
// mobile/modules/tracebuddy-ar/tests/PaperPrivacyChecks.swift; this checks the code around them. Each case fails if
// someone adds the shortcut it names.

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const title = (message: string) => console.log(`✓ ${message}`)
const ios = 'mobile/modules/tracebuddy-ar/ios/'

/** Swift source without comments, so a comment that names an API doesn't count as using it. */
function code(file: string) {
  return read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

/** One declaration's body, from its first line to the matching closing brace. */
function body(source: string, start: string) {
  const at = source.indexOf(start)
  assert.ok(at >= 0, `found ${start}`)
  let depth = 0
  for (let i = source.indexOf('{', start.endsWith('{') ? at + start.length - 1 : at); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    if (source[i] === '}' && --depth === 0) return source.slice(at, i + 1)
  }
  throw new Error(`unclosed ${start}`)
}

// Anything that could put the photo or a preview of it on disk, in a cache, the photo library or an encoded file.
const diskApis = [
  /\b(?:FileManager|FileHandle|OutputStream|createFile|fopen|fwrite)\b/, /\.write\s*\(\s*to(?:File)?\s*:/,
  /(?<![\w.])(?:Darwin\s*\.\s*)?(?:open|openat|write|pwrite|pwritev|creat|mkstemp|mkstemps|fdopen|freopen|fputs|fprintf|fputc|putc|fwrite_unlocked)\s*\(/, /\bPROT_WRITE\b/,
  /temporaryDirectory/, /NSTemporaryDirectory/, /cachesDirectory/,
  /UserDefaults/, /fileDataRepresentation/, /jpegData/, /pngData/, /heicData/, /CGImageDestination/, /PHPhotoLibrary/,
  /UIImageWriteToSavedPhotosAlbum/, /NSCache/, /URLCache/,
]

// 1. The photo and every unapproved preview stay in memory. With nothing on disk, nothing can reach a device backup
//    during crop review, and nothing is left for the next launch to clean.
{
  const memoryOnly = [
    'TraceBuddyPaperReviewStore.swift', 'TraceBuddyPaperReviewCore.swift', 'TraceBuddyPaperRequestLedger.swift',
    'TraceBuddyPaperPixels.swift', 'TraceBuddyCutoutPixels.swift', 'TraceBuddyPaperReviewView.swift', 'TraceBuddyPaperLayout.swift',
    'TraceBuddyPaperShadow.swift', 'TraceBuddyCutoutTouchUp.swift',
  ]
  const assertMemoryOnly = (file: string, source: string) => {
    for (const api of diskApis) assert.doesNotMatch(source, api, `${file} must not use ${api} (#130: the review is memory only)`)
  }
  for (const file of memoryOnly) assertMemoryOnly(file, code(ios + file))

  const extractor = 'TraceBuddyCutoutPixels.swift'
  const source = code(ios + extractor)
  // Isolate each API so a second banned token can't hide a missing rule.
  for (const statement of [
    '_ = imageBytes.write(toFile: path, atomically: false)',
    '_ = fopen(path, "wb")',
    '_ = fwrite(bytes, 1, count, file)',
    'try FileHandle(forWritingTo: path).write(contentsOf: imageBytes)',
    'let stream = OutputStream(toFileAtPath: path, append: false)',
    '_ = manager.createFile(atPath: path, contents: imageBytes)',
    'let manager = FileManager.default',
    '_ = Darwin.open(path, O_WRONLY)',
    '_ = write(fd, bytes, count)',
    '_ = creat(path, mode)',
    '_ = freopen(path, "wb", file)',
    '_ = fputs(bytes, file)',
    '_ = fprintf(file, "%s", bytes)',
    '_ = Darwin.openat(directory, path, flags)',
    '_ = pwrite(fd, bytes, count, offset)',
    '_ = pwritev(fd, vectors, count, offset)',
    '_ = mkstemp(pathTemplate)',
    '_ = mkstemps(pathTemplate, suffixLength)',
    '_ = fdopen(fd, "wb")',
    '_ = fputc(byte, file)',
    '_ = putc(byte, file)',
    '_ = fwrite_unlocked(bytes, 1, count, file)',
    '_ = mmap(nil, count, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)',
  ]) {
    assert.throws(() => assertMemoryOnly(extractor, source + '\n' + statement), /TraceBuddyCutoutPixels.swift must not use/,
      `the extractor check rejects ${statement}`)
  }
  const coordinator = code(ios + 'TraceBuddyCameraCoordinator.swift')
  const still = body(coordinator, 'private final class TraceBuddyPaperPhotoCapture')
  for (const api of diskApis) assert.doesNotMatch(still, api, `the paper still's capture must not use ${api}`)
  assert.match(coordinator, /AVCapturePhotoSettings\(format: \[kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA\]\)/,
    'the paper still is taken uncompressed, so no codec adds metadata or an embedded preview')
  title('the paper photo, its crop and its previews are never written to disk, a cache or the photo library')
}

// 2. Only the approved postcard is ever encoded, into memory, and the only file write is the postcard store.
{
  const encoder = code(ios + 'TraceBuddyPostcardPixels.swift')
  assert.match(encoder, /CGImageDestinationCreateWithData\(/, 'the postcard is encoded into memory')
  assert.doesNotMatch(encoder, /CGImageDestinationCreateWithURL|\.write\(to:/, 'the encoder never writes a file itself')
  assert.match(encoder, /case "IHDR", "PLTE", "IDAT": clean\.append/, 'only the PNG chunks that carry pixels are copied')
  const module = code(ios + 'TraceBuddyPaperReviewModule.swift')
  const postcard = body(module, 'AsyncFunction("encodePostcard")')
  const cutout = body(module, 'AsyncFunction("encodeCutout")')
  const encode = body(module, 'private func encode(')
  assert.match(postcard, /self\?\.encode\(id, revision: revision, version: version, kind: nil\)\s*\}$/)
  assert.match(cutout, /self\?\.encode\(id, revision: revision, version: version, kind: \.cutout\)\s*\}$/)
  assert.match(encode, /var result = \["id": id, "checksum": prepared\.reference\.checksum\]\s+if let kind \{ result\["kind"\] = kind\.rawValue \}\s+return result\s*\}$/,
    'JavaScript gets only the id, checksum and optional artwork kind')
  for (const declaration of [postcard, cutout, encode]) {
    for (const api of diskApis) assert.doesNotMatch(declaration, api, 'encoding keeps the PNG in memory until publication')
  }
  const reference = { id: '0F8E2C9A-4D7B-4E1A-9C3F-1234567890AB', checksum: 'a'.repeat(64) }
  for (const value of [reference, { ...reference, kind: 'cutout' }]) {
    assert.deepEqual(readPostcard(value), value)
    assert.throws(() => readPostcard({ ...value, png: 'iVBOR' }), 'the artwork reference cannot carry the PNG')
  }
  title('only the approved artwork is encoded in memory and JavaScript receives its reference')
}

// 3. The postcard file writer stages in a folder excluded from device backups. Nothing deletes a reef file on its own
//    (#248, round 7): only a grown-up's Remove postcard for good, Remove leftover files and Clear all do. Native removes
//    exactly the names it is given, after checking the exact bytes of every source JS read (round 8).
{
  const files = code(ios + 'TraceBuddyPostcardFile.swift')
  const write = body(files, 'throws -> WriteResult {')
  assert.match(write, /protection\.isExcludedFromBackup = true\s+try staging\.setResourceValues\(protection\)\s+guard try isExcludedFromBackup\(staging\)/,
    'the staging folder is excluded from backups, and checked, before anything is written into it')
  // Every write into staging comes after the folder is excluded and the exclusion is read back. Any `.write(` counts,
  // with or without options such as `.atomic`, so an extra write can't slip past the pattern (#246 review).
  const stagesAfterExclusion = (source: string) => {
    const excluded = source.indexOf('guard try isExcludedFromBackup(staging)')
    const writes = [...source.matchAll(/\.write\(/g)]
    const stagedWrites = [...source.matchAll(/\.write\(\s*to:\s*(\w+)\s*[,)]/g)]
    assert.equal(stagedWrites.length, writes.length, 'every write in the postcard writer names its destination')
    assert.ok(stagedWrites.length >= 2 && stagedWrites.every((match) => match[1].endsWith('Stage')), 'the writer writes only into staging')
    for (const match of stagedWrites) {
      assert.ok(excluded >= 0 && match.index! > excluded, `${match[1]} is written only after staging is excluded from backups`)
    }
  }
  stagesAfterExclusion(write)
  // Regression: an early write with options, ahead of the exclusion, must fail the check.
  const early = write.replace('protection.isExcludedFromBackup = true', 'try bytes.write(to: sceneStage, options: .atomic)\n    protection.isExcludedFromBackup = true')
  assert.notEqual(early, write, 'the regression case can be built from the writer')
  assert.throws(() => stagesAfterExclusion(early), 'an early write with options is caught')
  // Round 8 (#248): each write names its own staging folder and finished scene, and removes only what it created in that
  // write. A `.staging` or `scene.ready` already there is never removed or replaced.
  assert.match(write, /let token = UUID\(\)\.uuidString\s+var staging = directory\.appendingPathComponent\("\.staging-" \+ token, isDirectory: true\)/,
    'a staging folder of its own')
  assert.match(write, /let readyScene = directory\.appendingPathComponent\("scene\." \+ token \+ "\.ready"\)/, 'and a finished scene of its own')
  assert.doesNotMatch(write, /"\.staging"|"scene\.ready"/, 'it never names another write’s staging')
  assert.match(write, /defer \{\s+for url in created \{ try\? removeIfPresent\(url\) \}\s+for url in unpublished \{ try\? removeIfPresent\(url\) \}\s+\}/,
    'it cleans up only what it created')
  assert.equal((write.match(/removeIfPresent\(/g) ?? []).length, 2, 'and removes nothing else')
  assert.match(write, /try FileManager\.default\.createDirectory\(at: staging, withIntermediateDirectories: false\)\s+created\.append\(staging\)/,
    'creating its staging folder fails rather than reuse one')
  assert.match(write, /guard !FileManager\.default\.fileExists\(atPath: readyScene\.path\) else \{ throw CocoaError\(\.fileWriteFileExists\) \}\s+created\.append\(readyScene\)/,
    'and it never replaces a finished scene it did not write')
  assert.doesNotMatch(files, /static func sweep\(|contentsOfDirectory|enumerator\(at:/, 'native never lists the reef folder to decide a deletion')
  const readOnlyHelpers = ['static func load(', 'static func read(', 'static func artworkURL(', 'static func postcardURL(',
    'static func hasCutoutKind(', 'static func bridgeScene(']
  for (const helper of readOnlyHelpers) {
    assert.doesNotMatch(body(files, helper), /\.write\s*\(|\b(?:publish|removeIfPresent|sweep|rename|unlink)\s*\(|\.(?:copyItem|moveItem|removeItem|createFile|createDirectory)\s*\(/,
      `${helper} never writes or deletes a reef file`)
  }
  const removal = body(files, 'init(_ json: String) throws {')
  assert.match(removal, /Set\(object\.keys\) == \["scene", "setting", "keep", "names"\]/, 'every source and the keep set must be sent, with nothing else')
  const remove = body(files, 'static func remove(_ removal: Removal, in directory: URL) throws {')
  assert.match(remove, /guard onDisk == removal\.scene\.map\(\{ Data\(\$0\.utf8\) \}\) else \{ throw missing \}/,
    'the scene file must still be the bytes JS read, and absent when JS read none')
  assert.match(remove, /if pointers\.contains\(setting\) \{\s+guard removal\.scene != nil else \{ throw missing \}/, 'a pointer needs its scene')
  assert.equal((remove.match(/named\.formUnion\(try references\(bytes\)\.map\(\\\.id\)\)/g) ?? []).length, 2,
    'native validates the scene and an inline setting, and collects what each names')
  assert.equal((remove.match(/mentioned\.formUnion\(try uuids\(in: bytes\)\)/g) ?? []).length, 2, 'and every postcard either mentions at any depth')
  assert.match(remove, /guard named\.isSubset\(of: removal\.keep\) else \{ throw missing \}/, 'the keep set must cover both')
  assert.match(remove, /guard plainEntry\(name\), kind\(of: name\) != nil else \{ return false \}\s+guard let id = owner\(of: name\) else \{ return true \}\s+return !removal\.keep\.contains\(id\) && !mentioned\.contains\(id\)/,
    'every name is a recognised entry no source names')
  assert.match(remove, /guard allowed else \{ throw missing \}\s+for name in removal\.names \{ try removeIfPresent\(directory\.appendingPathComponent\(name\)\) \}\s*\}$/,
    'every name is checked before any is removed, and only those names are removed')
  assert.match(body(files, 'static func plainEntry('), /name != "scene\.json" && !name\.utf8\.contains\(47\) && !name\.utf8\.contains\(0\)/)
  const module = code(ios + 'TraceBuddyPaperReviewModule.swift')
  assert.equal((module.match(/TraceBuddyPostcardFile\.remove\(/g) ?? []).length, 1, 'one native removal')
  assert.match(module, /AsyncFunction\("removeReefFiles"\) \{ \(request: String\) throws in\s+try TraceBuddyPostcardFile\.remove\(TraceBuddyPostcardFile\.Removal\(request\), in: TraceBuddyPostcardFile\.directory\(\)\)\s*\}\.runOnQueue\(postcardQueue\)/)
  assert.doesNotMatch(module, /sweep/i, 'and no sweep')

  // JavaScript: the one call into native removal is reached only from the two grown-up removals; startup only reads.
  const storage = read('mobile/src/data/nativeStorage.ts')
  assert.equal((storage.match(/native\.removeReefFiles\(/g) ?? []).length, 1)
  assert.match(body(storage, "async function removeReefFiles(folder: Extract<ReefFolder, { state: 'readable' }>, names: string[]) {"), /await native\.removeReefFiles\(JSON\.stringify\(\{ \.\.\.folder\.sources, keep: folder\.keep, names \}\)\)/,
    'native always gets the exact bytes of every source and the keep set')
  assert.equal((storage.match(/\bremoveReefFiles\(/g) ?? []).length, 4, 'declared, called natively, and used by the two removals')
  assert.match(body(storage, 'export async function removePostcardFilesInQueue('), /folder\.leftovers\.filter\(\(name\) => postcardFileOwner\(name\) === id\)/,
    'Remove postcard for good removes only files of that postcard the saved scene no longer names')
  assert.match(body(storage, 'export async function removeReefLeftoversInQueue('),
    /if \(listed\.length !== now\.size \|\| listed\.some\(\(name\) => !now\.has\(name\)\)\) return false\s+if \(!isCurrent\(\)\) return false\s+await removeReefFiles\(folder, \[\.\.\.listed\]\)/,
    'Remove leftover files removes exactly what the grown-up was shown, nothing if that changed, and nothing once the approval ended')
  assert.doesNotMatch(body(storage, 'export async function sweepExpiredHandoffsInQueue(').replace(/\/\/.*$/gm, ''), /postcard|reef/i, 'launch never touches the reef folder')
  assert.doesNotMatch(body(storage, 'export async function reefFilesOnDevice('), /remove|write|setItem/i, 'the Grown-ups check only reads')
  const sources = readdirSync(new URL('../mobile/src', import.meta.url), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file)).map((file) => 'mobile/src/' + file.split('\\').join('/'))
  const callers = (name: string) => sources.filter((file) => new RegExp(`\\b${name}\\(`).test(read(file)))
  assert.deepEqual(callers('removePostcardFilesInQueue'), ['mobile/src/data/nativeStorage.ts', 'mobile/src/data/reefScene.ts'])
  assert.deepEqual(callers('removeReefLeftoversInQueue'), ['mobile/src/data/nativeStorage.ts', 'mobile/src/data/reefScene.ts'])
  assert.deepEqual(callers('removeReefLeftovers'), ['mobile/src/data/reefScene.ts', 'mobile/src/features/reef/PostcardRecovery.tsx'])
  const scene = read('mobile/src/data/reefScene.ts')
  assert.equal((scene.match(/removePostcardFilesInQueue\(id\)/g) ?? []).length, 1, 'one call, inside removeForGood')
  assert.match(body(scene, 'const removeForGood = async (id: string, written: Promise<boolean>) =>'),
    /if \(!await written\) return false\s+return removePostcardFilesInQueue\(id\)/, 'and only after the scene that drops it is saved, reporting whether no source names it')
  assert.match(body(storage, 'export async function removePostcardFilesInQueue('),
    /if \(folder\.state !== 'readable' \|\| folder\.keep\.includes\(id\)\) return false/, 'Remove for good fails while any readable source still names it (I1)')
  assert.equal((scene.match(/removeForGood\(/g) ?? []).length, 3, 'reached from detach (either place) and erase only')
  const leftovers = read('mobile/src/features/reef/PostcardRecovery.tsx')
  assert.equal((leftovers.match(/removeReefLeftovers\(/g) ?? []).length, 1)
  assert.match(leftovers, /label="Remove leftover files"/, 'behind the grown-up hold')
  title('a postcard being saved is excluded from device backups, and no reef file is deleted except by a grown-up’s removal')
}

// 4. Postcards never enter drawing backups or exports. The export reads every image through readDrawingBackupImage
//    (mobile/src/data/drawingBackup.ts), so that reader is driven here with a device whose reef files all exist: each
//    one must come back empty without being read, and an ordinary kept photo beside them must still be exported.
{
  const docs = 'file:///var/mobile/Containers/Data/Application/X/Documents/'
  const reef = [
    `${docs}tracebuddy-keepsakes/.reef/0F8E2C9A-4D7B-4E1A-9C3F-1234567890AB.png`,
    `${docs}tracebuddy-keepsakes/.reef/0F8E2C9A-4D7B-4E1A-9C3F-1234567890AB.cutout.png`,
    `${docs}tracebuddy-keepsakes/.reef/scene.json`,
    `${docs}tracebuddy-keepsakes/.reef/scene.ready`,
    `${docs}tracebuddy-keepsakes/.reef/.staging/postcard.png`,
    `${docs}tracebuddy-keepsakes/.staging`,
    `${docs}tracebuddy-keepsakes/../tracebuddy-keepsakes/.reef/0F8E2C9A-4D7B-4E1A-9C3F-1234567890AB.png`,
  ]
  const kept = `${docs}tracebuddy-keepsakes/photo-1.jpg`
  const files = new Map([...reef, kept].map((uri) => [uri, Buffer.from(`bytes of ${uri}`).toString('base64')]))
  const reads: string[] = []
  const io = {
    getInfo: async (uri: string) => files.has(uri) ? { exists: true as const, isDirectory: false, size: 64 } : { exists: false as const },
    readBase64: async (uri: string) => {
      reads.push(uri)
      return files.get(uri) ?? ''
    },
  }
  for (const uri of reef) {
    const image = await readDrawingBackupImage(uri, docs, 1024 * 1024, io)
    assert.equal(image.base64, null, `the drawing backup refuses ${uri}`)
    assert.equal(drawingImagePath(uri, docs), null, `${uri} is never a drawing's photo`)
  }
  assert.deepEqual(reads, [], 'no reef file is even read for a backup')
  const control = await readDrawingBackupImage(kept, docs, 1024 * 1024, io)
  assert.equal(control.base64, files.get(kept), 'a kept photo is still exported (the control)')
  assert.equal(drawingImagePath(kept, docs), 'tracebuddy-keepsakes/photo-1.jpg', 'and still names a drawing photo')
  title('reef postcards and their temporary files can never be part of a drawing backup or export')
}

// 5. Showing a postcard leaves no copy behind: no image disk cache.
{
  const artwork = read('mobile/src/features/reef/PostcardArtwork.tsx')
  assert.match(artwork, /cachePolicy="none"/, 'postcards are drawn with no image cache')
  assert.equal((artwork.match(/<Image\b/g) ?? []).length, 1, 'the postcard has one image, and it is uncached')
  title('a postcard on screen is never copied into an image cache')
}

// 6. Paper off and the quarantine list (#248) are checked where the file is opened, so no screen can skip them.
{
  const sources = readdirSync(new URL('../mobile/src', import.meta.url), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file)).map((file) => 'mobile/src/' + file.split('\\').join('/'))
  const openers = sources.filter((file) => /\bread(?:Postcard|Cutout)URL\s*(?:\?\.)?\(/.test(read(file)))
  assert.deepEqual(openers, ['mobile/src/features/reef/usePostcardPixels.ts'], 'only usePostcardPixels opens a postcard file')
  const artwork = read('mobile/src/features/reef/usePostcardPixels.ts')
  assert.match(artwork, /const blocked = !card \|\| hidden \|\| \(kind === 'cutout' && !reefCutoutEnabled\) \|\| postcardBlocked\(card, reefPaperEnabled\)/)
  assert.match(artwork, /useEffect\(\(\) => \{\n\s+if \(blocked \|\| !id \|\| !checksum \|\| !key\) return\n/, 'a blocked postcard is never read')
  title('only one hook opens postcard files, and it checks paper off and the quarantine first')
}
