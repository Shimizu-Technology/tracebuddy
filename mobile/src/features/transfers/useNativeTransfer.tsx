import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentRef } from 'react'
import { useFocusEffect } from 'expo-router'
import { AccessibilityInfo, AppState, Platform, findNodeHandle } from 'react-native'
import type { AccessibilityActionEvent, GestureResponderEvent, View } from 'react-native'

import { TransferApproval } from '../../../../shared/transferApproval'
import type { TransferRequest } from '../../../../shared/transferApproval'
import { createSheetDismissal } from '../photos/sheetDismissal'
import { photoSaveHoldMs } from '../photos/usePhotoSave'
import { NativeTransferSheet } from './NativeTransferSheet'

export function transferHold(label: string, start: (tag: number | null) => void) {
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
  }
}

export function useNativeTransfer(scope: string | null) {
  const focused = useRef(false)
  const opener = useRef<{ id: number; tag: number } | null>(null)
  const [approval] = useState(() => new TransferApproval(() => Platform.OS === 'web' || AppState.currentState === 'active'))
  const state = useSyncExternalStore(approval.subscribe, approval.snapshot)
  const [dismissal] = useState(createSheetDismissal)

  const invalidate = useCallback(() => {
    opener.current = null
    approval.invalidate()
  }, [approval])

  useFocusEffect(useCallback(() => {
    focused.current = true
    return () => {
      focused.current = false
      invalidate()
    }
  }, [invalidate]))

  useLayoutEffect(() => {
    approval.setScope(scope)
    return () => {
      opener.current = null
      approval.setScope(null)
    }
  }, [approval, scope])

  useLayoutEffect(() => {
    const sub = AppState.addEventListener('change', (next) => { if (next !== 'active') invalidate() })
    return () => sub.remove()
  }, [invalidate])

  const dismissed = useCallback((id: number) => {
    const target = opener.current
    if (target?.id !== id) return
    opener.current = null
    if (focused.current && (Platform.OS === 'web' || AppState.currentState === 'active') && approval.snapshot().step === 'idle') {
      AccessibilityInfo.setAccessibilityFocus(target.tag)
    }
  }, [approval])

  const presentation = state.step === 'idle' ? null : state.id
  useLayoutEffect(() => {
    if (!dismissal.committed(presentation !== null, presentation, Platform.OS === 'ios', dismissed)) return
    const frame = requestAnimationFrame(() => dismissal.frame(dismissed))
    return () => cancelAnimationFrame(frame)
  }, [presentation, dismissal, dismissed])

  function start(tag: number | null, request: TransferRequest) {
    if (!focused.current || !approval.start(request, scope)) return false
    const opened = approval.snapshot()
    if (opened.step !== 'idle' && tag !== null) opener.current = { id: opened.id, tag }
    return true
  }

  return {
    start,
    sheet: <NativeTransferSheet state={state} approval={approval} onDismiss={() => dismissal.nativeDismissed(dismissed)} />,
  }
}
