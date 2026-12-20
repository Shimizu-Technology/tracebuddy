import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { router } from 'expo-router'
import { AccessibilityInfo, findNodeHandle } from 'react-native'
import type { View } from 'react-native'

import type { PictureParams } from '../../data/catalog'
import { prepareSavedPaperCopy } from '../../data/paperCopy'
import { PaperCopyModal } from './PaperCopyModal'
import { createPaperCopyFlow } from './paperCopyFlow'
import type { PaperCopyFlowState } from './paperCopyFlow'

type Options = {
  /** `push` keeps the keepsake viewer on the back stack; `replace` replaces DrawingMenu so Back returns to My drawings. */
  navigation: 'push' | 'replace'
  enabled?: boolean
  onMissingBack?: () => void
}

/**
 * Grown-up-friendly "Decorate a copy" hook for saved paper photos.
 * Canceling at any point or leaving the screen drops the preparation without opening Draw or writing anything.
 */
export function usePaperCopy(keepsakeId: string | undefined, { navigation, enabled = true, onMissingBack }: Options) {
  const [state, setState] = useState<PaperCopyFlowState>({ step: 'idle' })
  const returnFocus = useRef<View>(null)
  const shouldRestoreFocus = useRef(false)

  const [flow] = useState(() => createPaperCopyFlow({
    prepare: () => Promise.resolve({ kind: 'missing' as const }),
    onReady: () => undefined,
    onChange: setState,
  }))

  useLayoutEffect(() => {
    flow.attach({
      prepare: (isCurrent) => keepsakeId ? prepareSavedPaperCopy(keepsakeId, isCurrent) : Promise.resolve({ kind: 'missing' as const }),
      onReady: (params: PictureParams) => {
        shouldRestoreFocus.current = false
        const target = { pathname: '/draw/[id]' as const, params }
        if (navigation === 'replace') router.replace(target)
        else router.push(target)
      },
    })
  }, [flow, keepsakeId, navigation])

  useEffect(() => {
    flow.cancel()
  }, [flow, keepsakeId])

  useEffect(() => () => { flow.cancel() }, [flow])

  const open = useCallback(() => {
    if (!enabled || !keepsakeId) return
    shouldRestoreFocus.current = true
    flow.open()
  }, [enabled, flow, keepsakeId])

  const cancel = useCallback(() => {
    flow.cancel()
  }, [flow])

  const onDismissed = useCallback(() => {
    if (!shouldRestoreFocus.current) return
    shouldRestoreFocus.current = false
    const node = findNodeHandle(returnFocus.current)
    if (node) AccessibilityInfo.setAccessibilityFocus(node)
  }, [])

  const modal = (
    <PaperCopyModal
      state={state}
      onConfirm={() => { void flow.confirm() }}
      onRetry={() => { void flow.retry() }}
      onCancel={cancel}
      onMissingBack={onMissingBack ? () => { shouldRestoreFocus.current = false; flow.cancel(); onMissingBack() } : undefined}
      onDismissed={onDismissed}
    />
  )

  return {
    open,
    cancel,
    busy: state.step !== 'idle',
    preparing: state.step === 'preparing',
    returnFocus,
    modal,
  }
}
