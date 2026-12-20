package expo.modules.tracebuddyactions

import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import java.io.IOException

/** An already rendered worksheet. The print service gets the same bytes even if TraceBuddy clears its cache. */
internal class WorksheetPrintDocument(private val name: String, private val pdf: ByteArray) : PrintDocumentAdapter() {
  override fun onLayout(old: PrintAttributes?, new: PrintAttributes?, cancel: CancellationSignal, callback: LayoutResultCallback, extras: android.os.Bundle?) {
    if (cancel.isCanceled) {
      callback.onLayoutCancelled()
      return
    }
    val info = PrintDocumentInfo.Builder(name).setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).build()
    callback.onLayoutFinished(info, old != new)
  }

  override fun onWrite(pages: Array<out PageRange>, destination: ParcelFileDescriptor, cancel: CancellationSignal, callback: WriteResultCallback) {
    try {
      ParcelFileDescriptor.AutoCloseOutputStream(destination).use { output ->
        if (!cancel.isCanceled) output.write(pdf)
      }
    } catch (error: IOException) {
      if (cancel.isCanceled) callback.onWriteCancelled() else callback.onWriteFailed(error.message)
      return
    }
    if (cancel.isCanceled) callback.onWriteCancelled() else callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
  }
}
