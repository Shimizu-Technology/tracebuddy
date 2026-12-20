import { nativeFileTransfers } from '../../modules/tracebuddy-actions/src/TraceBuddyActions'
import { clearRemovedNothing } from './legacyClearSession'
import { closeLocalWork, reopenLocalWork } from './localClearAdmission'
import { previousWorkStorage, queueDrawingPreferencesOperation } from './nativeStorage'

type ClearState = {
  phase: 'checking' | 'ready' | 'clearing' | 'held'
  revision: number
  result?: 'cleared' | 'not-started' | 'repair-left'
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

export async function runLocalClear(action: 'retry' | 'clear' | 'legacy') {
  if (inFlight) return
  inFlight = true
  const { phase, revision } = state
  try {
    closeLocalWork(() => nativeFileTransfers?.cancelTransfers())
    show({ phase: phase === 'checking' || phase === 'held' ? 'checking' : 'clearing', revision })
    const repairLeft = await previousWorkStorage.queueLocalClear(() => queueDrawingPreferencesOperation(() =>
      action === 'retry'
        ? previousWorkStorage.finishPendingClearInQueue()
        : previousWorkStorage.clearAllSessionsInQueue(action === 'clear' ? 'all' : 'recorded')))
    reopenLocalWork()
    show({
      phase: 'ready',
      revision: revision + (action === 'clear' ? 1 : 0),
      result: repairLeft ? 'repair-left' : action === 'clear' ? 'cleared' : undefined,
    })
  } catch (error) {
    if (phase === 'ready' && clearRemovedNothing(error)) {
      reopenLocalWork()
      show({ phase: 'ready', revision, result: 'not-started' })
    } else show({ phase: 'held', revision: revision + 1 })
    if (action === 'legacy') throw error // Its picker already reports failures.
  } finally {
    inFlight = false
  }
}
