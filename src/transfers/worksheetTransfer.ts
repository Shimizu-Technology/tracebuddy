import { buildWorksheetHtml, buildWorksheetSvg, worksheetFileName } from '../drawings'
import type { Drawing, WorksheetOptions } from '../drawings'
import { transferItem } from '../../shared/transferApproval'
import type { TransferRequest } from '../../shared/transferApproval'

export function worksheetTransfer(action: 'print' | 'download', drawing: Drawing, options: WorksheetOptions = {}): TransferRequest {
  const title = options.title ?? drawing.name
  const content = action === 'print' ? buildWorksheetHtml(drawing, options) : buildWorksheetSvg(drawing, options)
  return {
    action,
    prepare: () => ({
      item: transferItem(drawing.id, content),
      title: action === 'print' ? 'Print this worksheet?' : 'Download this worksheet?',
      detail: action === 'print'
        ? `${title}. The printable page can go to a printer you choose or be saved as a PDF using your browser.`
        : `${title}. An SVG copy goes to your browser’s download folder. It can leave this device if the folder syncs or you share the file.`,
      confirmLabel: action === 'print' ? 'Open printable worksheet' : 'Download SVG',
      execute(commit) {
        if (!commit()) return
        if (action === 'download') {
          downloadTransferFile(new Blob([content], { type: 'image/svg+xml' }), worksheetFileName(title))
          return
        }
        const popup = window.open('', '_blank', 'popup,width=900,height=1100')
        if (!popup) {
          return { title: 'The worksheet did not open', detail: 'Allow pop-ups for TraceBuddy and try again.' }
        }
        popup.opener = null
        popup.document.open()
        popup.document.write(content)
        popup.document.close()
      },
    }),
    failure: () => ({ title: 'Could not open the worksheet', detail: 'Close this message and try again.' }),
  }
}

export function downloadTransferFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}
