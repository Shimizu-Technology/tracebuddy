package expo.modules.tracebuddyactions

import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

// Pure Kotlin photo metadata allowlist checks and target dimension math (#247).
// Zero Android imports so scripts/android-photo-gate/check.sh can verify it on a plain JVM.
internal object PhotoSanitizerMath {
  const val DEFAULT_MAX_SIDE = 2048
  const val DEFAULT_QUALITY = 0.85

  private val ALLOWED_PNG_CHUNKS = setOf("IHDR", "PLTE", "tRNS", "IDAT", "IEND")

  fun targetDimensions(width: Int, height: Int, orientation: Int, maxSide: Int = DEFAULT_MAX_SIDE): Pair<Int, Int>? {
    if (width <= 0 || height <= 0 || maxSide <= 0) return null
    val turned = orientation in 5..8
    val uprightW = if (turned) height else width
    val uprightH = if (turned) width else height
    val longest = max(uprightW, uprightH)
    if (longest <= maxSide) return uprightW to uprightH
    val scale = maxSide.toDouble() / longest.toDouble()
    return max(1, (uprightW * scale).roundToInt()) to max(1, (uprightH * scale).roundToInt())
  }

  fun isPngSignature(bytes: ByteArray): Boolean =
    bytes.size >= 8 && u8(bytes, 0) == 0x89 && u8(bytes, 1) == 0x50 && u8(bytes, 2) == 0x4e && u8(bytes, 3) == 0x47
      && u8(bytes, 4) == 0x0d && u8(bytes, 5) == 0x0a && u8(bytes, 6) == 0x1a && u8(bytes, 7) == 0x0a

  fun isStructurallyComplete(bytes: ByteArray): Boolean {
    if (bytes.size >= 3 && u8(bytes, 0) == 0xff && u8(bytes, 1) == 0xd8 && u8(bytes, 2) == 0xff) {
      return isCompleteJpeg(bytes)
    }
    if (isPngSignature(bytes)) {
      return isCompletePng(bytes)
    }
    if (bytes.size >= 12 && asciiAt(bytes, 4, 4) == "ftyp") {
      return isCompleteIsoBmff(bytes)
    }
    if (bytes.size >= 12 && asciiAt(bytes, 0, 4) == "RIFF" && asciiAt(bytes, 8, 4) == "WEBP") {
      val riffSize = readUInt32LE(bytes, 4)
      return riffSize >= 4L && 8L + riffSize <= bytes.size.toLong()
    }
    if (bytes.size >= 6 && asciiAt(bytes, 0, 4) == "GIF8") {
      return bytes.size >= 14 && u8(bytes, bytes.size - 1) == 0x3b
    }
    return true
  }

  fun detectedCleanExtension(bytes: ByteArray): String? {
    if (bytes.size >= 3 && u8(bytes, 0) == 0xff && u8(bytes, 1) == 0xd8 && u8(bytes, 2) == 0xff) {
      return if (isCleanJpeg(bytes)) "jpg" else null
    }
    if (isPngSignature(bytes)) {
      return if (isCleanPng(bytes)) "png" else null
    }
    return null
  }

  fun isCleanJpegOrPng(bytes: ByteArray): Boolean = detectedCleanExtension(bytes) != null

  fun stripJpegMetadata(bytes: ByteArray): ByteArray? {
    if (bytes.size < 4 || u8(bytes, 0) != 0xff || u8(bytes, 1) != 0xd8) return null
    val out = ByteArrayOutputStream(bytes.size)
    out.write(0xff)
    out.write(0xd8)
    var i = 2
    while (i + 1 < bytes.size) {
      if (u8(bytes, i) != 0xff) return null
      val start = i
      var markerIdx = i + 1
      while (markerIdx < bytes.size && u8(bytes, markerIdx) == 0xff) markerIdx += 1
      if (markerIdx >= bytes.size) return null
      val marker = u8(bytes, markerIdx)
      if (marker == 0x01 || marker in 0xd0..0xd7) {
        out.write(bytes, start, markerIdx + 1 - start)
        i = markerIdx + 1
        continue
      }
      if (marker == 0xd9 || markerIdx + 2 >= bytes.size) return null
      val length = (u8(bytes, markerIdx + 1) shl 8) or u8(bytes, markerIdx + 2)
      val end = markerIdx + 1 + length
      if (length < 2 || end > bytes.size) return null
      if (marker == 0xda) {
        val (eoi, hasMeta) = findJpegEoi(bytes, end)
        if (eoi < end || hasMeta) return null
        out.write(bytes, start, eoi + 2 - start)
        return out.toByteArray()
      }
      val payloadStart = markerIdx + 3
      val keep = when {
        marker == 0xe0 -> isMinimalJfifApp0(bytes, payloadStart, length)
        marker in 0xe1..0xef || marker == 0xfe -> false
        else -> true
      }
      if (keep) out.write(bytes, start, end - start)
      i = end
    }
    return null
  }

