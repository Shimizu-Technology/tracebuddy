/**
 * Pairs UI-thread gesture begin/end callbacks delivered asynchronously across the JS bridge by
 * (session generation, gesture sequence). Retiring a session on unmount, disable, or callback change
 * cleanly ends every edit started in that session and ignores any delayed callbacks afterwards.
 */
export function createGestureSessionHost<TEdit>() {
  type ActiveSession = {
    gen: number
    alive: boolean
    onStart: (() => TEdit) | undefined
    onEnd: (edit?: TEdit) => void
    edits: Map<number, TEdit | undefined>
    settled: Set<number>
    completed: Set<number>
  }

  let current: ActiveSession | null = null

  return {
    activate(gen: number, onStart: (() => TEdit) | undefined, onEnd: (edit?: TEdit) => void) {
      const session: ActiveSession = {
        gen,
        alive: true,
        onStart,
        onEnd,
        edits: new Map(),
        settled: new Set(),
        completed: new Set(),
      }
      current = session
      return (uiSeq: number, hadUiGesture: boolean) => {
        if (current === session) current = null
        if (!session.alive) return
        session.alive = false
        const uiStartedOnJs = hadUiGesture && uiSeq !== 0 && session.edits.has(uiSeq)
        const pending = [...session.edits.values()]
        session.edits.clear()
        session.settled.clear()
        session.completed.clear()
        for (const edit of pending) session.onEnd(edit)
        if (hadUiGesture && !uiStartedOnJs) {
          const edit = session.onStart?.()
          session.onEnd(edit)
        }
      }
    },
    isAlive: () => Boolean(current?.alive),
    start(gen: number, seq: number) {
      if (!current || !current.alive || current.gen !== gen || current.completed.has(seq)) return
      if (current.settled.delete(seq)) {
        current.completed.add(seq)
        const edit = current.onStart?.()
        current.onEnd(edit)
        return
      }
      current.edits.set(seq, current.onStart?.())
    },
    settle(gen: number, seq: number, onBeforeEnd?: () => void) {
      if (!current || !current.alive || current.gen !== gen || current.completed.has(seq)) return
      onBeforeEnd?.()
      if (current.edits.has(seq)) {
        const edit = current.edits.get(seq)
        current.edits.delete(seq)
        current.completed.add(seq)
        current.onEnd(edit)
        return
      }
      current.settled.add(seq)
    },
  }
}
