import type { OperationQueue } from '../paper/setupPersistence'
import { parseDraft, serializeDraft } from './sideFitModel'
import type { SideFitDraft } from './sideFitModel'

/**
 * Both records run inside a queued operation, so they must not queue again. `discarded` is a small record of its own:
 * set while a discarded fit may still be in storage, so a relaunch knows to clear it first.
 */
export type DraftIO = {
  read: () => Promise<string | null>
  write: (raw: string) => Promise<void>
  readDiscarded: () => Promise<string | null>
  writeDiscarded: (raw: string) => Promise<void>
}

/**
 * The fit in progress, above any one screen. Storage is the only answer to what there is to go on with: no draft is
 * kept here, so a save that failed, or that a Delete all held back, can't bring a fit back later.
 * - `save` writes in the order it was called. A failed one is gone; the screen still shows it, and its next change saves.
 * - `discard` (Refit, Cancel, Done) ends every save and load from before it at once, then clears storage. Until
 *   storage is really clear, `load` answers nothing and tries the clearing again, also after a relaunch: the
 *   discarded record is written before the clearing, and only taken back once storage is clear.
 */
export function createSideFitStore(io: DraftIO, queue: OperationQueue) {
  let generation = 0
  let clearing = false
  // The discarded record may be set in storage. Unknown until a load reads it, so a first save takes it back.
  let marked = true

  /** In a queued turn. Resolves true when nothing discarded is left in storage. */
  async function finishClearing() {
    if (!clearing) return true
    const admitted = generation
    marked = true
    // If this fails too, the clearing below can still work. Only a relaunch before it does would need the record.
    await io.writeDiscarded('1').catch(() => undefined)
    try {
      await io.write('')
    } catch {
      return false
    }
    // A discard while this was writing has a turn of its own.
    if (admitted !== generation) return true
    clearing = false
    // Storage is clear either way. A record left behind only clears it again at the next load.
    await io.writeDiscarded('').then(() => { marked = false }, () => undefined)
    return true
  }

  return {
    /** Resolves true once this draft is stored, and no discarded record can clear it at the next launch. */
    save(draft: SideFitDraft): Promise<boolean> {
      const admitted = generation
      return queue(async () => {
        if (admitted !== generation) return false
        await io.write(serializeDraft(draft))
        if (admitted !== generation) return false
        clearing = false
        if (marked) {
          await io.writeDiscarded('')
          // A discard while this was writing: its clearing comes next, so this draft isn't kept.
          if (admitted !== generation) return false
          marked = false
        }
        return true
      }).catch(() => false)
    },
    /** Resolves true once storage is clear. Nothing from before can be loaded either way. */
    discard(): Promise<boolean> {
      generation += 1
      clearing = true
      return queue(finishClearing).catch(() => false)
    },
    /** Try again after a discard that failed. Resolves true once storage is clear, or a newer fit has replaced it. */
    clearAgain(): Promise<boolean> {
      return queue(finishClearing).catch(() => false)
    },
    /** The stored draft to go on with, or null. Rejects if storage couldn't be read, also while a Delete all is unfinished. */
    async load(): Promise<SideFitDraft | null> {
      const admitted = generation
      const raw = await queue(async () => {
        // A discard from before this launch, whose clearing didn't finish.
        if (!clearing) {
          marked = Boolean(await io.readDiscarded())
          clearing = marked
        }
        return await finishClearing() ? io.read() : null
      })
      return admitted === generation ? parseDraft(raw) : null
    },
  }
}

export type SideFitStore = ReturnType<typeof createSideFitStore>
