// Pure-TypeScript inspection and defense-in-depth stripping for photo metadata (#247).
// On device (iOS and Android), TraceBuddy re-encodes pixels natively so EXIF orientation is baked in
// and non-JPEG/PNG formats (such as HEIC) become clean JPEG/PNG files. This module verifies that no
// metadata survives in JPEG/PNG bytes and provides byte-level JPEG/PNG allowlist stripping.

export const maxPhotoPixelSide = 2048
export const photoJpegQuality = 0.85

export type ImageFormatKind = 'jpeg' | 'png' | 'heif' | 'webp' | 'gif' | 'bmp' | 'unknown'

export type ImageMetadataReport = {
  format: ImageFormatKind
  complete: boolean
  hasMetadata: boolean
  needsReencode: boolean
  /** EXIF orientation tag (1-8) when present in a JPEG APP1 or PNG eXIf segment, otherwise null. */
  orientation: number | null
  /** True when a JPEG uses 4 channels (CMYK/YCCK) or carries an Adobe APP14 color transform. */
  hasCmykOrAdobeTransform: boolean
  findings: string[]
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const base64Decode = new Int16Array(128).fill(-1)
for (let i = 0; i < base64Alphabet.length; i += 1) base64Decode[base64Alphabet.charCodeAt(i)] = i

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '')
  if (clean.length === 0 || clean.length % 4 !== 0) return new Uint8Array(0)
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const out = new Uint8Array((clean.length / 4) * 3 - padding)
  let offset = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i)
    const c1 = clean.charCodeAt(i + 1)
    const c2 = clean.charCodeAt(i + 2)
    const c3 = clean.charCodeAt(i + 3)
    const a = c0 < 128 ? base64Decode[c0] : -1
    const b = c1 < 128 ? base64Decode[c1] : -1
    const c = c2 === 61 ? 0 : c2 < 128 ? base64Decode[c2] : -1
    const d = c3 === 61 ? 0 : c3 < 128 ? base64Decode[c3] : -1
    if (a < 0 || b < 0 || c < 0 || d < 0) return new Uint8Array(0)
    const triple = (a << 18) | (b << 12) | (c << 6) | d
    out[offset++] = (triple >> 16) & 0xff
    if (offset < out.length) out[offset++] = (triple >> 8) & 0xff
    if (offset < out.length) out[offset++] = triple & 0xff
  }
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1] : 0
    const b2 = has2 ? bytes[i + 2] : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    parts.push(
      base64Alphabet[(triple >> 18) & 63],
      base64Alphabet[(triple >> 12) & 63],
      has1 ? base64Alphabet[(triple >> 6) & 63] : '=',
      has2 ? base64Alphabet[triple & 63] : '=',
    )
  }
  return parts.join('')
}

function readU16BE(bytes: Uint8Array, offset: number) {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readU32BE(bytes: Uint8Array, offset: number) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
}

function readU16(bytes: Uint8Array, offset: number, littleEndian: boolean) {
  return littleEndian ? bytes[offset] | (bytes[offset + 1] << 8) : readU16BE(bytes, offset)
}

function readU32(bytes: Uint8Array, offset: number, littleEndian: boolean) {
  if (littleEndian) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
  }
  return readU32BE(bytes, offset)
}

function asciiAt(bytes: Uint8Array, offset: number, length: number) {
  let out = ''
  const end = Math.min(bytes.length, offset + length)
  for (let i = offset; i < end; i += 1) out += String.fromCharCode(bytes[i])
  return out
}

function startsWithAscii(bytes: Uint8Array, offset: number, text: string) {
  if (offset + text.length > bytes.length) return false
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

export function detectImageFormat(bytes: Uint8Array): ImageFormatKind {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'png'
  if (bytes.length >= 12 && asciiAt(bytes, 4, 4) === 'ftyp') return 'heif'
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') return 'webp'
  if (bytes.length >= 6 && asciiAt(bytes, 0, 4) === 'GIF8') return 'gif'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp'
  return 'unknown'
}

/** Reads TIFF IFD0 orientation tag (0x0112) starting directly at a TIFF header ("II" or "MM"). */
function parseTiffOrientation(bytes: Uint8Array, tiff: number, end: number): number | null {
  if (tiff + 8 > end) return null
  const endian = asciiAt(bytes, tiff, 2)
  const littleEndian = endian === 'II' ? true : endian === 'MM' ? false : null
  if (littleEndian === null || readU16(bytes, tiff + 2, littleEndian) !== 42) return null
  const ifdOffset = readU32(bytes, tiff + 4, littleEndian)
  const ifd = tiff + ifdOffset
  if (ifd + 2 > end) return null
  const entries = readU16(bytes, ifd, littleEndian)
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end) break
    if (readU16(bytes, entry, littleEndian) === 0x0112) {
      const value = readU16(bytes, entry + 8, littleEndian)
      return value >= 1 && value <= 8 ? value : null
    }
  }
  return null
}

