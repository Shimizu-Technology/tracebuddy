import { serializeRememberedSetup } from './paperModel'
import type { GuideSetup, ScreenOrientation } from './paperModel'

/** Reads and writes the stored record. Both run inside a queued operation, so they must not queue again. */
export type SetupIO = { read: () => Promise<string | null>; write: (raw: string) => Promise<void> }
export type OperationQueue = <T>(operation: () => Promise<T>) => Promise<T>

/** The newest edit for one orientation that storage doesn't have yet. */
type Unsaved = { setup: GuideSetup; edit: number }

export class StaleSetupError extends Error {
  constructor() {
    super('The remembered setup was reset')
  }
}

/**
 * The remembered setup for the whole app, above any one screen, so it outlives a screen that closes or opens
 * again while a save is failing.
 * - `record` keeps the newest edit per orientation until a write of that exact edit succeeds. A failed write
 *   keeps it, an older write finishing late never retires a newer edit, and a load shows it over the stored
 *   record, so turning there and back or reopening the screen never brings back an older setup.
 * - Each save reads the stored record, merges only its own orientation and writes it back in one turn of the
 *   shared preferences queue, writing the newest edit at that moment. Loads wait behind saves queued before.
 * - `invalidate` (for a reset of the library) drops every unsaved edit, and anything queued or in flight from
 *   before it neither writes nor applies afterwards.
 */
export function createSetupStore(io: SetupIO, queue: OperationQueue) {
  let generation = 0
  let edits = 0
  const unsaved = new Map<ScreenOrientation, Unsaved>()

  function save(orientation: ScreenOrientation): Promise<boolean> {
    if (!unsaved.has(orientation)) return Promise.resolve(true)
    const admitted = generation
    return queue(async () => {
      const latest = unsaved.get(orientation)
      if (admitted !== generation) return false
      if (!latest) return true
      const previous = await io.read()
      if (admitted !== generation) return false
      await io.write(serializeRememberedSetup(previous, orientation, latest.setup))
      if (admitted === generation && unsaved.get(orientation)?.edit === latest.edit) unsaved.delete(orientation)
      return admitted === generation
    }).catch(() => false)
  }

  return {
    generation: () => generation,
    /** The newest edit for this orientation, as it is on screen. */
    record(orientation: ScreenOrientation, setup: GuideSetup, ownerGeneration: number) {
      if (ownerGeneration !== generation) return
      unsaved.set(orientation, { setup: { ...setup }, edit: ++edits })
    },
    /** The newest edit storage doesn't have yet, if any. */
    unsaved: (orientation: ScreenOrientation) => unsaved.get(orientation)?.setup ?? null,
    save,
    /** Saves (or retries) every orientation's unsaved edit. Resolves true when all of them were written. */
    saveAll() {
      return Promise.all([...unsaved.keys()].map(save)).then((results) => results.every(Boolean))
    },
    /**
     * The stored record with this orientation's unsaved edit merged in, read after every save queued before.
     * Rejects with StaleSetupError when the setup was reset while it was reading, whether or not the read worked.
     */
    load(orientation: ScreenOrientation) {
      const admitted = generation
      return queue(() => io.read()).then((raw) => {
        if (admitted !== generation) throw new StaleSetupError()
        const latest = unsaved.get(orientation)
        return latest ? serializeRememberedSetup(raw, orientation, latest.setup) : raw
      }, (error: unknown) => {
        throw admitted === generation ? error : new StaleSetupError()
      })
    },
    invalidate() {
      generation += 1
      unsaved.clear()
    },
  }
}

export type SetupStore = ReturnType<typeof createSetupStore>
