// #141: a mounted, focused Save to Photos surface driving the production session (photoSession.ts) against the native
// double. React commits are simulated: a render's inputs arrive only when the test commits them.
import type { PhotoSaveInputs } from '../mobile/src/features/photos/photoSession.ts'
import { createPhotoSession } from '../mobile/src/features/photos/photoSession.ts'
import { NativeDouble, tick } from './photo-approval-native-double.ts'

export type View = { tag: number }

/** A mounted, focused surface with one Save button and its sheet, on `platform`. */
export function mount(platform: 'ios' | 'android', inputs: Partial<PhotoSaveInputs> = {}, withNative = true) {
  const native = new NativeDouble(platform)
  let appState = 'active'
  const restored: number[] = []
  const frames: (() => void)[] = []
  const saved: unknown[] = []
  const item = { itemId: 'drawing-a', revision: 'r1', snapshot: 'old snapshot' }
  const session = createPhotoSession<View>({
    item,
    stage: async ({ item: approved, handOff }) => { saved.push(approved.snapshot); await handOff('file') },
    ...inputs,
  }, () => undefined, {
    native: withNative ? native.api : null,
    platform,
    appState: () => appState,
    tagOf: (view) => view.tag,
    setAccessibilityFocus: (tag) => restored.push(tag),
    frame: (callback) => { frames.push(callback) },
  })
  session.sheetRef({ tag: 7 })
  session.buttonRef({ tag: 3 })
  session.setMounted(true)
  session.setFocused(true)
  native.api.onInterrupted?.((id, reason) => session.interrupted(id, reason))
  const { flow } = session
  /** One animation frame: the callbacks queued so far run, then their native answers arrive. */
  const runFrames = async () => {
    for (const callback of frames.splice(0)) callback()
    await tick()
  }
  const answer = async () => {
    const state = flow.current
    if (state.step !== 'challenge') return
    await flow.answer(state.question.id, state.question.answer)
  }
  const flowId = () => ('flowId' in flow.current ? flow.current.flowId : '')
  /** The sheet commits open or closed (layout effect), and later its Modal is gone. */
  const commitOpen = () => session.openChanged(flow.current.step !== 'idle')
  return {
    native, session, flow, restored, saved, runFrames, answer, flowId, commitOpen,
    setAppState: (next: string) => { appState = next; session.appStateChanged(next) },
    /** Answer, load the preview and confirm: the full grown-up path for the question on screen. */
    async approve() {
      await answer()
      if (flow.current.step !== 'decide') return
      flow.previewReady(flowId(), 'r1')
      await flow.decide(flowId())
    },
  }
}
