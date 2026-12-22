package expo.modules.tracebuddyactions

import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.util.UUID
import kotlin.math.max
import kotlin.math.roundToInt

internal class SanitizedPhoto(val bytes: ByteArray, val width: Int, val height: Int, val ext: String)

// Re-encodes picked or saved photos into clean pixel-only JPEG or PNG bytes on Android (#247).
// Bakes EXIF orientation into the pixel grid, caps the longest side without upscaling, and drops
// all EXIF, GPS, TIFF, maker notes, XMP, IPTC, and comments.
internal object PhotoSanitizer {
  private const val MAX_INPUT_BYTES = 48L * 1024 * 1024

  fun sanitize(bytes: ByteArray, maxSide: Int = PhotoSanitizerMath.DEFAULT_MAX_SIDE, quality: Double = PhotoSanitizerMath.DEFAULT_QUALITY): SanitizedPhoto? {
    if (bytes.isEmpty() || bytes.size.toLong() > MAX_INPUT_BYTES || maxSide <= 0) return null
    if (!PhotoSanitizerMath.isStructurallyComplete(bytes)) return null
    val isPng = PhotoSanitizerMath.isPngSignature(bytes)
    val decoded = decodeUpright(bytes, maxSide) ?: return null
    try {
      val width = decoded.width
      val height = decoded.height
      if (width <= 0 || height <= 0) return null
      val hasTransparency = hasTransparentPixel(decoded)
      val keepPng = isPng || hasTransparency
      val out = ByteArrayOutputStream()
      // Always render into a fresh 8-bit sRGB bitmap before encoding so wide-gamut inputs (such as
      // Display P3 PNGs) are converted to sRGB before iCCP/color chunks are stripped.
      val surface = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888, hasTransparency, ColorSpace.get(ColorSpace.Named.SRGB))
      } else {
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      }
      try {
        val canvas = Canvas(surface)
        if (!hasTransparency) canvas.drawColor(Color.WHITE)
        canvas.drawBitmap(decoded, 0f, 0f, null)
        if (keepPng) {
          if (!surface.compress(Bitmap.CompressFormat.PNG, 100, out)) return null
        } else {
          val jpegQuality = (quality.coerceIn(0.1, 1.0) * 100.0).roundToInt().coerceIn(10, 100)
          if (!surface.compress(Bitmap.CompressFormat.JPEG, jpegQuality, out)) return null
        }
      } finally {
        surface.recycle()
      }
      if (keepPng) {
        val cleaned = PhotoSanitizerMath.stripPngChunks(out.toByteArray()) ?: return null
        if (!PhotoSanitizerMath.isCleanJpegOrPng(cleaned)) return null
        return SanitizedPhoto(cleaned, width, height, "png")
      }
      val cleaned = PhotoSanitizerMath.stripJpegMetadata(out.toByteArray()) ?: return null
      if (!PhotoSanitizerMath.isCleanJpegOrPng(cleaned)) return null
      return SanitizedPhoto(cleaned, width, height, "jpg")
    } finally {
      decoded.recycle()
    }
  }

  fun sanitizeFile(
    context: Context,
    sourceUri: String,
    destinationUri: String,
    maxSide: Int = PhotoSanitizerMath.DEFAULT_MAX_SIDE,
    quality: Double = PhotoSanitizerMath.DEFAULT_QUALITY,
  ): SanitizedPhoto? {
    val raw = readLocalUriBytes(context, sourceUri) ?: return null
    val clean = sanitize(raw, maxSide, quality) ?: return null
    return if (writeVerified(context, clean, destinationUri)) clean else null
  }

  fun writeVerified(context: Context, clean: SanitizedPhoto, destinationUri: String): Boolean {
    val destination = resolveWritableDestination(context, destinationUri) ?: return false
    val parent = destination.parentFile ?: return false
    if (!parent.isDirectory && !parent.mkdirs()) return false
    val temp = File(parent, ".clean-${UUID.randomUUID()}.pending")
    return try {
      temp.writeBytes(clean.bytes)
      val readBack = temp.readBytes()
      if (!readBack.contentEquals(clean.bytes) || !PhotoSanitizerMath.isCleanJpegOrPng(readBack)) {
        temp.delete()
        return false
      }
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(temp.path, bounds)
      if (bounds.outWidth != clean.width || bounds.outHeight != clean.height) {
        temp.delete()
        return false
      }
      if (!replaceAtomically(temp, destination)) {
        temp.delete()
        return false
      }
      true
    } catch (_: Exception) {
      temp.delete()
      false
    }
  }

  fun readLocalUriBytes(context: Context, uriString: String): ByteArray? = runCatching {
    val uri = Uri.parse(uriString)
    when (uri.scheme) {
      ContentResolver.SCHEME_FILE -> {
        val file = File(uri.path ?: return@runCatching null).canonicalFile
        if (!file.isFile || file.length() !in 1L..MAX_INPUT_BYTES) return@runCatching null
        file.readBytes()
      }
      ContentResolver.SCHEME_CONTENT -> {
        context.contentResolver.openInputStream(uri)?.use { stream ->
          val out = ByteArrayOutputStream()
          val buffer = ByteArray(16 * 1024)
          var total = 0L
          while (true) {
            val read = stream.read(buffer)
            if (read <= 0) break
            total += read
            if (total > MAX_INPUT_BYTES) return@runCatching null
            out.write(buffer, 0, read)
          }
          if (total <= 0L) null else out.toByteArray()
        }
      }
      else -> null
    }
  }.getOrNull()

  private fun resolveWritableDestination(context: Context, destinationUri: String): File? {
    val uri = Uri.parse(destinationUri)
    if (uri.scheme != ContentResolver.SCHEME_FILE) return null
    val file = File(uri.path ?: return null).canonicalFile
    val roots = listOfNotNull(context.filesDir, context.cacheDir).map { it.canonicalFile }
    return if (roots.any { root -> file.path.startsWith(root.path + File.separator) }) file else null
  }

  fun replaceVerifiedFile(context: Context, tempUri: String, destinationUri: String): Boolean {
    val temp = resolveWritableDestination(context, tempUri) ?: return false
    val destination = resolveWritableDestination(context, destinationUri) ?: return false
    if (!temp.isFile) return false
    return try {
      val bytes = temp.readBytes()
      if (!PhotoSanitizerMath.isCleanJpegOrPng(bytes)) {
        temp.delete()
        return false
      }
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(temp.path, bounds)
      if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
        temp.delete()
        return false
      }
      val parent = destination.parentFile ?: return false
      if (!parent.isDirectory && !parent.mkdirs()) return false
      if (!replaceAtomically(temp, destination)) {
        temp.delete()
        return false
      }
      true
    } catch (_: Exception) {
      temp.delete()
      false
    }
  }

  private fun replaceAtomically(temp: File, destination: File): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      runCatching {
        java.nio.file.Files.move(
          temp.toPath(),
          destination.toPath(),
          java.nio.file.StandardCopyOption.REPLACE_EXISTING,
          java.nio.file.StandardCopyOption.ATOMIC_MOVE,
        )
        return true
      }
    }
    if (temp.renameTo(destination)) return true
    if (!destination.exists()) return false
    val backup = File(destination.parentFile, ".orig-${destination.name}.pending")
    if (!destination.renameTo(backup)) return false
    if (temp.renameTo(destination)) {
      backup.delete()
      return true
    }
    backup.renameTo(destination)
    return false
  }

  private fun decodeUpright(bytes: ByteArray, maxSide: Int): Bitmap? {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val decoded = runCatching {
        val source = ImageDecoder.createSource(ByteBuffer.wrap(bytes))
        ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
          decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
          decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
          val size = info.size
          val target = PhotoSanitizerMath.targetDimensions(size.width, size.height, 1, maxSide)
          if (target != null && (target.first != size.width || target.second != size.height)) {
            decoder.setTargetSize(target.first, target.second)
          }
        }
      }.getOrNull()
      if (decoded != null) return decoded
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val orientation = runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
      } else {
        ExifInterface.ORIENTATION_NORMAL
      }
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
    val target = PhotoSanitizerMath.targetDimensions(bounds.outWidth, bounds.outHeight, orientation, maxSide) ?: return null
    var sample = 1
    val longest = max(bounds.outWidth, bounds.outHeight)
    while (longest / (sample * 2) >= maxSide) sample *= 2
    val options = BitmapFactory.Options().apply {
      inSampleSize = sample
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        inPreferredColorSpace = ColorSpace.get(ColorSpace.Named.SRGB)
      }
    }
    val raw = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null
    val matrix = orientationMatrix(orientation)
    val upright = if (matrix.isIdentity) raw else {
      val rotated = Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, matrix, true)
      if (rotated !== raw) raw.recycle()
      rotated
    }
    if (upright.width == target.first && upright.height == target.second) return upright
    val scaled = Bitmap.createScaledBitmap(upright, target.first, target.second, true)
    if (scaled !== upright) upright.recycle()
    return scaled
  }

  private fun orientationMatrix(orientation: Int): Matrix = Matrix().apply {
    when (orientation) {
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
      ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
        setRotate(180f)
        postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_TRANSPOSE -> {
        setRotate(90f)
        postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
      ExifInterface.ORIENTATION_TRANSVERSE -> {
        setRotate(-90f)
        postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(-90f)
    }
  }

  private fun hasTransparentPixel(bitmap: Bitmap): Boolean {
    if (!bitmap.hasAlpha()) return false
    val width = bitmap.width
    val height = bitmap.height
    val row = IntArray(width)
    for (y in 0 until height) {
      bitmap.getPixels(row, 0, width, 0, y, width, 1)
      for (x in 0 until width) {
        if ((row[x] ushr 24) < 0xff) return true
      }
    }
    return false
  }
}
