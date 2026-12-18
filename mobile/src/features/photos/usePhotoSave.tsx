import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AppState, Platform } from 'react-native'
import type { AccessibilityActionEvent } from 'react-native'

import { traceBuddyPhotoActions } from '../../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { PhotoSaveFlow, isPhotoSaveBusy, samePhotoItem } from './photoSaveFlow'
import type { PhotoItem, PhotoSaveState, PhotoStage } from './photoSaveFlow'
import { PhotoSaveSheet } from './PhotoSaveSheet'

export const photoSaveHoldMs = 1500

/**
 * Every Save to Photos button uses these press props: a deliberate touch hold, or the accessible activate action
 * (VoiceOver, Switch Control, Full Keyboard Access). A tap only shows that it needs a hold. Either way it only
 * opens the grown-up question.
 */
export function photoSaveHoldProps(start: () => void) {
  return {
    delayLongPress: photoSaveHoldMs,
    // Web has no native Photos gate, so a click there only explains that saving isn't available.
    onPress: () => { if (Platform.OS === 'web') start() },
    onLongPress: start,
    accessibilityHint: 'Hold to save a copy to Photos. A grown-up answers a question first.',
    accessibilityActions: [{ name: 'activate' as const, label: 'Save to Photos' }],
    onAccessibilityAction: ({ nativeEvent }: AccessibilityActionEvent) => {
      if (nativeEvent.actionName === 'activate') start()
    },
  }
}

/**
 * The shared grown-up decision before a picture goes to Photos. `item` names the exact picture on screen; a
 * different item or revision ends any open flow. `stage` makes the file only after the decision.
 */
export function usePhotoSave({ item, stage, title, renderPreview }: {
  item: PhotoItem | null
  stage: PhotoStage
  title: string
  renderPreview: (side: number) => ReactNode
}) {
  const [state, setState] = useState<PhotoSaveState>({ step: 'idle' })
  const itemRef = useRef<PhotoItem | null>(null)
  const stageRef = useRef(stage)
  const [flow] = useState(() => new PhotoSaveFlow({
    native: traceBuddyPhotoActions,
    currentItem: () => itemRef.current,
    stage: (isCurrent, handOff) => stageRef.current(isCurrent, handOff),
    onChange: setState,
  }))

  // Layout effects run right after the commit, before any native callback can resume the flow.
  useLayoutEffect(() => {
    stageRef.current = stage
  }, [stage])
  useLayoutEffect(() => {
    const previous = itemRef.current
    itemRef.current = item ? { itemId: item.itemId, revision: item.revision } : null
    if (previous && !samePhotoItem(previous, itemRef.current)) flow.end('changed')
  }, [flow, item])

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

  return {
    start: () => flow.start(),
    /** Ends any open flow, for example before leaving the screen or changing the picture. */
    end: () => flow.end('left'),
    busy: isPhotoSaveBusy(state),
    sheet: <PhotoSaveSheet state={state} flow={flow} title={title} renderPreview={renderPreview} />,
  }
}
