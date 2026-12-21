import * as FileSystem from 'expo-file-system/legacy'
import * as Print from 'expo-print'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'

import { transferItem } from '../../../../shared/transferApproval'
import type { TransferRequest } from '../../../../shared/transferApproval'
import { nativeFileTransfers } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { currentLocalWork } from '../../data/localClearAdmission'
import { previousWorkStorage } from '../../data/nativeStorage'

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
      async execute(commit, isApproved = () => true) {
        const localCurrent = currentLocalWork()
        const isCurrent = () => localCurrent() && isApproved()
        if (!isCurrent()) return
        if (!nativeFileTransfers) throw new Error('File transfers are unavailable')
        if (action === 'share' && !await Sharing.isAvailableAsync()) {
          return { title: 'Sharing is unavailable', detail: 'Try again later or use Print for this worksheet.' }
        }
        if (!isCurrent()) return
        // Clear drains the render before verifying Print/ is gone. Release the queue before presenting any OS sheet.
        const file = await previousWorkStorage.queuePreviousWorkWrite(async () =>
          isCurrent() ? Print.printToFileAsync({ html }) : null)
        if (!file) return
        let sharedOnAndroid = false
        try {
          const epoch = nativeFileTransfers.transferEpoch()
          if (!isCurrent() || !commit()) return
          if (action === 'print') await nativeFileTransfers.printFile(epoch, file.uri)
          else {
            const shared = await nativeFileTransfers.shareFile(epoch, file.uri, 'application/pdf', `Share ${name}`)
            sharedOnAndroid = shared && Platform.OS === 'android'
          }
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