/** Reads TIFF IFD0 orientation tag (0x0112) from a JPEG APP1 Exif payload. */
function parseExifOrientation(bytes: Uint8Array, payloadStart: number, payloadEnd: number): number | null {
  if (payloadStart + 14 > payloadEnd || !startsWithAscii(bytes, payloadStart, 'Exif\0\0')) return null
  return parseTiffOrientation(bytes, payloadStart + 6, payloadEnd)
}

function isMinimalJfifApp0(bytes: Uint8Array, payloadStart: number, segmentLength: number) {
  // Standard JFIF APP0 without embedded thumbnail: 2-byte length + 14-byte payload = 16 bytes, Xthumb=0, Ythumb=0.
  return segmentLength === 16
    && payloadStart + 14 <= bytes.length
    && startsWithAscii(bytes, payloadStart, 'JFIF\0')
    && bytes[payloadStart + 12] === 0
    && bytes[payloadStart + 13] === 0
}

/** Scans entropy-coded JPEG data after SOS header to find the exact offset of EOI (0xFF 0xD9). */
function findJpegEoi(bytes: Uint8Array, scanStart: number): { eoiOffset: number; interScanMetadata: boolean } {
  let i = scanStart
  let interScanMetadata = false
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1
      continue
    }
    let next = i + 1
    while (next < bytes.length && bytes[next] === 0xff) next += 1
    if (next >= bytes.length) return { eoiOffset: -1, interScanMetadata }
    const marker = bytes[next]
    // 0x00 is a byte-stuffed 0xFF inside entropy data; 0xD0..0xD7 are restart markers; 0x01 is TEM.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i = next + 1
      continue
    }
    if (marker === 0xd9) return { eoiOffset: next - 1, interScanMetadata }
    // Progressive JPEGs can have additional DHT/DQT/DRI/SOS segments before EOI.
    if (next + 3 > bytes.length) return { eoiOffset: -1, interScanMetadata }
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) interScanMetadata = true
    const size = readU16BE(bytes, next + 1)
    if (size < 2 || next + 1 + size > bytes.length) return { eoiOffset: -1, interScanMetadata }
    i = next + 1 + size
  }
  return { eoiOffset: -1, interScanMetadata }
}

type JpegSegment = { marker: number; start: number; end: number; keep: boolean; finding?: string; orientation?: number | null }

