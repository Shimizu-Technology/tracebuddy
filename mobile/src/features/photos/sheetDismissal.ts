// Which presentations one PhotoSaveSheet Modal instance showed, each reported once when it is actually gone. No React
// Native imports, so the scripts drive the exact callbacks PhotoSaveSheet wires to its effect, Modal onDismiss and
// unmount.
//
// A close moves the presentation it showed into `closing`, so a later presentation can never take its place: React
// Native's Modal calls whatever onDismiss prop is current when the old dismissal finally lands, so the callback must
// not read "what is showing now". With a native dismissal (iOS onDismiss) every presentation closed before it is
// gone; one still showing is not. Elsewhere the frame after the close reports it. Each call names where reports go
// (the sheet's latest onDismissed).
export type DismissalReport = (token: number) => void

export function createSheetDismissal() {
  let shown: number | null = null
  const closing: number[] = []
  const flush = (report: DismissalReport) => { for (const token of closing.splice(0)) report(token) }
  return {
    /**
     * The sheet's open state and the current presentation committed. True: report after a frame (call `frame`); the
     * caller cancels and re-asks on the next commit, and nothing is lost meanwhile.
     */
    committed(open: boolean, presentation: number | null, nativeDismiss: boolean, report: DismissalReport) {
      if (open) {
        if (presentation !== null) shown = presentation
        return false
      }
      if (shown !== null) {
        closing.push(shown)
        shown = null
      } else if (presentation !== null && !closing.includes(presentation)) {
        // This instance never showed the current presentation (it mounted closed): nothing of it is on screen here.
        report(presentation)
      }
      return !nativeDismiss && closing.length > 0
    },
    /** The frame after a close (no native dismissal callback). */
    frame: flush,
    /** iOS Modal onDismiss: whatever this instance had closed is gone. A presentation showing now is untouched. */
    nativeDismissed: flush,
    /** This instance unmounts: everything it showed or was closing is gone. */
    unmounted(report: DismissalReport) {
      if (shown !== null) closing.push(shown)
      shown = null
      flush(report)
    },
    get showing() { return shown },
    get pending() { return [...closing] },
  }
}
