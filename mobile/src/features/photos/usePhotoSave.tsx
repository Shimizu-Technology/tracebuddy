import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useFocusEffect } from 'expo-router'
import { AccessibilityInfo, AppState, Platform, findNodeHandle } from 'react-native'
import type { AccessibilityActionEvent, View } from 'react-native'

import { traceBuddyPhotoActions } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { createFocusReturn } from './focusReturn'
import { PhotoSaveFlow, isPhotoSaveBusy, samePhotoItem } from './photoSaveFlow'
import type { PhotoItem, PhotoSaveState, PhotoStage } from './photoSaveFlow'
import { PhotoSaveSheet } from './PhotoSaveSheet'
import type { PhotoPreviewEvents } from './PhotoSaveSheet'

export const photoSaveHoldMs = 1500

/**
 * Every Save to Photos button uses these press props: a deliberate touch hold, or the accessible activate action
 * (VoiceOver, TalkBack, Switch Control, Switch Access, Full Keyboard Access). A native tap alone does nothing.
 * Either way it only opens the grown-up question.
 */
export function photoSaveHoldProps(start: () => void) {
  return {
    delayLongPress: photoSaveHoldMs,
    // Web has no native Photos gate, so a click there only explains that saving isn't available.
    onPress: () => { if (Platform.OS === 'web') start() },
    onLongPress: start as (() => void) | undefined,
    accessibilityHint: Platform.OS === 'web'
      ? 'Explains that saving to Photos isn’t available in the browser.'
      : 'Touch and hold, or activate, to start. A grown-up answers a question before anything is saved.',
    accessibilityActions: [{ name: 'activate' as const, label: 'Save to Photos' }] as { name: 'activate'; label: string }[],
    onAccessibilityAction: ({ nativeEvent }: AccessibilityActionEvent) => {
      if (nativeEvent.actionName === 'activate') start()
    },
  }
}

/**
 * The same hold props, or none at all while the button is disabled or busy: no press, no hold and no accessible
 * activate action, so VoiceOver, TalkBack, Switch Control and keyboards can't start what touch can't.
 */
export function photoSaveHoldWhen(hold: ReturnType<typeof photoSaveHoldProps>, enabled: boolean): ReturnType<typeof photoSaveHoldProps> {
  if (enabled) return hold
  return {
    delayLongPress: hold.delayLongPress,
    onPress: () => undefined,
    onLongPress: undefined,
    accessibilityHint: 'Not available right now.',
    accessibilityActions: [],
    onAccessibilityAction: () => undefined,
  }
}

type PhotoSaveInputs = {
  item: PhotoItem | null
  stage: PhotoStage
  /** Runs inside a reserved flow before the question, for example to settle and save a drawing. */
  beforeStart?: (isCurrent: () => boolean) => Promise<boolean>
  /** Where several buttons share one flow, the surface showing now. Only that surface's button can start. */
  surface?: string
  /** False while the screen's Save button is disabled; a delayed hold or activation then starts nothing. */
  enabled?: boolean
}

// One flow per mounted surface. An in-flight decision only sees inputs from committed renders. The session also holds
// what the gate and focus return read outside render: route focus, the sheet's view and the Save button's view.
function createPhotoSession(initial: PhotoSaveInputs, onChange: (state: PhotoSaveState) => void) {
  let live = initial
  // The route counts as focused only once React Navigation says so, and not after it blurs.
  let focused = false
  let sheet: View | null = null
  let button: View | null = null
  const flow = new PhotoSaveFlow({
    native: traceBuddyPhotoActions,
    currentItem: () => live.item,
    stage: (context) => live.stage(context),
    beforeStart: (isCurrent) => live.beforeStart?.(isCurrent) ?? Promise.resolve(true),
    onChange,
    // At entry: this route is focused, the app active, the button enabled and on the surface showing now.
    admit: (surface) => focused && AppState.currentState === 'active' && live.enabled !== false && !!live.item
      && (live.surface === undefined || surface === live.surface),
    surface: () => (sheet ? findNodeHandle(sheet) : null),
    accessPromptBackgrounds: Platform.OS === 'android',
  })
  // When the sheet closes on this screen, focus returns to the Save button that started it (see focusReturn).
  const focusReturn = createFocusReturn(() => {
    const node = button ? findNodeHandle(button) : null
    if (node) AccessibilityInfo.setAccessibilityFocus(node)
  })

  function updateInputs(next: PhotoSaveInputs) {
    const previous = live.item
    live = next
    if (previous && !samePhotoItem(previous, next.item)) flow.itemChanged(next.item)
  }
  return {
    flow, updateInputs, focusReturn,
    setFocused: (next: boolean) => { focused = next },
    dismissed: () => focusReturn.dismissed({ focused, active: AppState.currentState === 'active' }),
    sheetRef: (node: View | null) => { sheet = node },
    buttonRef: (node: View | null) => { button = node },
  }
}