function parseJpegSegments(bytes: Uint8Array): {
  complete: boolean
  segments: JpegSegment[]
  scanStart: number
  eoiOffset: number
  trailingBytes: number
  interScanMetadata: boolean
  hasCmykOrAdobeTransform: boolean
} {
  const segments: JpegSegment[] = []
  let hasCmykOrAdobeTransform = false
  let i = 2
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xff) return { complete: false, segments, scanStart: -1, eoiOffset: -1, trailingBytes: 0, interScanMetadata: false, hasCmykOrAdobeTransform }
    const start = i
    let markerIndex = i + 1
    while (markerIndex < bytes.length && bytes[markerIndex] === 0xff) markerIndex += 1
    if (markerIndex >= bytes.length) return { complete: false, segments, scanStart: -1, eoiOffset: -1, trailingBytes: 0, interScanMetadata: false, hasCmykOrAdobeTransform }
    const marker = bytes[markerIndex]
    if (marker === 0xd9) {
      return { complete: false, segments, scanStart: -1, eoiOffset: markerIndex - 1, trailingBytes: bytes.length - (markerIndex + 1), interScanMetadata: false, hasCmykOrAdobeTransform }
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push({ marker, start, end: markerIndex + 1, keep: true })
      i = markerIndex + 1
      continue
    }
    if (markerIndex + 2 >= bytes.length) return { complete: false, segments, scanStart: -1, eoiOffset: -1, trailingBytes: 0, interScanMetadata: false, hasCmykOrAdobeTransform }
    const length = readU16BE(bytes, markerIndex + 1)
    const end = markerIndex + 1 + length
    if (length < 2 || end > bytes.length) return { complete: false, segments, scanStart: -1, eoiOffset: -1, trailingBytes: 0, interScanMetadata: false, hasCmykOrAdobeTransform }
    if (marker === 0xda) {
      const { eoiOffset, interScanMetadata } = findJpegEoi(bytes, end)
      if (eoiOffset < 0) return { complete: false, segments, scanStart: start, eoiOffset: -1, trailingBytes: 0, interScanMetadata, hasCmykOrAdobeTransform }
      return { complete: true, segments, scanStart: start, eoiOffset, trailingBytes: bytes.length - (eoiOffset + 2), interScanMetadata, hasCmykOrAdobeTransform }
    }
    // SOF0..SOF3: 4 components indicates CMYK/YCCK, which requires color conversion rather than raw APP14 stripping.
    if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) && markerIndex + 8 < end && bytes[markerIndex + 8] === 4) {
      hasCmykOrAdobeTransform = true
    }
    const payloadStart = markerIndex + 3
    if (marker === 0xe0) {
      const minimal = isMinimalJfifApp0(bytes, payloadStart, length)
      segments.push({ marker, start, end, keep: minimal, finding: minimal ? undefined : 'JPEG:APP0' })
    } else if (marker === 0xe1) {
      const orientation = parseExifOrientation(bytes, payloadStart, end)
      const label = startsWithAscii(bytes, payloadStart, 'Exif\0\0') ? 'JPEG:EXIF'
        : startsWithAscii(bytes, payloadStart, 'http://ns.adobe.com/xap/1.0/\0') ? 'JPEG:XMP'
        : 'JPEG:APP1'
      segments.push({ marker, start, end, keep: false, finding: label, orientation })
    } else if (marker >= 0xe2 && marker <= 0xef) {
      if (marker === 0xee) hasCmykOrAdobeTransform = true
      const label = marker === 0xed ? 'JPEG:IPTC' : `JPEG:APP${marker - 0xe0}`
      segments.push({ marker, start, end, keep: false, finding: label })
    } else if (marker === 0xfe) {
      segments.push({ marker, start, end, keep: false, finding: 'JPEG:COM' })
    } else {
      segments.push({ marker, start, end, keep: true })
    }
    i = end
  }
  return { complete: false, segments, scanStart: -1, eoiOffset: -1, trailingBytes: 0, interScanMetadata: false, hasCmykOrAdobeTransform }
}

const allowedPngChunks = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'])

type PngChunk = { type: string; start: number; end: number; keep: boolean; orientation?: number | null }

function parsePngChunks(bytes: Uint8Array): { complete: boolean; chunks: PngChunk[]; trailingBytes: number; hasColorProfile: boolean } {
  const chunks: PngChunk[] = []
  let i = 8
  let sawIhdr = false
  let sawIdat = false
  let hasColorProfile = false
  while (i + 12 <= bytes.length) {
    const length = readU32BE(bytes, i)
    const end = i + 12 + length
    if (end > bytes.length || end < i + 12) return { complete: false, chunks, trailingBytes: 0, hasColorProfile }
    const type = asciiAt(bytes, i + 4, 4)
    if (type === 'IHDR') sawIhdr = true
    if (type === 'IDAT') sawIdat = true
    if (type === 'iCCP') hasColorProfile = true
    const orientation = type === 'eXIf' ? parseTiffOrientation(bytes, i + 8, i + 8 + length) : null
    chunks.push({ type, start: i, end, keep: allowedPngChunks.has(type), orientation })
    i = end
    if (type === 'IEND') {
      return { complete: sawIhdr && sawIdat, chunks, trailingBytes: bytes.length - i, hasColorProfile }
    }
  }
  return { complete: false, chunks, trailingBytes: 0, hasColorProfile }
}

