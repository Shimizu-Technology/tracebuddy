import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { useFocusEffect } from 'expo-router'
import { AccessibilityInfo, AppState, Platform, findNodeHandle } from 'react-native'
import type { AccessibilityActionEvent, View } from 'react-native'

import { traceBuddyPhotoActions } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { isPhotoSaveBusy } from './photoSaveFlow'
import type { PhotoSaveState } from './photoSaveFlow'
import { createPhotoSession } from './photoSession'
import type { PhotoSaveInputs, PhotoSessionEnv } from './photoSession'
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
    // VoiceOver's standard double-tap comes here, not to the rotor action (#248, round 11).
    onAccessibilityTap: start as (() => void) | undefined,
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
    onAccessibilityTap: undefined,
  }
}

// The platform side of photoSession (which has no React Native imports, so the scripts drive it in Node).
const photoSessionEnv: PhotoSessionEnv<View> = {
  native: traceBuddyPhotoActions,
  platform: Platform.OS,
  appState: () => AppState.currentState,
  tagOf: (view) => findNodeHandle(view),
  setAccessibilityFocus: (tag) => AccessibilityInfo.setAccessibilityFocus(tag),
  frame: (callback) => { requestAnimationFrame(callback) },
}

/**
 * The shared grown-up decision before a picture goes to Photos. `item` names the exact picture on screen and the
 * snapshot the approval covers; a different item or revision ends any open flow. `stage` makes the file only after
 * the decision, from the approved snapshot. `renderPreview` must call onReady once the picture has fully loaded (or
 * onError): the final Save stays disabled until then.
 */
export function usePhotoSave({ item, stage, title, renderPreview, beforeStart, surface, enabled, canStart }: PhotoSaveInputs & {
  title: string
  renderPreview: (side: number, events: PhotoPreviewEvents) => ReactNode
}) {
  const [state, setState] = useState<PhotoSaveState>({ step: 'idle' })
  const [session] = useState(() => createPhotoSession({ item, stage, beforeStart, surface, enabled, canStart }, setState, photoSessionEnv))
  const { flow, focusReturn, presence } = session
  useLayoutEffect(() => {
    session.updateInputs({ item, stage, beforeStart, surface, enabled, canStart })
  }, [beforeStart, canStart, enabled, item, session, stage, surface])
  // Another button showing now (the 1.x keepsake closing over the tools) gets no focus from this flow.
  useLayoutEffect(() => { focusReturn.sourceChanged(surface) }, [focusReturn, surface])

  // A screen that swaps this surface out (a new drawing id shows loading) removes it in one commit: the approval
  // ends and a delayed hold is refused then, not at the later passive cleanup. Effect replay re-arms it.
  useLayoutEffect(() => {
    session.setMounted(true)
    return () => session.setMounted(false)
  }, [session])

  useEffect(() => traceBuddyPhotoActions?.onInterrupted?.((id, reason) => session.interrupted(id, reason)), [session])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => session.appStateChanged(next))
    return () => {
      subscription.remove()
      flow.end('left')
    }
  }, [flow, session])

  // Another route covering this screen (it stays mounted underneath) ends the flow, not just unmounting.
  useFocusEffect(useCallback(() => {
    session.setFocused(true)
    return () => session.blurred()
  }, [session]))

  const open = state.step !== 'idle'
  // The sheet's Modal is on screen from opening until that presentation's actual dismissal (PhotoSaveSheet reports
  // it: iOS onDismiss, elsewhere the frame after the close, or its own unmount).
  const presentation = useSyncExternalStore(presence.subscribe, () => presence.token)
  // The surface committed by updateInputs above, in this same commit.
  useLayoutEffect(() => { session.openChanged(open) }, [open, session])
  const onDismissed = useCallback((token: number) => { session.dismissed(token) }, [session])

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
    /** Read at entry, before any render: any step but idle, or its sheet still on screen until actually dismissed. */
    active: session.active,
    /** The sheet is showing (a step or a result). */
    sheetOpen: open,
    /** The sheet's Modal is on screen until actually dismissed. Outer Escape and Back handlers stand down until then. */
    sheetPresent: open || presentation !== null,
    /** Attach to the Save button so focus can return to it (a callback ref). */
    returnFocus: session.buttonRef,
    sheet: <PhotoSaveSheet state={state} flow={flow} title={title} revision={item?.revision ?? null} renderPreview={renderPreview}
      sheetRef={session.sheetRef} presentation={presentation} onDismissed={onDismissed} />,
  }
}
