import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { AccessibilityInfo, AppState, findNodeHandle } from 'react-native'
import type { View } from 'react-native'

export type ClearStep = 'scope' | 'confirm'

export function useClearConfirmation(onClear: () => void) {
  const [prompt, setPrompt] = useState<{ step: ClearStep } | null>(null)
  const current = useRef<typeof prompt>(null)
  const opener = useRef<View>(null)
  const returningFocus = useRef(false)
  const show = useCallback((next: ClearStep | null) => {
    current.current = next ? { step: next } : null
    setPrompt(current.current)
  }, [])
  const cancel = useCallback(() => {
    if (!current.current) return
    returningFocus.current = true
    show(null)
  }, [show])
  useLayoutEffect(() => {
    if (prompt || !returningFocus.current) return
    returningFocus.current = false
    if (!opener.current || AppState.currentState !== 'active') return
    const frame = requestAnimationFrame(() => {
      const tag = findNodeHandle(opener.current)
      if (tag) AccessibilityInfo.setAccessibilityFocus(tag)
    })
    return () => cancelAnimationFrame(frame)
  }, [prompt])
  return {
    cancel,
    opener,
    open: () => { if (!current.current) show('scope') },
    dialog: prompt ? {
      step: prompt.step,
      cancel,
      advance: () => {
        if (current.current === prompt && prompt.step === 'scope') show('confirm')
      },
      clear: () => {
        if (current.current !== prompt || prompt.step !== 'confirm') return
        show(null)
        onClear()
      },
    } : null,
  }
}
