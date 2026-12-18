// When the grown-up sheet closes normally, focus goes back to the Save button that opened it: once, only after the
// sheet's Modal is actually dismissed (iOS onDismiss; on Android the frame after the close commits, and then only once
// the button's own window actually has focus), only if the screen is still the focused route, the app is still active
// and that same button is the one showing. A blur, inactivity, leaving or a switch to another button, before or after
// the close, cancels it, as does the sheet opening again before the dismissal or before that window has focus. No
// React Native imports, so the scripts can drive it in Node.

export type FocusReturnContext = { focused: boolean; active: boolean; source?: string }

export function createFocusReturn(restore: () => void) {
  let open = false
  let pending = false
  // Something other than a normal close happened while the sheet showed: its close returns no focus.
  let interrupted = false
  let from: string | undefined
  // Which close is waiting for its window (0: none). Anything that cancels or reopens makes a late answer stale.
  let closes = 0
  let waiting = 0
  const cancel = () => {
    pending = false
    waiting = 0
    if (open) interrupted = true
  }
  return {
    /** The sheet is showing (again), opened from the button on `source`. An earlier close no longer returns focus. */
    opened(source?: string) {
      open = true
      pending = false
      waiting = 0
      interrupted = false
      from = source
    },
    /** The sheet's content closed; focus waits for the actual dismissal unless the flow was interrupted. */
    closed() {
      if (!open) return
      open = false
      pending = !interrupted
      interrupted = false
    },
    /** The route lost focus (another screen covers it) or the surface is leaving. */
    blurred: cancel,
    /** The app went inactive or to the background. */
    inactive: cancel,
    /** The button showing now. Another one than the opener cancels the return. */
    sourceChanged(source?: string) {
      if (source !== from) cancel()
    },
    /**
     * The Modal is gone. Returns focus if this close still deserves it. `context` may be read again later; `ready`
     * (Android) answers once the button's own window has focus, and only then, if nothing cancelled meanwhile, is
     * focus returned. False, or no answer, returns none.
     */
    dismissed(context: FocusReturnContext | (() => FocusReturnContext), ready?: () => Promise<boolean>) {
      if (open || !pending) return
      pending = false
      const read = typeof context === 'function' ? context : () => context
      const allowed = () => { const now = read(); return now.focused && now.active && now.source === from }
      if (!ready) {
        if (allowed()) restore()
        return
      }
      const close = ++closes
      waiting = close
      void ready().then((focused) => {
        if (waiting !== close) return
        waiting = 0
        if (focused && !open && allowed()) restore()
      }, () => { if (waiting === close) waiting = 0 })
    },
  }
}
