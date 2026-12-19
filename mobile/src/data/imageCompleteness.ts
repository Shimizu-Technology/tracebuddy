// Whether a picture file has all its bytes. Image.getSize reads only the header on iOS and Android, and Skia's decoder
// fills in what is missing from a cut-off file without an error, so neither one notices a photo that stops part way.

function base64Value(code: number) {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  if (code >= 48 && code <= 57) return code + 4
  return code === 43 ? 62 : code === 47 ? 63 : 0
}

/** The bytes in a base64 string, without making a decoded copy of a large photo. Past the end they read as -1. */
function base64Bytes(base64: string) {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const length = Math.floor(base64.length / 4) * 3 - padding
  const at = (index: number) => {
    if (index < 0 || index >= length) return -1
    const start = Math.floor(index / 3) * 4
    const part = index % 3
    const left = base64Value(base64.charCodeAt(start + part))
    const right = base64Value(base64.charCodeAt(start + part + 1))
    return part === 0 ? (left << 2) | (right >> 4) : part === 1 ? ((left & 15) << 4) | (right >> 2) : ((left & 3) << 6) | right
  }
  const number = (index: number, count: number, littleEndian = false) => {
    let value = 0
    for (let i = 0; i < count; i += 1) value = value * 256 + at(index + (littleEndian ? count - 1 - i : i))
    return value
  }
  const text = (index: number, count: number) => String.fromCharCode(...Array.from({ length: count }, (_, i) => Math.max(0, at(index + i))))
  return { length, at, number, text }
}
type Bytes = ReturnType<typeof base64Bytes>

/** Every chunk through IEND. */
function pngIsComplete({ length, number, text }: Bytes) {
  for (let i = 8; i + 12 <= length; i += 12 + number(i, 4)) if (text(i + 4, 4) === 'IEND') return true
  return false
}

/** An end marker after the picture data starts. One before it belongs to the small preview a camera puts in the header. */
function jpegIsComplete({ length, at, number }: Bytes) {
  let i = 2
  while (i + 4 <= length && at(i) === 0xff) {
    const marker = at(i + 1)
    if (marker === 0xff) { i += 1; continue }
    const size = number(i + 2, 2)
    if (size < 2) return false
    i += 2 + size
    if (marker !== 0xda) continue
    // Picture data never contains the end marker's bytes, so a later one closes it. It is usually at the very end.
    for (let end = length - 2; end >= i; end -= 1) if (at(end + 1) === 0xd9 && at(end) === 0xff) return true
    return false
  }
  return false
}

function gifIsComplete({ length, at }: Bytes) {
  const colors = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0
  let i = 13 + colors(at(10))
  while (i < length) {
    const block = at(i)
    if (block === 0x3b) return true
    if (block === 0x21) i += 2
    else if (block === 0x2c) i += 11 + colors(at(i + 9))
    else return false
    while (i < length && at(i) !== 0) i += 1 + at(i)
    i += 1
  }
  return false
}

/** HEIC and AVIF: every box fits, and both the description and the picture data are there. */
function heifIsComplete({ length, number, text }: Bytes) {
  const found = new Set<string>()
  for (let i = 0; i + 8 <= length;) {
    const short = number(i, 4)
    const size = short === 0 ? length - i : short === 1 ? number(i + 8, 8) : short
    if (size < 8 || i + size > length) return false
    found.add(text(i + 4, 4))
    i += size
  }
  return found.has('meta') && found.has('mdat')
}

/** False for a file that was cut off, and for a format that can't show it is whole. */
export function isCompleteImage(base64: string) {
  const bytes = base64Bytes(base64)
  const { length, number, text } = bytes
  if (number(0, 4) === 0x89504e47) return pngIsComplete(bytes)
  if (number(0, 3) === 0xffd8ff) return jpegIsComplete(bytes)
  if (text(0, 4) === 'GIF8') return gifIsComplete(bytes)
  if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') return number(4, 4, true) + 8 <= length
  if (text(4, 4) === 'ftyp') return heifIsComplete(bytes)
  if (text(0, 2) === 'BM') return length >= 54 && number(2, 4, true) <= length
  return false
}