  fun stripPngChunks(bytes: ByteArray): ByteArray? {
    if (bytes.size < 8) return null
    val out = ByteArrayOutputStream(bytes.size)
    out.write(bytes, 0, 8)
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while (i + 12 <= bytes.size) {
      val length = readIntBE(bytes, i)
      if (length < 0 || i + 12L + length > bytes.size) return null
      val type = String(bytes, i + 4, 4, Charsets.US_ASCII)
      val end = i + 12 + length
      if (type == "IHDR") sawIhdr = true
      if (type == "IDAT") sawIdat = true
      if (type in ALLOWED_PNG_CHUNKS) out.write(bytes, i, end - i)
      i = end
      if (type == "IEND") return if (sawIhdr && sawIdat) out.toByteArray() else null
    }
    return null
  }

  private fun isCleanJpeg(bytes: ByteArray): Boolean {
    var i = 2
    while (i + 1 < bytes.size) {
      if (u8(bytes, i) != 0xff) return false
      var markerIdx = i + 1
      while (markerIdx < bytes.size && u8(bytes, markerIdx) == 0xff) markerIdx += 1
      if (markerIdx >= bytes.size) return false
      val marker = u8(bytes, markerIdx)
      if (marker == 0x01 || marker in 0xd0..0xd7) {
        i = markerIdx + 1
        continue
      }
      if (marker == 0xd9 || markerIdx + 2 >= bytes.size) return false
      val length = (u8(bytes, markerIdx + 1) shl 8) or u8(bytes, markerIdx + 2)
      val end = markerIdx + 1 + length
      if (length < 2 || end > bytes.size) return false
      if (marker == 0xda) {
        val (eoi, hasMeta) = findJpegEoi(bytes, end)
        return eoi >= end && !hasMeta && eoi + 2 == bytes.size
      }
      if (marker == 0xe0) {
        if (!isMinimalJfifApp0(bytes, markerIdx + 3, length)) return false
      } else if (marker in 0xe1..0xef || marker == 0xfe) {
        return false
      }
      i = end
    }
    return false
  }

  private fun isCleanPng(bytes: ByteArray): Boolean {
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while (i + 12 <= bytes.size) {
      val length = readIntBE(bytes, i)
      if (length < 0 || i + 12L + length > bytes.size) return false
      val type = String(bytes, i + 4, 4, Charsets.US_ASCII)
      if (type !in ALLOWED_PNG_CHUNKS) return false
      if (type == "IHDR") sawIhdr = true
      if (type == "IDAT") sawIdat = true
      i += 12 + length
      if (type == "IEND") return sawIhdr && sawIdat && i == bytes.size
    }
    return false
  }

  private fun isMinimalJfifApp0(bytes: ByteArray, payloadStart: Int, length: Int): Boolean =
    length == 16 && payloadStart + 14 <= bytes.size
      && u8(bytes, payloadStart) == 0x4a && u8(bytes, payloadStart + 1) == 0x46
      && u8(bytes, payloadStart + 2) == 0x49 && u8(bytes, payloadStart + 3) == 0x46
      && u8(bytes, payloadStart + 4) == 0x00
      && u8(bytes, payloadStart + 12) == 0 && u8(bytes, payloadStart + 13) == 0

