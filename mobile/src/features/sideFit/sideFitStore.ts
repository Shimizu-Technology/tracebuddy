import type { OperationQueue } from '../paper/setupPersistence'
import { parseDraft, serializeDraft } from './sideFitModel'
import type { SideFitDraft } from './sideFitModel'

/** Both run inside a queued operation, so they must not queue again. */
export type DraftIO = { read: () => Promise<string | null>; write: (raw: string) => Promise<void> }

/**
 * The fit in progress, above any one screen. Storage is the only answer to what there is to go on with: no draft is
 * kept here, so a save that failed, or that a Delete all held back, can't bring a fit back later.
 * - `save` writes in the order it was called. A failed one is gone; the screen still shows it, and its next change saves.
 * - `discard` (Refit, Cancel, Done) ends every save and load from before it at once, then clears storage. Until
 *   storage is really clear, `load` answers nothing and tries the clearing again. That is all that is remembered here.
 */
export function createSideFitStore(io: DraftIO, queue: OperationQueue) {
  let generation = 0
  let clearing = false

  /** In a queued turn. Resolves true when nothing discarded is left in storage. */
  async function finishClearing() {
    if (!clearing) return true
    const admitted = generation
    try {
      await io.write('')
    } catch {
      return false
    }
    // A discard while this was writing has a turn of its own.
    if (admitted === generation) clearing = false
    return true
  }

  return {
    /** Resolves true once this draft is stored. */
    save(draft: SideFitDraft): Promise<boolean> {
      const admitted = generation
      return queue(async () => {
        if (admitted !== generation) return false
        await io.write(serializeDraft(draft))
        if (admitted !== generation) return false
        clearing = false
        return true
      }).catch(() => false)
    },
    /** Resolves true once storage is clear. Nothing from before can be loaded either way. */
    discard(): Promise<boolean> {
      generation += 1
      clearing = true
      return queue(finishClearing).catch(() => false)
    },
    /** The stored draft to go on with, or null. Rejects if storage couldn't be read, also while a Delete all is unfinished. */
    async load(): Promise<SideFitDraft | null> {
      const admitted = generation
      const raw = await queue(async () => (await finishClearing() ? io.read() : null))
      return admitted === generation ? parseDraft(raw) : null
    },
  }
}

export type SideFitStore = ReturnType<typeof createSideFitStore>