/**
 * The shared grown-up decision before a picture goes to Photos. `item` names the exact picture on screen and the
 * snapshot the approval covers; a different item or revision ends any open flow. `stage` makes the file only after
 * the decision, from the approved snapshot. `renderPreview` must call onReady once the picture has fully loaded (or
 * onError): the final Save stays disabled until then.
 */
export function usePhotoSave({ item, stage, title, renderPreview, beforeStart, surface, enabled }: PhotoSaveInputs & {
  title: string
  renderPreview: (side: number, events: PhotoPreviewEvents) => ReactNode
}) {
  const [state, setState] = useState<PhotoSaveState>({ step: 'idle' })
  const [session] = useState(() => createPhotoSession({ item, stage, beforeStart, surface, enabled }, setState))
  const { flow, updateInputs, focusReturn, setFocused, sheetRef, buttonRef } = session
  useLayoutEffect(() => {
    updateInputs({ item, stage, beforeStart, surface, enabled })
  }, [beforeStart, enabled, item, stage, surface, updateInputs])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') focusReturn.inactive()
      if (next === 'background') flow.end('background')
      else if (next === 'inactive') flow.end('inactive')
    })
    return () => {
      subscription.remove()
      flow.end('left')
    }
  }, [flow, focusReturn])

  // Another route covering this screen (it stays mounted underneath) ends the flow, not just unmounting.
  useFocusEffect(useCallback(() => {
    setFocused(true)
    return () => {
      setFocused(false)
      focusReturn.blurred()
      flow.end('left')
    }
  }, [flow, focusReturn, setFocused]))

  const open = state.step !== 'idle'
  useLayoutEffect(() => {
    if (open) focusReturn.opened()
    else focusReturn.closed()
  }, [focusReturn, open])
  const onDismissed = session.dismissed
  // iOS reports the Modal's actual dismissal (onDismissed). Elsewhere it is gone in the frame after the close commits.
  useEffect(() => {
    if (open || Platform.OS === 'ios') return
    const frame = requestAnimationFrame(onDismissed)
    return () => cancelAnimationFrame(frame)
  }, [onDismissed, open])

  /** Hold props for the button on `on` (one of the surfaces passed as `surface`), or the only button. */
  const holdFor = useCallback((on?: string) => photoSaveHoldProps(() => flow.start(on)), [flow])
  const holdProps = useMemo(() => holdFor(), [holdFor])
  const start = useCallback(() => flow.start(), [flow])
  const end = useCallback(() => flow.end('left'), [flow])

  return {
    start,
    holdProps,
    holdFor,
    /** Ends any open flow. Call it before leaving the screen or closing the surface that shows the button. */
    end,
    busy: isPhotoSaveBusy(state),
    /** The sheet is showing (a step or a result). Outer Escape and Back handlers stand down while it is. */
    sheetOpen: open,
    /** Attach to the Save button so focus can return to it (a callback ref). */
    returnFocus: buttonRef,
    sheet: <PhotoSaveSheet state={state} flow={flow} title={title} revision={item?.revision ?? null} renderPreview={renderPreview}
      sheetRef={sheetRef} onDismissed={onDismissed} />,
  }
}
