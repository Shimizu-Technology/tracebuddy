// Whether a picture file has all its bytes. Image.getSize reads only the header on iOS and Android, so it doesn't notice a
// photo that stops part way.

function base64Value(code: number) {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  if (code >= 48 && code <= 57) return code + 4
  return code === 43 ? 62 : code === 47 ? 63 : 0
}

/** Part of a file: the bytes in `base64`, which begin at `start`. Bytes outside it read as -1. No decoded copy is made. */
function bytesFrom(base64: string, start: number) {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const length = Math.floor(base64.length / 4) * 3 - padding
  const at = (position: number) => {
    const index = position - start
    if (index < 0 || index >= length) return -1
    const part = index % 3
    const character = (index - part) / 3 * 4 + part
    const left = base64Value(base64.charCodeAt(character))
    const right = base64Value(base64.charCodeAt(character + 1))
    return part === 0 ? (left << 2) | (right >> 4) : part === 1 ? ((left & 15) << 4) | (right >> 2) : ((left & 3) << 6) | right
  }
  const number = (position: number, count: number, littleEndian = false) => {
    let value = 0
    for (let i = 0; i < count; i += 1) value = value * 256 + at(position + (littleEndian ? count - 1 - i : i))
    return value
  }
  const text = (position: number, count: number) => String.fromCharCode(...Array.from({ length: count }, (_, i) => Math.max(0, at(position + i))))
  return { start, end: start + length, at, number, text }
}
type Bytes = ReturnType<typeof bytesFrom>

/** A check that asks for the bytes it needs by position and count, so a file doesn't have to be read whole. */
type Check = Generator<[position: number, count: number, window?: number], boolean, Bytes>

const windowBytes = 48 * 1024
const pngWindowBytes = 16 * windowBytes
const jpegEnd = [0xff, 0xd9]
/**
 * How far from the end of the file to look for the end of the picture, because phones add their own data after it.
 * A motion photo adds a whole video. That is longer, but this much of one practically always has a JPEG end marker in it.
 */
const maxTailBytes = 16 * windowBytes

/** Whether `pattern` is near the end of the file and not before `from`. */
function* endsWithin(length: number, from: number, pattern: number[]): Check {
  const first = Math.max(from, length - maxTailBytes)
  let end = length
  while (end - first >= pattern.length) {
    const start = Math.max(first, end - windowBytes)
    const bytes = yield [start, end - start]
    for (let i = end - pattern.length; i >= start; i -= 1) {
      if (pattern.every((byte, offset) => bytes.at(i + offset) === byte)) return true
    }
    if (start === first) return false
    // The next part overlaps this one, in case the pattern lies across the two.
    end = start + pattern.length - 1
  }
  return false
}

