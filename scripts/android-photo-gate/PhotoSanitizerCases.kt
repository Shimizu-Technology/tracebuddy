package expo.modules.tracebuddyactions

import java.io.ByteArrayOutputStream
import java.util.Base64

internal fun photoSanitizerCases() {
  scenario("PhotoSanitizerMath target dimensions swap on EXIF orientations 5-8 and cap without upscaling") {
    same(PhotoSanitizerMath.targetDimensions(400, 300, 6, 2048), 300 to 400, "orientation 6 swaps without upscaling")
    same(PhotoSanitizerMath.targetDimensions(3000, 2250, 1, 2048), 2048 to 1536, "oversized landscape capped to 2048")
    same(PhotoSanitizerMath.targetDimensions(3000, 2250, 6, 2048), 1536 to 2048, "oversized rotated portrait capped to 2048")
    same(PhotoSanitizerMath.targetDimensions(0, 300, 1, 2048), null, "zero width rejected")
  }

  scenario("PhotoSanitizerMath flags GPS/EXIF/XMP/IPTC/COM/trailing JPEG metadata and strips it cleanly") {
    val baseJpeg = Base64.getDecoder().decode(
      "/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/" +
        "wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=="
    )
    check(PhotoSanitizerMath.isCleanJpegOrPng(baseJpeg), "clean minimal JPEG passes allowlist")
    val token = "UNAPPROVED-android-check"
    val dirty = ByteArrayOutputStream().apply {
      write(baseJpeg, 0, 2)
      fun seg(marker: Int, payload: ByteArray) {
        write(0xff)
        write(marker)
        val len = payload.size + 2
        write((len ushr 8) and 0xff)
        write(len and 0xff)
        write(payload)
      }
      seg(0xe1, "Exif\u0000\u0000MM\u0000*TraceCam-$token".toByteArray(Charsets.UTF_8))
      seg(0xe1, "http://ns.adobe.com/xap/1.0/\u0000$token".toByteArray(Charsets.UTF_8))
      seg(0xed, "Photoshop 3.0\u00008BIM$token".toByteArray(Charsets.UTF_8))
      seg(0xfe, "comment:$token".toByteArray(Charsets.UTF_8))
      write(baseJpeg, 2, baseJpeg.size - 2)
      write("TRAILING-$token".toByteArray(Charsets.UTF_8))
    }.toByteArray()

    check(!PhotoSanitizerMath.isCleanJpegOrPng(dirty), "dirty JPEG rejected by allowlist")
    val stripped = PhotoSanitizerMath.stripJpegMetadata(dirty) ?: error("stripJpegMetadata returned null")
    check(PhotoSanitizerMath.isCleanJpegOrPng(stripped), "stripped JPEG passes allowlist")
    val asText = String(stripped, Charsets.ISO_8859_1)
    check(!asText.contains(token), "UNAPPROVED marker removed from JPEG")
    check(!asText.contains("TraceCam"), "camera make removed from JPEG")
    check(!asText.contains("Photoshop"), "IPTC/Photoshop removed from JPEG")
  }

  scenario("PhotoSanitizerMath flags PNG eXIf/tEXt/trailing chunks and strips them cleanly") {
    val cleanPng = Base64.getDecoder().decode(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    check(PhotoSanitizerMath.isCleanJpegOrPng(cleanPng), "clean minimal PNG passes allowlist")
    val token = "UNAPPROVED-png-check"
    val body = "Comment\u0000$token".toByteArray(Charsets.UTF_8)
    val dirtyPng = ByteArrayOutputStream().apply {
      write(cleanPng, 0, cleanPng.size - 12)
      write(byteArrayOf((body.size ushr 24).toByte(), (body.size ushr 16).toByte(), (body.size ushr 8).toByte(), body.size.toByte()))
      write("tEXt".toByteArray(Charsets.US_ASCII))
      write(body)
      write(byteArrayOf(0, 0, 0, 0))
      write(cleanPng, cleanPng.size - 12, 12)
      write("TRAILING-$token".toByteArray(Charsets.UTF_8))
    }.toByteArray()

    check(!PhotoSanitizerMath.isCleanJpegOrPng(dirtyPng), "dirty PNG rejected by allowlist")
    val stripped = PhotoSanitizerMath.stripPngChunks(dirtyPng) ?: error("stripPngChunks returned null")
    check(PhotoSanitizerMath.isCleanJpegOrPng(stripped), "stripped PNG passes allowlist")
    check(!String(stripped, Charsets.ISO_8859_1).contains(token), "UNAPPROVED marker removed from PNG")
  }

  scenario("PhotoSanitizerMath catches isolated COM comment segment and rejects truncated images") {
    val baseJpeg = Base64.getDecoder().decode(
      "/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/" +
        "wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=="
    )
    val token = "UNAPPROVED-com-only"
    val comOnly = ByteArrayOutputStream().apply {
      write(baseJpeg, 0, 2)
      val payload = "comment:$token".toByteArray(Charsets.UTF_8)
      val len = payload.size + 2
      write(0xff)
      write(0xfe)
      write((len ushr 8) and 0xff)
      write(len and 0xff)
      write(payload)
      write(baseJpeg, 2, baseJpeg.size - 2)
    }.toByteArray()
    check(PhotoSanitizerMath.isStructurallyComplete(comOnly), "complete COM-only JPEG is structurally complete")
    check(!PhotoSanitizerMath.isCleanJpegOrPng(comOnly), "isolated COM segment rejected by allowlist")
    val cleaned = PhotoSanitizerMath.stripJpegMetadata(comOnly) ?: error("stripJpegMetadata failed on COM-only JPEG")
    check(PhotoSanitizerMath.isCleanJpegOrPng(cleaned), "cleaned COM-only JPEG passes allowlist")
    check(!String(cleaned, Charsets.ISO_8859_1).contains(token), "COM comment bytes removed")

    val truncatedJpeg = baseJpeg.copyOf(baseJpeg.size - 4)
    check(!PhotoSanitizerMath.isStructurallyComplete(truncatedJpeg), "truncated JPEG without EOI rejected")
    check(!PhotoSanitizerMath.isCleanJpegOrPng(truncatedJpeg), "truncated JPEG not clean")

    val cleanPng = Base64.getDecoder().decode(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    check(PhotoSanitizerMath.isStructurallyComplete(cleanPng), "complete PNG is structurally complete")
    check(!PhotoSanitizerMath.isStructurallyComplete(cleanPng.copyOf(cleanPng.size - 6)), "truncated PNG rejected")
  }
}
