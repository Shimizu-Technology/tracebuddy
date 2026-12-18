// When the grown-up sheet closes normally, focus goes back to the Save button that opened it: once, only after the
// sheet's Modal is actually dismissed (iOS onDismiss; on Android the frame after the close commits), only if the
// screen is still the focused route, the app is still active and that same button is the one showing. A blur,
// inactivity, leaving or a switch to another button, before or after the close, cancels it, as does the sheet
// opening again before the dismissal. No React Native imports, so the scripts can drive it in Node.

export type FocusReturnContext = { focused: boolean; active: boolean; source?: string }

export function createFocusReturn(restore: () => void) {
  let open = false
  let pending = false
  // Something other than a normal close happened while the sheet showed: its close returns no focus.
  let interrupted = false
  let from: string | undefined
  const cancel = () => {
    pending = false
    if (open) interrupted = true
  }
  return {
    /** The sheet is showing (again), opened from the button on `source`. An earlier close no longer returns focus. */
    opened(source?: string) {
      open = true
      pending = false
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
    /** The Modal is gone. Returns focus if this close still deserves it. */
    dismissed({ focused, active, source }: FocusReturnContext) {
      if (open || !pending) return
      pending = false
      if (focused && active && source === from) restore()
    },
  }
}
