// One Save to Photos flow per mounted surface, and what usePhotoSave reads outside render: route focus, the sheet's
// view, the Save button's view, the sheet's presence until its Modal is actually gone, and focus return. No React
// Native imports (the platform comes in as `env`), so the scripts drive this exact session in Node.
import { createFocusReturn } from './focusReturn'
import { PhotoSaveFlow, isPhotoSaveBusy, samePhotoItem } from './photoSaveFlow'
import type { PhotoActionsNative, PhotoItem, PhotoSaveState, PhotoStage } from './photoSaveFlow'

export type PhotoSaveInputs = {
  item: PhotoItem | null
  stage: PhotoStage
  /** Runs inside a reserved flow before the question, for example to settle and save a drawing. */
  beforeStart?: (isCurrent: () => boolean) => Promise<boolean>
  /** Where several buttons share one flow, the surface showing now. Only that surface's button can start. */
  surface?: string
  /** False while the screen's Save button is disabled; a delayed hold or activation then starts nothing. */
  enabled?: boolean
  /** Read at entry, for state a render hasn't committed yet (for example the 1.x drawing already leaving). */
  canStart?: () => boolean
}

export type PhotoSessionEnv<V> = {
  native: PhotoActionsNative | null
  platform: string
  appState: () => string
  /** The native tag of a view, if mounted. */
  tagOf: (view: V) => number | null
  setAccessibilityFocus: (tag: number) => void
  frame: (callback: () => void) => void
}

// Increases with every flow, so the native module can tell a late watch for an older question from the newest one,
// whichever screen asked. Seeded from the clock (microseconds, exact as a double) so it keeps increasing even if a
// JavaScript reload kept the same native module.
let watchOrder = Date.now() * 1000

/**
 * The sheet's Modal stays on screen from opening until its actual dismissal. Each opening gets its own token: only
 * the dismissal of that presentation ends it, so a lost or late dismissal of an earlier one can neither strand the
 * sheet as present nor clear a newer one.
 */
export function createSheetPresence() {
  let count = 0
  let current: number | null = null
  let open = false
  const listeners = new Set<() => void>()
  const changed = () => { for (const listener of [...listeners]) listener() }
  return {
    /** The sheet opened (again). A new presentation. */
    opened() {
      open = true
      current = ++count
      changed()
      return current
    },
    closed() { open = false },
    /** The Modal of presentation `token` is gone (dismissed, or unmounted). True if that ended the presence. */
    dismissed(token: number | null) {
      if (token === null || token !== current || open) return false
      current = null
      changed()
      return true
    },
    get token() { return current },
    get present() { return open || current !== null },
    /** For useSyncExternalStore: the snapshot is `token`. */
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export function createPhotoSession<V>(initial: PhotoSaveInputs, onChange: (state: PhotoSaveState) => void, env: PhotoSessionEnv<V>) {
  let live = initial
  // The route counts as focused only once React Navigation says so, and not after it blurs.
  let focused = false
  // Armed while this surface is committed: disarmed in the same commit that removes or replaces it.
  let mounted = false
  let sheet: V | null = null
  let button: V | null = null
  const native = env.native
  const flow: PhotoSaveFlow = new PhotoSaveFlow({
    native,
    currentItem: () => live.item,
    stage: (context) => live.stage(context),
    beforeStart: (isCurrent) => live.beforeStart?.(isCurrent) ?? Promise.resolve(true),
    onChange,
    // At entry: mounted, this route focused, the app active, the button enabled and on the surface showing now.
    admit: (surface) => mounted && focused && env.appState() === 'active' && live.enabled !== false && !!live.item
      && (live.surface === undefined || surface === live.surface) && (live.canStart?.() ?? true),
    surface: () => (sheet ? env.tagOf(sheet) : null),
    // Android: the native module watches the sheet's own window. The Modal's content may mount a frame or two later;
    // until a watch is accepted, no answer can be approved (the native open refuses). A rejected call stops trying.
    watchSurface: (flowId) => {
      if (!native?.watch) return
      const order = ++watchOrder
      let tries = 0
      const attempt = () => {
        if (!flow.owns(flowId)) return
        const tag = sheet ? env.tagOf(sheet) : null
        void native.watch!(flowId, tag, order).then((watching) => {
          if (!watching && ++tries < 30) env.frame(attempt)
        }, () => undefined)
      }
      env.frame(attempt)
    },
    accessPromptBackgrounds: env.platform === 'android',
  })
  // When the sheet closes on this screen, focus returns to the Save button that started it (see focusReturn).
  const focusReturn = createFocusReturn(() => {
    const tag = button ? env.tagOf(button) : null
    if (tag) env.setAccessibilityFocus(tag)
  })
  const presence = createSheetPresence()

  return {
    flow, focusReturn, presence,
    /** Commit of this surface's layout effect (and its replay): arm. Its cleanup ends any flow and disarms at once. */
    setMounted(next: boolean) {
      mounted = next
      if (!next) {
        focusReturn.blurred()
        flow.end('left')
      }
    },
    updateInputs(next: PhotoSaveInputs) {
      const previous = live.item
      live = next
      if (previous && !samePhotoItem(previous, next.item)) flow.itemChanged(next.item)
    },
    setFocused(next: boolean) { focused = next },
    /** The route lost focus (another screen covers it): no focus return, and the flow ends. */
    blurred() {
      focused = false
      focusReturn.blurred()
      flow.end('left')
    },
    /**
     * Android: the native watch ended this flow (notification shade, another window, the sheet's view gone, a pause).
     * Only the current flow's event counts, and its close returns no focus behind whatever took it.
     */
    interrupted(flowId: string) {
      if (!flow.owns(flowId)) return
      focusReturn.inactive()
      flow.surfaceInterrupted(flowId)
    },
    /** AppState changed. Only the prompt interruption the flow survives keeps the focus return. */
    appStateChanged(next: string) {
      const reason = next === 'background' ? 'background' : next === 'inactive' ? 'inactive' : null
      if (next !== 'active' && !(reason && flow.survives(reason))) focusReturn.inactive()
      if (reason) flow.end(reason)
    },
    /** The open state committed (layout effect). */
    openChanged(open: boolean) {
      if (open) {
        presence.opened()
        focusReturn.opened(live.surface)
      } else {
        presence.closed()
        focusReturn.closed()
      }
    },
    /** The Modal of presentation `token` is gone. False: an older presentation's, ignored. */
    dismissed(token: number | null) {
      if (!presence.dismissed(token)) return false
      focusReturn.dismissed({ focused, active: env.appState() === 'active', source: live.surface })
      return true
    },
    /** Read at entry, before any render: a flow is reserved or running, or its sheet is still on screen. */
    active: () => isPhotoSaveBusy(flow.current) || presence.present,
    sheetRef: (node: V | null) => { sheet = node },
    buttonRef: (node: V | null) => { button = node },
  }
}
