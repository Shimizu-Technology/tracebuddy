import * as FileSystem from 'expo-file-system/legacy'
import * as Print from 'expo-print'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'

import { transferItem } from '../../../../shared/transferApproval'
import type { TransferRequest } from '../../../../shared/transferApproval'
import { isDismissedPrintSheet } from '../../../printUtils'

export function nativeWorksheetTransfer(action: 'print' | 'share', id: string, name: string, html: string, marker = false): TransferRequest {
  return {
    action,
    prepare: () => ({
      item: transferItem(id, html),
      title: action === 'print' ? 'Print this page?' : 'Share this worksheet?',
      detail: action === 'print'
        ? `${name}. The page goes to the printer you choose. Your device may also offer Save as PDF.`
        : `${name}. A worksheet PDF can leave this device through the app or person you choose in the share sheet.`,
      confirmLabel: action === 'print' ? 'Open print options' : 'Open share sheet',
      async execute(commit) {
        if (action === 'share' && !await Sharing.isAvailableAsync()) {
          return { title: 'Sharing is unavailable', detail: 'Try again later or use Print for this worksheet.' }
        }
        const file = await Print.printToFileAsync({ html })
        let sharedOnAndroid = false
        try {
          if (action === 'print') {
            // Android's HTML print path presents the OS sheet after an async render. Finish rendering first.
            // Its URI print path resolves before the print adapter reads the bytes, so pass those bytes directly.
            const uri = Platform.OS === 'android'
              ? `data:application/pdf;base64,${await FileSystem.readAsStringAsync(file.uri, { encoding: FileSystem.EncodingType.Base64 })}`
              : file.uri
            if (!commit()) return
            await Print.printAsync({ uri })
          } else {
            if (!commit()) return
            await Sharing.shareAsync(file.uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: `Share ${name}` })
            sharedOnAndroid = Platform.OS === 'android'
          }
        } catch (error) {
          if (action !== 'print' || !isDismissedPrintSheet(error, Platform.OS)) throw error
        } finally {
          // Android can return from the chooser before the selected app reads its PDF, as in the previous flow.
          if (!sharedOnAndroid) await FileSystem.deleteAsync(file.uri, { idempotent: true }).catch(() => undefined)
        }
      },
    }),
    failure: () => action === 'print'
      ? { title: marker ? 'Could not print marker' : 'Could not print worksheet', detail: marker ? 'Try again or use Surface Lock without a marker.' : 'Try again or share the worksheet PDF.' }
      : { title: 'Could not share worksheet', detail: 'Try opening the share sheet again.' },
  }
}
