import type { GuideSetup, ScreenOrientation } from './paperModel'
import type { SetupStore } from './setupPersistence'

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
 * - A gesture or drag marks the setup dirty when it starts and stays dirty until it ends, so every flush in the
 *   middle of it (background, exit, turn) records the transform as it is right then, for its owner.
 * - A turn records the outgoing orientation before anything else, then gates the controls until the incoming
 *   one loads. The store keeps unsaved edits per orientation, so a load shows the newest edit, never an older
 *   stored record.
 * - A load that fails leaves nothing loaded (controls stay gated) and applies nothing, so an edit can't
 *   overwrite the real saved setup with defaults. Load again to retry. A load that is cancelled, overtaken or
 *   finishes after a reset applies nothing.
 */
export function createSetupTracker({ store, read, apply, restore }: Deps) {
  let owner: ScreenOrientation | null = null
  let ownerGeneration = store.generation()
  let dirty = false
  let editing = 0
  let attempt = 0

  // A reset may land between touch-down and the first save, or while a timer is pending.
  function currentOwner() {
    if (ownerGeneration !== store.generation()) {
      owner = null
      editing = 0
      dirty = false
    }
    return owner
  }

  /** Hands the owner's on-screen edit to the store. */
  function snapshot() {
    const orientation = currentOwner()
    if (!orientation || !dirty) return
    store.record(orientation, read(), ownerGeneration)
    if (editing === 0) dirty = false
  }

  function flush() {
    snapshot()
    return store.saveAll()
  }

  return {
    owner: currentOwner,
    isDirty: () => currentOwner() !== null && dirty,
    /** A gesture or drag started: the setup stays dirty until it ends. */
    begin() {
      if (!currentOwner()) return
      editing += 1
      dirty = true
    },
    /** A gesture or drag ended. */
    end() {
      if (!currentOwner() || !editing) return
      editing -= 1
      dirty = true
    },
    /** A value changed: the on-screen setup needs saving. */
    markDirty() {
      if (currentOwner()) dirty = true
    },
    flush,
    /** Loads after recording the current owner's edits. Resolves true once applied, false if stale or failed. */
    load(orientation: ScreenOrientation) {
      void flush()
      owner = null
      dirty = false
      editing = 0
      const current = ++attempt
      const generation = store.generation()
      return store.load(orientation).then((raw) => {
        if (current !== attempt || generation !== store.generation()) return false
        apply(restore(raw, orientation))
        ownerGeneration = generation
        owner = orientation
        return true
      }, () => false)
    },
    /** The screen no longer wants a load in flight (it closed, or the effect that started it ended). */
    cancelLoad() {
      attempt += 1
    },
  }
}
