import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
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

class LiveInputs {
  item: PhotoItem | null = null
  stage: PhotoStage
  constructor(stage: PhotoStage) { this.stage = stage }
  setStage(stage: PhotoStage) { this.stage = stage }
  /** True when a different item or revision replaced the one before. */
  setItem(item: PhotoItem | null) {
    const previous = this.item
    this.item = item ? { itemId: item.itemId, revision: item.revision } : null
    return !!previous && !samePhotoItem(previous, this.item)
  }
}

/**
 * The shared grown-up decision before a picture goes to Photos. `item` names the exact picture on screen; a
 * different item or revision ends any open flow. `stage` makes the file only after the decision.
 */
export function usePhotoSave({ item, stage, title, renderPreview, beforeStart }: {
  item: PhotoItem | null
  stage: PhotoStage
  title: string
  renderPreview: (side: number) => ReactNode
  /** Runs after the hold and before the question, for example to settle and save the drawing. False stops. */
  beforeStart?: () => Promise<boolean>
}) {
  const [state, setState] = useState<PhotoSaveState>({ step: 'idle' })
  // The flow reads the live item and stage through this holder, which only the layout effects below update.
  const [live] = useState(() => new LiveInputs(stage))
  const [flow] = useState(() => new PhotoSaveFlow({
    native: traceBuddyPhotoActions,
    currentItem: () => live.item,
    stage: (isCurrent, handOff) => live.stage(isCurrent, handOff),
    onChange: setState,
  }))

  // Layout effects run right after the commit, before any native callback can resume the flow.
  useLayoutEffect(() => {
    live.setStage(stage)
  }, [live, stage])
  useLayoutEffect(() => {
    if (live.setItem(item)) flow.end('changed')
  }, [flow, item, live])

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

  const start = useCallback(() => {
    if (!beforeStart) return flow.start()
    void beforeStart().then((ready) => { if (ready) flow.start() }, () => undefined)
  }, [beforeStart, flow])
  const holdProps = useMemo(() => photoSaveHoldProps(start), [start])

  return {
    start,
    holdProps,
    /** Ends any open flow, for example before leaving the screen or changing the picture. */
    end: () => flow.end('left'),
    busy: isPhotoSaveBusy(state),
    sheet: <PhotoSaveSheet state={state} flow={flow} title={title} renderPreview={renderPreview} />,
  }
}
