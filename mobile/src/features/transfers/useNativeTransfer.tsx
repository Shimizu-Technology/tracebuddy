import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentRef } from 'react'
import { useFocusEffect } from 'expo-router'
import { AccessibilityInfo, AppState, Platform, findNodeHandle } from 'react-native'
import type { AccessibilityActionEvent, GestureResponderEvent, View } from 'react-native'

import { TransferApproval } from '../../../../shared/transferApproval'
import type { RestoreReceiptStore, TransferRequest, TransferView } from '../../../../shared/transferApproval'
import { traceBuddyPhotoActions } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { localWorkAllowed, onLocalClear } from '../../data/localClearAdmission'
import { clearPendingRestoreReceipt, readPendingRestoreReceipt, revokePendingRestoreReceipt, writePendingRestoreReceipt } from '../../data/nativeStorage'
import { nextSurfaceWatchOrder } from '../photos/photoSession'
import { createSheetDismissal } from '../photos/sheetDismissal'
import { photoSaveHoldMs } from '../photos/usePhotoSave'
import { NativeTransferSheet } from './NativeTransferSheet'

export function transferHold(label: string, start: (tag: number | null) => void, enabled = true) {
  if (!enabled) return {
    accessibilityActions: [], onAccessibilityAction: undefined, onAccessibilityTap: undefined, onLongPress: undefined, onPress: undefined,
  }
  // The event's currentTarget is the host Pressable. RN's findNodeHandle type omits that host-instance type.
  const begin = (event: GestureResponderEvent | AccessibilityActionEvent) =>
    start(findNodeHandle(event.currentTarget as unknown as ComponentRef<typeof View>))

  return {
    delayLongPress: photoSaveHoldMs,
    accessibilityHint: 'Touch and hold, or activate, to ask a grown-up.',
    onPress: (event: GestureResponderEvent) => { if (Platform.OS === 'web') begin(event) },
    onLongPress: (event: GestureResponderEvent) => begin(event),
    accessibilityActions: [{ name: 'activate', label }],
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === 'activate') begin(event)
    },
    // VoiceOver's standard double-tap comes here, not to the rotor action (#248, round 11). It has no event to find the
    // button by, so focus returns by the sheet's own rule.
    onAccessibilityTap: () => start(null),
  }
}

const idle: TransferView = { step: 'idle' }
const isAppActive = () => Platform.OS === 'web' || AppState.currentState === 'active'
const canTransfer = () => isAppActive() && localWorkAllowed()
let receiptToken = 0
const restoreReceiptStore: RestoreReceiptStore = {
  async read() {
    if (!localWorkAllowed()) return null
    const token = receiptToken
    return (await readPendingRestoreReceipt(() => localWorkAllowed() && token === receiptToken)) ?? null
  },
  async write(entry) {
    if (!localWorkAllowed()) throw new Error('Local work is paused')
    const token = ++receiptToken
    if (!await writePendingRestoreReceipt(entry, () => localWorkAllowed() && token === receiptToken)) {
      if (token === receiptToken) throw new Error('Restore receipt was not saved')
    }
  },
  async clear() {
    const token = ++receiptToken
    if (!localWorkAllowed()) throw new Error('Local work is paused')
    // The queued clear can wait behind a stalled write. Revoke now so a kill in between can't bring the result back.
    void revokePendingRestoreReceipt()
    if (!await clearPendingRestoreReceipt(() => localWorkAllowed() && token === receiptToken)) {
      if (token === receiptToken) throw new Error('Restore receipt was not cleared')
    }
  },
}
// Back can unmount Grown-ups while its restore still owns the storage queues.
export const drawingBackupApproval = new TransferApproval(canTransfer, restoreReceiptStore)
onLocalClear(drawingBackupApproval.invalidate, {
  deleting: drawingBackupApproval.clear,
  reopened: () => drawingBackupApproval.resume(),
})