export function inspectImageBytes(bytes: Uint8Array): ImageMetadataReport {
  const format = detectImageFormat(bytes)
  if (format === 'jpeg') {
    const parsed = parseJpegSegments(bytes)
    const findings: string[] = []
    let orientation: number | null = null
    for (const seg of parsed.segments) {
      if (seg.finding) findings.push(seg.finding)
      if (seg.orientation != null && orientation === null) orientation = seg.orientation
    }
    if (parsed.interScanMetadata) findings.push('JPEG:inter-scan-metadata')
    if (parsed.trailingBytes > 0) findings.push('JPEG:trailing-bytes')
    const hasMetadata = findings.length > 0
    return {
      format,
      complete: parsed.complete,
      hasMetadata,
      needsReencode: !parsed.complete || hasMetadata || (orientation !== null && orientation !== 1),
      orientation,
      hasCmykOrAdobeTransform: parsed.hasCmykOrAdobeTransform,
      findings,
    }
  }
  if (format === 'png') {
    const parsed = parsePngChunks(bytes)
    const findings = parsed.chunks.filter((chunk) => !chunk.keep).map((chunk) => `PNG:${chunk.type}`)
    let orientation: number | null = null
    for (const chunk of parsed.chunks) {
      if (chunk.orientation != null && orientation === null) orientation = chunk.orientation
    }
    if (parsed.trailingBytes > 0) findings.push('PNG:trailing-bytes')
    const hasMetadata = findings.length > 0
    return {
      format,
      complete: parsed.complete,
      hasMetadata,
      needsReencode: !parsed.complete || hasMetadata || (orientation !== null && orientation !== 1),
      orientation,
      hasCmykOrAdobeTransform: parsed.hasColorProfile,
      findings,
    }
  }
  const hasMetadata = format === 'heif' || format === 'webp' || format === 'gif'
  return {
    format,
    complete: false,
    hasMetadata,
    needsReencode: true,
    orientation: null,
    hasCmykOrAdobeTransform: false,
    findings: format === 'unknown' ? ['unknown-format'] : [`container:${format}`],
  }
}

/**
 * Whether metadata can be stripped at the byte level without pixel re-encoding:
 * refuses non-1 EXIF orientations (which would display sideways) and CMYK/Adobe APP14 or ICC profiles
 * (which would invert or shift colors if dropped without pixel color conversion).
 */
export function canStripSafelyWithoutReencode(report: ImageMetadataReport) {
  return report.complete
    && (report.format === 'jpeg' || report.format === 'png')
    && (report.orientation === null || report.orientation === 1)
    && !report.hasCmykOrAdobeTransform
}

function concatUint8Arrays(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * Strips all non-pixel segments/chunks from a JPEG or PNG without decoding pixels.
 * Used as defense-in-depth after native pixel re-encoding and as a fallback when no native
 * pixel re-encoder is available (e.g. non-native environments). Returns null for other formats,
 * non-1 EXIF orientations, CMYK/APP14/ICC profiles, or malformed files so photos are never damaged
 * and unstripped metadata is never returned.
 */
export function stripJpegOrPngMetadata(bytes: Uint8Array): { bytes: Uint8Array; extension: 'jpg' | 'png' } | null {
  const report = inspectImageBytes(bytes)
  if (!canStripSafelyWithoutReencode(report)) return null
  if (report.format === 'jpeg') {
    const parsed = parseJpegSegments(bytes)
    if (!parsed.complete || parsed.interScanMetadata || parsed.scanStart < 0 || parsed.eoiOffset < 0) return null
    const parts: Uint8Array[] = [bytes.subarray(0, 2)]
    for (const seg of parsed.segments) {
      if (seg.keep) parts.push(bytes.subarray(seg.start, seg.end))
    }
    // Include SOS through EOI (2 bytes), dropping any trailing bytes after EOI.
    parts.push(bytes.subarray(parsed.scanStart, parsed.eoiOffset + 2))
    const cleaned = concatUint8Arrays(parts)
    const verified = inspectImageBytes(cleaned)
    return verified.complete && !verified.hasMetadata ? { bytes: cleaned, extension: 'jpg' } : null
  }
  if (report.format === 'png') {
    const parsed = parsePngChunks(bytes)
    if (!parsed.complete) return null
    const parts: Uint8Array[] = [bytes.subarray(0, 8)]
    for (const chunk of parsed.chunks) {
      if (chunk.keep) parts.push(bytes.subarray(chunk.start, chunk.end))
    }
    const cleaned = concatUint8Arrays(parts)
    const verified = inspectImageBytes(cleaned)
    return verified.complete && !verified.hasMetadata ? { bytes: cleaned, extension: 'png' } : null
  }
  return null
}

/** Whether a buffer is a complete JPEG or PNG carrying zero metadata. */
export function isCleanPhotoBytes(bytes: Uint8Array) {
  const report = inspectImageBytes(bytes)
  return (report.format === 'jpeg' || report.format === 'png') && report.complete && !report.hasMetadata && !report.needsReencode
}
