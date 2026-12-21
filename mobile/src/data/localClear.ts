import { nativeFileTransfers } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { clearRemovedNothing } from './legacyClearSession'
import { closeLocalWork, reopenLocalWork } from './localClearAdmission'
import { previousWorkStorage, queueDrawingPreferencesOperation, sweepExpiredHandoffsInQueue } from './nativeStorage'
import type { ClearLeftovers } from './previousWork'

export type LocalClearResult = { kind: 'busy' } | ({ kind: 'complete' } & ClearLeftovers) | { kind: 'failed' }

type ClearState = {
  phase: 'checking' | 'ready' | 'clearing' | 'held'
  revision: number
  result?: 'cleared' | 'not-started'
  leftovers?: ClearLeftovers
}

let state: ClearState = { phase: 'checking', revision: 0 }
let inFlight = false
const listeners = new Set<() => void>()
export const localClearState = () => state
export function subscribeLocalClear(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function show(next: ClearState) {
  state = next
  for (const listener of listeners) listener()
}

export async function runLocalClear(action: 'retry' | 'clear' | 'legacy'): Promise<LocalClearResult> {
  if (inFlight) return { kind: 'busy' }
  inFlight = true
  const { phase, revision } = state
  try {
    closeLocalWork(() => nativeFileTransfers?.cancelTransfers())
    show({ phase: phase === 'checking' || phase === 'held' ? 'checking' : 'clearing', revision })
    const finished = await previousWorkStorage.queueLocalClear(() => queueDrawingPreferencesOperation(async () => {
      if (action !== 'retry') return previousWorkStorage.clearAllSessionsInQueue(action === 'clear' ? 'all' : 'recorded')
      const left = await previousWorkStorage.finishPendingClearInQueue()
      await sweepExpiredHandoffsInQueue().catch(() => undefined)
      return left
    }))
    const leftovers = finished && (finished.repairLeft || finished.cachesLeft) ? finished : undefined
    reopenLocalWork()
    show({
      phase: 'ready',
      revision: revision + (action === 'clear' ? 1 : 0),
      result: action === 'clear' ? 'cleared' : undefined,
      leftovers: action === 'legacy' ? undefined : leftovers,
    })
    return { kind: 'complete', repairLeft: finished?.repairLeft ?? false, cachesLeft: finished?.cachesLeft ?? false }
  } catch (error) {
    if (phase === 'ready' && clearRemovedNothing(error)) {
      reopenLocalWork()
      show({ phase: 'ready', revision, result: 'not-started' })
    } else show({ phase: 'held', revision: revision + 1 })
    if (action === 'legacy') throw error // Its picker already reports failures.
    return { kind: 'failed' }
  } finally {
    inFlight = false
  }
}
