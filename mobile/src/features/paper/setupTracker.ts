import type { GuideSetup, ScreenOrientation } from './paperModel'
import type { SetupStore } from './setupPersistence'

/** Identifies one active gesture/drag belonging to one loaded screen orientation instance. */
export type SetupEdit = {
  readonly instance: number
  readonly id: number
}

type Deps = {
  store: Pick<SetupStore, 'record' | 'saveAll' | 'load' | 'generation'>
  /** The guide as it is on screen right now. */
  read: () => GuideSetup
  apply: (setup: GuideSetup) => void
  restore: (raw: string | null, orientation: ScreenOrientation) => GuideSetup
}

/**
 * One screen's side of the remembered setup, without React:
 * - The values on screen belong to the orientation that was loaded (the owner) until another one loads.
 * - Each successful load gets a fresh `instance` id, and each gesture/drag gets its own `SetupEdit` token
 *   bound to that instance, so a delayed callback from an earlier gesture, orientation (including A→B→A),
 *   reset or remount can never consume or dirty a newer edit.
 * - A gesture or drag marks the setup dirty when it starts and stays dirty until it ends, so every flush in the
 *   middle of it (background, exit, turn) records the transform as it is right then, for its owner.
 * - A turn records the outgoing orientation before anything else, then gates the controls until the incoming
 *   one loads. The store keeps unsaved edits per orientation, so a load shows the newest edit, never an older
 *   stored record.
 * - A load that fails leaves nothing loaded (controls stay gated) and applies nothing, so an edit can't
 *   overwrite the real saved setup with defaults. Load again to retry. A load that is cancelled, overtaken or
 *   finishes after a reset applies nothing.
 * - `read` must observe `apply` at once (see syncedValue). A setup nobody marked edited counts as changed only if
 *   its values are known to belong to this load, because a difference that is really the previous orientation's
 *   leftover values would overwrite the right record.
 */
function sameSetup(a: GuideSetup, b: GuideSetup) {
  return a.x === b.x && a.y === b.y && a.scale === b.scale && a.rotation === b.rotation && a.opacity === b.opacity && a.page === b.page
}

export function createSetupTracker({ store, read, apply, restore }: Deps) {
  let owner: ScreenOrientation | null = null
  let ownerGeneration = store.generation()
  let nextInstance = 0
  let activeInstance = 0
  let nextEdit = 0
  const activeEdits = new Set<number>()
  let lastSetup: GuideSetup | null = null
  let dirty = false
  /** `read` has returned this load's own values at least once, so a later difference is a real change. */
  let ownValues = false
  let attempt = 0

  function clearOwner() {
    owner = null
    lastSetup = null
    activeInstance = 0
    activeEdits.clear()
    dirty = false
    ownValues = false
  }

  // A reset may land between touch-down and the first save, or while a timer is pending.
  function currentOwner() {
    if (ownerGeneration !== store.generation()) clearOwner()
    return owner
  }

  function matchesInstance(expectedInstance?: number) {
    if (!currentOwner() || activeInstance === 0) return false
    return expectedInstance === undefined || expectedInstance === activeInstance
  }

  /** Hands the owner's on-screen edit to the store. */
  function snapshot() {
    const orientation = currentOwner()
    if (!orientation) return
    // A turn, Close or background flush can beat both JS gesture callbacks.
    // Sample the outgoing owner's shared values before releasing its instance.
    const setup = read()
    const unchanged = lastSetup !== null && sameSetup(setup, lastSetup)
    if (unchanged) ownValues = true
    if (!dirty && (unchanged || !ownValues)) return
    store.record(orientation, setup, ownerGeneration)
    lastSetup = setup
    if (activeEdits.size === 0) dirty = false
  }

  function flush() {
    snapshot()
    return store.saveAll()
  }

  return {
    owner: currentOwner,
    /** Unique id for the currently loaded orientation instance, or 0 while unloaded/gated. */
    instance: () => (currentOwner() ? activeInstance : 0),
    isDirty: () => currentOwner() !== null && dirty,
    /** A gesture or drag started: the setup stays dirty until this exact edit ends. */
    begin(expectedInstance?: number): SetupEdit | null {
      if (!matchesInstance(expectedInstance)) return null
      const id = ++nextEdit
      activeEdits.add(id)
      dirty = true
      return { instance: activeInstance, id }
    },
    /** Ends the exact gesture or drag returned by `begin`, only if its loaded instance is still current. */
    end(edit?: SetupEdit | null, expectedInstance?: number): boolean {
      if (!edit || !matchesInstance(expectedInstance)) return false
      if (edit.instance !== activeInstance) return false
      if (!activeEdits.delete(edit.id)) return false
      dirty = true
      return true
    },
    /** A discrete value changed (accessibility step, nudge, recenter, page flip): the setup needs saving. */
    markDirty(expectedInstance?: number): boolean {
      if (!matchesInstance(expectedInstance)) return false
      dirty = true
      return true
    },
    flush,
    /** Loads after recording the current owner's edits. Resolves true once applied, false if stale or failed. */
    load(orientation: ScreenOrientation) {
      void flush()
      clearOwner()
      const current = ++attempt
      const generation = store.generation()
      return store.load(orientation).then((raw) => {
        if (current !== attempt || generation !== store.generation()) return false
        lastSetup = restore(raw, orientation)
        apply(lastSetup)
        ownValues = sameSetup(read(), lastSetup)
        ownerGeneration = generation
        owner = orientation
        activeInstance = ++nextInstance
        return true
      }, () => false)
    },
    /** The screen no longer wants a load in flight (it closed, or the effect that started it ended). */
    cancelLoad() {
      attempt += 1
    },
    /** The screen closed: cancel any pending load and disarm delayed callbacks. */
    close() {
      attempt += 1
      clearOwner()
    },
  }
}
