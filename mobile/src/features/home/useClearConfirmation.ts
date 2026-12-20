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
    let frame: number | undefined
    const onState = (appState: string) => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (appState !== 'active') {
        if (prompt) cancel()
        return
      }
      if (prompt || !returningFocus.current || !opener.current) return
      frame = requestAnimationFrame(() => {
        if (current.current || AppState.currentState !== 'active') return
        const tag = findNodeHandle(opener.current)
        if (tag) {
          returningFocus.current = false
          AccessibilityInfo.setAccessibilityFocus(tag)
        }
      })
    }
    const sub = AppState.addEventListener('change', onState)
    onState(AppState.currentState)
    return () => {
      sub.remove()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [cancel, prompt])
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
