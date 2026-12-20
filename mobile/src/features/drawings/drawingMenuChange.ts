// The My drawings menu's Copy and Delete, against Save to Photos. A change disarms Photos synchronously, before any
// render, and ends any flow a queued hold already started, so an old snapshot can't be approved behind it. A
// successful change closes the menu for good; a failed one re-arms Photos. No React Native imports, so the scripts
// drive this in Node.
export type DrawingMenuChangeDeps = {
  setBusy: (busy: boolean) => void
  setClosing: (closing: boolean) => void
  /** The change returned false (threw = false) or threw (threw = true, which suggests checking storage space). */
  failed: (threw: boolean) => void
}

export function createDrawingMenuChange({ setBusy, setClosing, failed }: DrawingMenuChangeDeps) {
  let working = false
  let closing = false
  // Ends any Save to Photos flow (reserved, asking or deciding) and revokes its approval.
  let endPhotos = () => {}
  return {
    /** The Photos flow's end, once the screen has it (usePhotoExport). */
    attachPhotos(end: () => void) { endPhotos = end },
    /** Read at Photos entry (usePhotoSave canStart). */
    canStartPhotos: () => !working && !closing,
    /** `onFailed` replaces the menu's own message, for a change that shows its problems itself. Resolves true once it worked. */
    async change(action: () => Promise<boolean>, onFailed: (threw: boolean, error?: unknown) => void = failed) {
      if (working || closing) return false
      working = true
      endPhotos()
      setBusy(true)
      try {
        if (await action()) {
          closing = true
          setClosing(true)
        } else onFailed(false)
      } catch (error) {
        onFailed(true, error)
      } finally {
        working = false
        setBusy(false)
      }
      return closing
    },
  }
}
