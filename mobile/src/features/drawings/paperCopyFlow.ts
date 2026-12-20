import { operationGuard } from '../../../practiceOperations'
import type { OperationGuard } from '../../../practiceOperations'
import type { PictureParams } from '../../data/catalog'
import type { PaperCopyErrorReason, PreparePaperCopyOutcome } from '../../data/paperCopyModel'

export type PaperCopyFlowState =
  | { step: 'idle' }
  | { step: 'confirm' }
  | { step: 'preparing' }
  | { step: 'error'; reason: PaperCopyErrorReason }

export type PaperCopyFlowDeps = {
  prepare: (isCurrent: OperationGuard) => Promise<PreparePaperCopyOutcome>
  onReady: (params: PictureParams) => void
  onChange?: (state: PaperCopyFlowState) => void
}

/**
 * Grown-up-friendly confirmation and preparation flow for decorating a copy of a paper photo.
 * Canceling at any step invalidates any in-flight check so a cancelled action never opens Draw.
 * A missing (discarded) photo never offers retry.
 */
export function createPaperCopyFlow(deps: PaperCopyFlowDeps) {
  let prepare = deps.prepare
  let onReady = deps.onReady
  let state: PaperCopyFlowState = { step: 'idle' }
  let generation = 0

  function set(next: PaperCopyFlowState) {
    state = next
    deps.onChange?.(next)
  }

  async function runPrepare() {
    const token = ++generation
    const isCurrent = operationGuard(token, () => generation)
    set({ step: 'preparing' })
    let outcome: PreparePaperCopyOutcome
    try {
      outcome = await prepare(isCurrent)
    } catch {
      if (!isCurrent()) return
      set({ step: 'error', reason: 'failed' })
      return
    }
    if (!isCurrent() || outcome.kind === 'canceled') return
    if (outcome.kind === 'ready') {
      set({ step: 'idle' })
      onReady(outcome.params)
      return
    }
    set({ step: 'error', reason: outcome.kind })
  }

  return {
    get current() {
      return state
    },
    attach(handlers: Pick<PaperCopyFlowDeps, 'prepare' | 'onReady'>) {
      prepare = handlers.prepare
      onReady = handlers.onReady
    },
    open() {
      if (state.step !== 'idle') return
      set({ step: 'confirm' })
    },
    confirm() {
      if (state.step !== 'confirm') return Promise.resolve()
      return runPrepare()
    },
    retry() {
      if (state.step !== 'error' || state.reason === 'missing') return Promise.resolve()
      return runPrepare()
    },
    cancel() {
      generation += 1
      if (state.step === 'idle') return
      set({ step: 'idle' })
    },
  }
}

export type PaperCopyFlow = ReturnType<typeof createPaperCopyFlow>
