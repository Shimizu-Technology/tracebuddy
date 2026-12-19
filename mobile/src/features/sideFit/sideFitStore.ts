import type { OperationQueue } from '../paper/setupPersistence'
import { parseDraft, serializeDraft } from './sideFitModel'
import type { SideFitDraft } from './sideFitModel'

/** Both run inside a queued operation, so they must not queue again. */
export type DraftIO = { read: () => Promise<string | null>; write: (raw: string) => Promise<void> }

/**
 * The fit in progress, above any one screen. The newest draft wins, and a discarded one never comes back:
 * - `save` writes whatever is newest when its turn comes, and keeps it here until a write of it succeeds.
 * - `discard` (Refit, Cancel, Done) ends every save and load from before it at once, then clears storage. Until
 *   storage is really clear, `load` answers nothing and tries the clearing again.
 */
export function createSideFitStore(io: DraftIO, queue: OperationQueue) {
  let generation = 0
  let unsaved: SideFitDraft | null = null
  let clearing = false

  function settle(): Promise<boolean> {
    if (!unsaved && !clearing) return Promise.resolve(true)
    return queue(async () => {
      const draft = unsaved
      if (!draft && !clearing) return true
      const admitted = generation
      await io.write(draft ? serializeDraft(draft) : '')
      // A discard while this was writing still has to clear what it wrote. Its own turn comes next.
      if (admitted === generation) {
        clearing = false
        if (unsaved === draft) unsaved = null
      }
      return admitted === generation
    }).catch(() => false)
  }

  return {
    save(draft: SideFitDraft) {
      unsaved = draft
      return settle()
    },
    /** Resolves true once storage is clear. Nothing from before can be loaded either way. */
    discard() {
      generation += 1
      unsaved = null
      clearing = true
      return settle()
    },
    /** The draft to go on with, or null. Rejects only if storage couldn't be read and nothing newer is here. */
    async load(): Promise<SideFitDraft | null> {
      const admitted = generation
      if (clearing) await settle()
      if (unsaved) return parseDraft(serializeDraft(unsaved))
      if (clearing) return null
      const raw = await queue(io.read)
      if (admitted !== generation) return null
      return parseDraft(unsaved ? serializeDraft(unsaved) : raw)
    },
  }
}

export type SideFitStore = ReturnType<typeof createSideFitStore>
