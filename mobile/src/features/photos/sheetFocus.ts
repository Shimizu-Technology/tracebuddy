// Where screen reader focus goes inside the Photos sheet, and the one announcement a revealed question gets. No React
// Native imports, so the scripts drive the exact callbacks PhotoSaveSheet wires to its commits, Modal onShow and
// unmount.
//
// - Nothing moves before the Modal is actually presented (onShow): steps that commit first (the 1.x drawing settling,
//   then the question) only record the latest heading, and onShow focuses that one, once.
// - After that, each new heading is focused once, in the frame after it commits. A close, a newer step or unmount
//   cancels a frame still waiting, so a stale focus never lands.
// - Android: a question that becomes answerable after onShow (the sheet's window watched with focus) replaces the
//   "Getting the question ready" placeholder silently, so it is announced once, without moving focus. A replacement
//   question after a wrong answer is the sheet's own announcement, not this one.

export type SheetFocusView = {
  open: boolean
  /** The heading's identity: focus moves only when it changes. */
  key: string
  /** The question step: its flow, whether it can be answered yet, and its spoken text. */
  reveal: { flowId: string; ready: boolean; text: string } | null
}

export type SheetFocusEnv = {
  frame: (callback: () => void) => number
  cancel: (handle: number) => void
  /** Moves focus to the heading; committed may pass the current one instead (React reads its ref in an effect). */
  focusHeading?: () => void
  announce: (text: string) => void
}

export function createSheetFocus(env: SheetFocusEnv) {
  let view: SheetFocusView | null = null
  // This presentation's Modal has called onShow.
  let presented = false
  // The heading last focused (or recorded before onShow) in this presentation.
  let last: string | null = null
  let pending: number | null = null
  let speech: number | null = null
  let focusHeading = env.focusHeading
  // The flow whose question was on screen, not yet answerable, after onShow.
  let hidden: string | null = null
  const cancelSpeech = () => {
    if (speech !== null) env.cancel(speech)
    speech = null
    hidden = null
  }
  const cancel = () => {
    if (pending !== null) env.cancel(pending)
    pending = null
    cancelSpeech()
  }
  const reveal = () => {
    const question = view?.reveal
    if (!presented || !question) return cancelSpeech()
    if (!question.ready) {
      cancelSpeech()
      hidden = question.flowId
      return
    }
    if (hidden !== question.flowId) return cancelSpeech()
    // If the watch resolves during presentation, the heading must get focus first.
    if (pending !== null || speech !== null) return
    const handle = env.frame(() => {
      if (speech !== handle) return
      speech = null
      hidden = null
      env.announce(`The question is ready. ${question.text}`)
    })
    speech = handle
  }
  const focus = () => {
    cancel()
    const handle = env.frame(() => {
      if (pending !== handle) return
      pending = null
      focusHeading?.()
      reveal()
    })
    pending = handle
  }
  return {
    committed(next: SheetFocusView, heading?: () => void) {
      view = next
      if (heading) focusHeading = heading
      if (!next.open) {
        cancel()
        presented = false
        last = null
        return
      }
      if (presented && next.key !== last) {
        last = next.key
        focus()
      }
      reveal()
    },
    /** Modal onShow: the presentation is on screen; its latest heading gets focus once. */
    shown() {
      if (!view?.open || presented) return
      presented = true
      last = view.key
      focus()
      reveal()
    },
    unmounted: cancel,
  }
}
