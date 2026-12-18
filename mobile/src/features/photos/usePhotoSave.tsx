import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useFocusEffect } from 'expo-router'
import { AccessibilityInfo, AppState, Platform, findNodeHandle } from 'react-native'
import type { AccessibilityActionEvent, View } from 'react-native'

import { traceBuddyPhotoActions } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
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
}

// One flow per mounted surface. An in-flight decision only sees inputs from committed renders.
function createPhotoSession(initial: PhotoSaveInputs, onChange: (state: PhotoSaveState) => void) {
  let live = initial
  const flow = new PhotoSaveFlow({
    native: traceBuddyPhotoActions,
    currentItem: () => live.item,
    stage: (context) => live.stage(context),
    beforeStart: (isCurrent) => live.beforeStart?.(isCurrent) ?? Promise.resolve(true),
    onChange,
    accessPromptBackgrounds: Platform.OS === 'android',
  })

  function updateInputs(next: PhotoSaveInputs) {
    const previous = live.item
    live = next
    if (previous && !samePhotoItem(previous, next.item)) flow.itemChanged(next.item)
  }
  return { flow, updateInputs }
}

/**
 * The shared grown-up decision before a picture goes to Photos. `item` names the exact picture on screen and the
 * snapshot the approval covers; a different item or revision ends any open flow. `stage` makes the file only after
 * the decision, from the approved snapshot. `renderPreview` must call onReady once the picture has fully loaded (or
 * onError): the final Save stays disabled until then.
 */
export function usePhotoSave({ item, stage, title, renderPreview, beforeStart }: PhotoSaveInputs & {
  title: string
  renderPreview: (side: number, events: PhotoPreviewEvents) => ReactNode
}) {
  const [state, setState] = useState<PhotoSaveState>({ step: 'idle' })
  const [{ flow, updateInputs }] = useState(() => createPhotoSession({ item, stage, beforeStart }, setState))
  useLayoutEffect(() => {
    updateInputs({ item, stage, beforeStart })
  }, [beforeStart, item, stage, updateInputs])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') flow.end('background')
      else if (next === 'inactive') flow.end('inactive')
    })
    return () => {
      subscription.remove()
      flow.end('left')
    }
  }, [flow])

  // Another route covering this screen (it stays mounted underneath) ends the flow, not just unmounting.
  const focused = useRef(true)
  useFocusEffect(useCallback(() => {
    focused.current = true
    return () => {
      focused.current = false
      flow.end('left')
    }
  }, [flow]))

  // When the sheet closes on this screen, focus returns to the Save button that started it, if it's still there.
  const returnFocus = useRef<View>(null)
  const open = state.step !== 'idle'
  const wasOpen = useRef(open)
  useEffect(() => {
    const closed = wasOpen.current && !open
    wasOpen.current = open
    if (!closed || !focused.current || AppState.currentState !== 'active') return
    const frame = requestAnimationFrame(() => {
      const node = returnFocus.current ? findNodeHandle(returnFocus.current) : null
      if (node) AccessibilityInfo.setAccessibilityFocus(node)
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  const start = useCallback(() => flow.start(), [flow])
  const holdProps = useMemo(() => photoSaveHoldProps(start), [start])
  const end = useCallback(() => flow.end('left'), [flow])

  return {
    start,
    holdProps,
    /** Ends any open flow. Call it before leaving the screen or closing the surface that shows the button. */
    end,
    busy: isPhotoSaveBusy(state),
    /** The sheet is showing (a step or a result). Outer Escape and Back handlers stand down while it is. */
    sheetOpen: open,
    /** Attach to the Save button so focus can return to it. */
    returnFocus,
    sheet: <PhotoSaveSheet state={state} flow={flow} title={title} revision={item?.revision ?? null} renderPreview={renderPreview} />,
  }
}