/** An end marker after the picture data starts. One before it belongs to the small preview a camera puts in the header. */
function* jpegIsComplete(length: number): Check {
  let i = 2
  while (i + 2 <= length) {
    const bytes = yield [i, 4]
    if (bytes.at(i) !== 0xff) return false
    const marker = bytes.at(i + 1)
    // A fill byte, then the markers with no length after them: TEM and the restart markers.
    if (marker === 0xff) { i += 1; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const size = bytes.number(i + 2, 2)
    if (size < 2) return false
    i += 2 + size
    // Picture data never contains the end marker's bytes, so one after this point means all of it is there.
    if (marker === 0xda) return yield* endsWithin(length, i, jpegEnd)
  }
  return false
}

function* gifIsComplete(length: number): Check {
  const colors = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0
  let i = 13 + colors((yield [10, 1]).at(10))
  while (i < length) {
    const bytes = yield [i, Math.min(10, length - i)]
    const block = bytes.at(i)
    if (block === 0x3b) return true
    if (block === 0x21) i += 2
    else if (block === 0x2c) i += 11 + colors(bytes.at(i + 9))
    else return false
    while (i < length) {
      const size = (yield [i, 1]).at(i)
      if (size < 0) return false
      i += 1 + size
      if (size === 0) break
    }
  }
  return false
}

/**
 * HEIC and AVIF: the boxes fill the file exactly, and both the description and the picture data are there. A box with no
 * size runs to wherever the file happens to end, so nothing in it can show that it wasn't cut off.
 */
function* heifIsComplete(length: number): Check {
  const found = new Set<string>()
  let i = 0
  while (i < length) {
    if (i + 8 > length) return false
    const bytes = yield [i, Math.min(16, length - i)]
    const long = bytes.number(i, 4) === 1
    if (long && i + 16 > length) return false
    const size = long ? bytes.number(i + 8, 8) : bytes.number(i, 4)
    if (size < (long ? 16 : 8) || i + size > length) return false
    found.add(bytes.text(i + 4, 4))
    i += size
  }
  return found.has('meta') && found.has('mdat')
}

const isPngChunkType = (bytes: Bytes, at: number) =>
  [0, 1, 2, 3].every((offset) => {
    const code = bytes.at(at + offset)
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
  })

/**
 * PNG: 8-byte signature, then a 13-byte IHDR with non-zero dimensions, then chunks whose declared boundaries fit inside
 * the file up to the first zero-length IEND. Extra phone data after IEND is allowed.
 */
function* pngIsComplete(length: number): Check {
  if (length < 45) return false
  const header = yield [0, 33]
  if (header.number(0, 4) !== 0x89504e47 || header.number(4, 4) !== 0x0d0a1a0a) return false
  if (header.number(8, 4) !== 13 || header.text(12, 4) !== 'IHDR') return false
  if (header.number(16, 4) === 0 || header.number(20, 4) === 0) return false
  let i = 33
  while (i + 12 <= length) {
    const chunk = yield [i, 8, pngWindowBytes]
    const size = chunk.number(i, 4)
    if (size > 0x7fffffff || !isPngChunkType(chunk, i + 4) || i + 12 + size > length) return false
    if (chunk.text(i + 4, 4) === 'IEND') return size === 0
    i += 12 + size
  }
  return false
}

/** False for a file that was cut off, and for a format that can't show it is whole. */
function* imageIsComplete(length: number): Check {
  if (length < 12) return false
  const { number, text } = yield [0, 12]
  if (number(0, 4) === 0x89504e47) return yield* pngIsComplete(length)
  if (number(0, 3) === 0xffd8ff) return yield* jpegIsComplete(length)
  if (text(0, 4) === 'GIF8') return yield* gifIsComplete(length)
  if (text(4, 4) === 'ftyp') return yield* heifIsComplete(length)
  // These two say how long the file is. A length too short for the format's own headers was never filled in.
  const [size, smallest] = text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP' ? [number(4, 4, true) + 8, 20]
    : text(0, 2) === 'BM' ? [number(2, 4, true), 54] : [0, 1]
  return size >= smallest && size <= length
}

export function isCompleteImage(base64: string) {
  const bytes = bytesFrom(base64, 0)
  const check = imageIsComplete(bytes.end)
  let step = check.next()
  while (!step.done) step = check.next(bytes)
  return step.value
}

export type ReadBase64Range = (position: number, length: number) => Promise<string>

/** The same check on a file, reading only the parts it needs. */
export async function isCompleteImageFile(length: number, read: ReadBase64Range) {
  const check = imageIsComplete(length)
  let bytes = bytesFrom('', 0)
  let step = check.next()
  while (!step.done) {
    const [position, count, readWindow = windowBytes] = step.value
    if (position < bytes.start || position + count > bytes.end) {
      bytes = bytesFrom(await read(position, Math.min(length - position, Math.max(count, readWindow))), position)
    }
    step = check.next(bytes)
  }
  return step.value
}

/** Whether a file holds exactly these bytes, comparing one part at a time. */
export async function fileHasBase64(length: number, read: ReadBase64Range, base64: string) {
  if (bytesFrom(base64, 0).end !== length) return false
  const part = 16 * windowBytes
  for (let i = 0; i < length; i += part) {
    const start = i / 3 * 4
    if (await read(i, Math.min(part, length - i)) !== base64.slice(start, start + part / 3 * 4)) return false
  }
  return true
}