export function useNativeTransfer(scope: string | null, sharedApproval?: TransferApproval) {
  const focused = useRef(false)
  const [routeFocused, setRouteFocused] = useState(false)
  const [appActive, setAppActive] = useState(isAppActive)
  const opener = useRef<{ id: number; tag: number } | null>(null)
  const [approval] = useState(() => sharedApproval ?? new TransferApproval(canTransfer))
  const focusedScope = routeFocused ? scope : null
  const state = useSyncExternalStore(approval.subscribe, () => approval.snapshotForScope(focusedScope))
  const restoring = useSyncExternalStore(approval.subscribe, approval.isRestoring)
  const [dismissal] = useState(createSheetDismissal)
  const sheet = useRef<ComponentRef<typeof View>>(null)
  const watched = useRef<{ flowId: string; id: number } | null>(null)
  const [watchedId, setWatchedId] = useState<number | null>(null)
  const watch = traceBuddyPhotoActions?.watch

  const invalidate = useCallback(() => {
    opener.current = null
    approval.invalidate()
  }, [approval])
  useLayoutEffect(() => onLocalClear(() => {
    opener.current = null
    if (!sharedApproval) approval.clear()
  }), [approval, sharedApproval])

  useFocusEffect(useCallback(() => {
    focused.current = true
    setRouteFocused(true)
    return () => {
      focused.current = false
      setRouteFocused(false)
      invalidate()
      approval.setScope(null)
    }
  }, [approval, invalidate]))

  useLayoutEffect(() => {
    approval.setScope(focusedScope)
    return () => {
      opener.current = null
      approval.setScope(null)
    }
  }, [approval, focusedScope])

  useLayoutEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') invalidate()
      else approval.resume()
      setAppActive(Platform.OS === 'web' || next === 'active')
    })
    return () => sub.remove()
  }, [approval, invalidate])

  useLayoutEffect(() => traceBuddyPhotoActions?.onInterrupted?.((flowId) => {
    const current = approval.snapshot()
    if (watched.current?.flowId === flowId && current.step !== 'idle' && current.id === watched.current.id) invalidate()
  }), [approval, invalidate])

  const presented = routeFocused && appActive ? state : idle
  const presentation = presented.step === 'idle' ? null : presented.id
  const committed = state.step === 'working' && state.committed === true
  const finishing = committed && !state.exit
  const decisionId = presented.step !== 'notice' && !committed ? presentation : null

  useLayoutEffect(() => {
    if (!watch || decisionId === null) return
    const order = nextSurfaceWatchOrder()
    const flowId = `transfer:${order}`
    const id = decisionId
    const token = { flowId, id }
    watched.current = token
    let frame: number
    let tries = 0
    const attempt = async () => {
      if (watched.current !== token) return
      try {
        const tag = sheet.current && findNodeHandle(sheet.current)
        const ready = await watch(flowId, tag, order)
        if (watched.current !== token) return
        if (ready) setWatchedId(id)
        else if (++tries < 600) frame = requestAnimationFrame(attempt)
        else invalidate()
      } catch {
        if (watched.current === token) invalidate()
      }
    }
    frame = requestAnimationFrame(attempt)
    return () => {
      watched.current = null
      cancelAnimationFrame(frame)
    }
  }, [decisionId, invalidate, watch])

  const dismissed = useCallback((id: number) => {
    const target = opener.current
    if (target?.id !== id) return
    const canRestoreFocus = () => focused.current && isAppActive() && approval.snapshot().step === 'idle'
    const finish = (ready: boolean) => {
      if (opener.current !== target) return
      opener.current = null
      if (ready && canRestoreFocus()) AccessibilityInfo.setAccessibilityFocus(target.tag)
    }
    const whenFocused = traceBuddyPhotoActions?.whenFocused
    if (whenFocused && canRestoreFocus()) void whenFocused(target.tag).then(finish, () => finish(false))
    else finish(!whenFocused)
  }, [approval])

  useLayoutEffect(() => {
    if (!dismissal.committed(presentation !== null, presentation, Platform.OS === 'ios', dismissed)) return
    const frame = requestAnimationFrame(() => dismissal.frame(dismissed))
    return () => cancelAnimationFrame(frame)
  }, [presentation, dismissal, dismissed])

  function start(tag: number | null, request: TransferRequest) {
    if (!focused.current || !canTransfer() || !approval.start(request, scope)) return false
    const opened = approval.snapshot()
    opener.current = opened.step !== 'idle' && tag !== null ? { id: opened.id, tag } : null
    return true
  }

  return {
    start,
    finishing,
    restoring,
    sheet: <NativeTransferSheet state={presented} approval={approval} surfaceRef={sheet}
      ready={!watch || watchedId === presentation} onDismiss={() => dismissal.nativeDismissed(dismissed)} />,
  }
}
