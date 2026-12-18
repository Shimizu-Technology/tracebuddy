// When the grown-up sheet closes, focus goes back to the Save button that opened it: once, only after the sheet's
// Modal is actually dismissed (iOS onDismiss; on Android the frame after the close commits), and only if the
// screen is still the focused route and the app is still active. A blur, inactivity or the sheet opening again
// before the dismissal cancels it. No React Native imports, so the scripts can drive it in Node.

export type FocusReturnContext = { focused: boolean; active: boolean }

export function createFocusReturn(restore: () => void) {
  let open = false
  let pending = false
  return {
    /** The sheet is showing (again). An earlier close's dismissal no longer returns focus. */
    opened() {
      open = true
      pending = false
    },
    /** The sheet's content closed; focus waits for the actual dismissal. */
    closed() {
      if (!open) return
      open = false
      pending = true
    },
    /** The route lost focus (another screen covers it). */
    blurred() { pending = false },
    /** The app went inactive or to the background. */
    inactive() { pending = false },
    /** The Modal is gone. Returns focus if this close still deserves it. */
    dismissed({ focused, active }: FocusReturnContext) {
      if (open || !pending) return
      pending = false
      if (focused && active) restore()
    },
  }
}