  private fun findJpegEoi(bytes: ByteArray, scanStart: Int): Pair<Int, Boolean> {
    var i = scanStart
    var hasMeta = false
    while (i + 1 < bytes.size) {
      if (u8(bytes, i) != 0xff) {
        i += 1
        continue
      }
      var next = i + 1
      while (next < bytes.size && u8(bytes, next) == 0xff) next += 1
      if (next >= bytes.size) return -1 to hasMeta
      val marker = u8(bytes, next)
      if (marker == 0x00 || marker == 0x01 || marker in 0xd0..0xd7) {
        i = next + 1
        continue
      }
      if (marker == 0xd9) return (next - 1) to hasMeta
      if (next + 3 > bytes.size) return -1 to hasMeta
      if (marker in 0xe0..0xef || marker == 0xfe) hasMeta = true
      val size = (u8(bytes, next + 1) shl 8) or u8(bytes, next + 2)
      if (size < 2 || next + 1 + size > bytes.size) return -1 to hasMeta
      i = next + 1 + size
    }
    return -1 to hasMeta
  }

  private fun isCompleteJpeg(bytes: ByteArray): Boolean {
    var i = 2
    while (i + 1 < bytes.size) {
      if (u8(bytes, i) != 0xff) return false
      var markerIdx = i + 1
      while (markerIdx < bytes.size && u8(bytes, markerIdx) == 0xff) markerIdx += 1
      if (markerIdx >= bytes.size) return false
      val marker = u8(bytes, markerIdx)
      if (marker == 0x01 || marker in 0xd0..0xd7) {
        i = markerIdx + 1
        continue
      }
      if (marker == 0xd9 || markerIdx + 2 >= bytes.size) return false
      val length = (u8(bytes, markerIdx + 1) shl 8) or u8(bytes, markerIdx + 2)
      val end = markerIdx + 1 + length
      if (length < 2 || end > bytes.size) return false
      if (marker == 0xda) {
        val (eoi, _) = findJpegEoi(bytes, end)
        return eoi >= end
      }
      i = end
    }
    return false
  }

  private fun isCompletePng(bytes: ByteArray): Boolean {
    var i = 8
    var sawIhdr = false
    var sawIdat = false
    while (i + 12 <= bytes.size) {
      val length = readIntBE(bytes, i)
      if (length < 0 || i + 12L + length > bytes.size) return false
      val type = String(bytes, i + 4, 4, Charsets.US_ASCII)
      if (type == "IHDR") sawIhdr = true
      if (type == "IDAT") sawIdat = true
      i += 12 + length
      if (type == "IEND") return sawIhdr && sawIdat
    }
    return false
  }

  private fun isCompleteIsoBmff(bytes: ByteArray): Boolean {
    var offset = 0L
    val total = bytes.size.toLong()
    var sawMeta = false
    var sawMdat = false
    while (offset + 8L <= total) {
      val size32 = readUInt32BE(bytes, offset.toInt())
      val type = asciiAt(bytes, offset.toInt() + 4, 4)
      val boxSize = when (size32) {
        0L -> total - offset
        1L -> {
          if (offset + 16L > total) return false
          val hi = readUInt32BE(bytes, offset.toInt() + 8)
          val lo = readUInt32BE(bytes, offset.toInt() + 12)
          val size64 = (hi shl 32) or lo
          if (size64 < 16L) return false
          size64
        }
        else -> {
          if (size32 < 8L) return false
          size32
        }
      }
      if (offset + boxSize > total) return false
      if (type == "meta") sawMeta = true
      if (type == "mdat") sawMdat = true
      offset += boxSize
    }
    return offset == total && sawMeta && sawMdat
  }

  private fun asciiAt(bytes: ByteArray, offset: Int, length: Int): String =
    String(bytes, offset, length, Charsets.US_ASCII)

  private fun u8(bytes: ByteArray, index: Int): Int = bytes[index].toInt() and 0xff

  private fun readIntBE(bytes: ByteArray, offset: Int): Int =
    (u8(bytes, offset) shl 24) or (u8(bytes, offset + 1) shl 16) or (u8(bytes, offset + 2) shl 8) or u8(bytes, offset + 3)

  private fun readUInt32BE(bytes: ByteArray, offset: Int): Long =
    (u8(bytes, offset).toLong() shl 24) or (u8(bytes, offset + 1).toLong() shl 16) or
      (u8(bytes, offset + 2).toLong() shl 8) or u8(bytes, offset + 3).toLong()

  private fun readUInt32LE(bytes: ByteArray, offset: Int): Long =
    u8(bytes, offset).toLong() or (u8(bytes, offset + 1).toLong() shl 8) or
      (u8(bytes, offset + 2).toLong() shl 16) or (u8(bytes, offset + 3).toLong() shl 24)
}
