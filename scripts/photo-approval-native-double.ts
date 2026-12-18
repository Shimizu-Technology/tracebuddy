// #103: synthetic native fixtures for photo-approval-check.ts. The double follows the TraceBuddyActions gates
// (ios/TraceBuddyActionsModule.swift and android/.../TraceBuddyActionsModule.kt), and setup() drives the production
// PhotoSaveFlow against it.
import assert from 'node:assert/strict'

// The production flow against a synthetic native double that follows TraceBuddyActionsModule.swift.

// Its native calls resolve only when the test delivers them, so each test fixes the real event order: a final block
// queued but not yet run, a Cancel in between, a prompt answer before or after the app is active again.

import { PhotoSaveFlow } from '../mobile/src/features/photos/photoSaveFlow.ts'
export type Flow = InstanceType<typeof PhotoSaveFlow>
type State = Flow['current']
type Native = NonNullable<ConstructorParameters<typeof PhotoSaveFlow>[0]['native']>
type Binding = Parameters<Native['open']>[0]
export type Item = { itemId: string; revision: string; snapshot?: unknown }

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
export const tick = async (times = 8) => { for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

type Stage = 'issued' | 'decided' | 'awaitingAccess' | 'returning' | 'publishing'
type Approval = { binding: Binding; stage: Stage; access?: (result: 'granted' | 'denied' | 'revoked') => void }

/**
 * Follows TraceBuddyActionsModule.swift (platform 'ios') and TraceBuddyActionsModule.kt (platform 'android'): state
 * under one lock (here: synchronous JS), synchronous revoke, final gate = consume + dispatch with nothing between.
 * `queuedRevoke` reproduces the earlier draft, where revoke was an AsyncFunction that ran later on the main queue.
 */
export class NativeDouble {
  approvals = new Map<string, Approval>()
  dispatched = new Set<string>()
  status: 'authorized' | 'notDetermined' | 'denied' = 'authorized'
  active = true
  saved: { file: string; binding: Binding }[] = []
  copies = 0
  ownedCopies = new Set<string>()
  pending = new Set<string>()
  calls: string[] = []
  revokes: string[] = []
  prompt: ReturnType<typeof deferred<'authorized' | 'denied'>> | null = null
  /** The staging block, queued on the prepare queue / executor, not yet run. */
  holdQueue: ReturnType<typeof deferred<void>> | null = null
  /** The final block, queued on the main queue after the copy, not yet delivered. */
  holdFinal: ReturnType<typeof deferred<void>> | null = null
  holdPhotos: ReturnType<typeof deferred<boolean>> | null = null
  private count = 0
  constructor(readonly platform: 'ios' | 'android' = 'ios', readonly queuedRevoke = false) {}

  private valid(id: string, binding: Binding, stage: Stage) {
    const approval = this.approvals.get(id)
    return approval && approval.stage === stage && JSON.stringify(approval.binding) === JSON.stringify(binding) ? approval : null
  }
  private revokeAll(keepAwaiting: boolean) {
    for (const [id, approval] of this.approvals) {
      if (keepAwaiting && approval.stage === 'awaitingAccess') continue
      this.approvals.delete(id)
      approval.access?.('revoked')
    }
  }
  /** iOS willResignActive / Android onPause. */
  interrupt() { this.active = false; this.revokeAll(true) }
  /** iOS didEnterBackground / Android onStop. */
  leave() { this.active = false; this.revokeAll(false) }
  /** iOS didBecomeActive / Android onResume. */
  resume() {
    this.active = true
    for (const approval of this.approvals.values()) {
      if (approval.stage !== 'returning') continue
      approval.stage = 'decided'
      const access = approval.access
      approval.access = undefined
      access?.('granted')
    }
  }
  answerPrompt(answer: 'authorized' | 'denied') {
    const prompt = this.prompt!
    this.prompt = null
    this.status = answer
    prompt.resolve(answer)
  }

  api: Native = {
    open: async (binding) => {
      this.calls.push('open')
      if (binding.destination !== 'photos' || binding.action !== 'save-picture') return null
      this.revokeAll(false)
      this.dispatched.clear()
      const id = `approval-${++this.count}`
      this.approvals.set(id, { binding: { ...binding }, stage: 'issued' })
      return id
    },
    decide: async (id, binding) => {
      this.calls.push('decide')
      const approval = this.valid(id, binding, 'issued')
      if (!approval) return false
      approval.stage = 'decided'
      return true
    },
    requestAccess: (id, binding) => {
      this.calls.push('requestAccess')
      const approval = this.active ? this.valid(id, binding, 'decided') : null
      if (!approval) { this.approvals.delete(id); return Promise.resolve('revoked' as const) }
      if (this.status === 'authorized') return Promise.resolve('granted' as const)
      if (this.status === 'denied') { this.approvals.delete(id); return Promise.resolve('denied' as const) }
      approval.stage = 'awaitingAccess'
      const result = new Promise<'granted' | 'denied' | 'revoked'>((resolve) => { approval.access = resolve })
      this.prompt = deferred()
      void this.prompt.promise.then((answer) => {
        if (this.approvals.get(id) !== approval || approval.stage !== 'awaitingAccess') return
        if (answer !== 'authorized') { this.approvals.delete(id); approval.access?.('denied'); approval.access = undefined; return }
        if (this.active) { approval.stage = 'decided'; approval.access?.('granted'); approval.access = undefined; return }
        approval.stage = 'returning'
      })
      return result
    },
    check: async (id, binding) => {
      this.calls.push('check')
      return this.active && !!this.valid(id, binding, 'decided')
    },
    save: async (id, binding, file) => {
      this.calls.push('save')
      const approval = this.valid(id, binding, 'decided')
      if (!approval) return 'revoked'
      if (this.platform === 'android') approval.stage = 'publishing'
      const live = () => this.approvals.get(id) === approval
      if (this.holdQueue) await this.holdQueue.promise
      // The queued staging block checks revocation before any copy exists.
      if (!live()) return 'revoked'
      const copy = this.platform === 'android' ? `pending:${file}` : `owned:${file}`
      this.copies += 1
      ;(this.platform === 'android' ? this.pending : this.ownedCopies).add(copy)
      try {
        if (this.holdFinal) await this.holdFinal.promise
        // Final gate: under the lock revoke also takes. Consume and dispatch with nothing in between.
        if (!live() || !this.active) return 'revoked'
        if (this.status !== 'authorized') { this.approvals.delete(id); return 'denied' }
        this.approvals.delete(id)
        this.dispatched.add(id)
        this.saved.push({ file, binding })
        const ok = this.holdPhotos ? await this.holdPhotos.promise : true
        if (!ok) this.saved.pop()
        return ok ? 'saved' : 'failed'
      } finally {
        this.ownedCopies.delete(copy)
        this.pending.delete(copy)
      }
    },
    revoke: (id) => {
      this.calls.push('revoke')
      if (this.queuedRevoke) {
        // The earlier draft: the removal waited its turn on the main queue, after an already-queued final block.
        void (this.holdFinal?.promise ?? Promise.resolve()).then(() => setImmediate(() => this.approvals.delete(id)))
        this.revokes.push('unknown')
        return 'unknown'
      }
      const approval = this.approvals.get(id)
      let result: 'revoked' | 'dispatched' | 'unknown'
      if (approval) {
        this.approvals.delete(id)
        approval.access?.('revoked')
        result = 'revoked'
      } else result = this.dispatched.has(id) ? 'dispatched' : 'unknown'
      this.revokes.push(result)
      return result
    },
  }
}

export function setup(options: { native?: boolean; item?: Item | null; platform?: 'ios' | 'android'; queuedRevoke?: boolean; beforeStart?: (isCurrent: () => boolean) => Promise<boolean> } = {}) {
  const native = new NativeDouble(options.platform ?? 'ios', options.queuedRevoke)
  const temps = new Set<string>()
  const staged: { file: string; item: Item }[] = []
  const cleaned: string[] = []
  let item: Item | null = options.item === undefined ? { itemId: 'drawing-a', revision: 'r1', snapshot: 'contents-a1' } : options.item
  let holdStage: ReturnType<typeof deferred<void>> | null = null
  let tempCount = 0
  const states: State[] = []
  const flow = new PhotoSaveFlow({
    native: options.native === false ? null : native.api,
    currentItem: () => item,
    beforeStart: options.beforeStart,
    accessPromptBackgrounds: options.platform === 'android',
    random: (() => { let seed = 7; return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) })(),
    onChange: (state) => states.push(state),
    stage: async ({ item: approved, isCurrent, onEnd, handOff }) => {
      const file = `tmp-${++tempCount}.png`
      temps.add(file)
      staged.push({ file, item: approved })
      onEnd(() => cleaned.push(file))
      try {
        if (holdStage) await holdStage.promise
        if (!isCurrent()) return
        await handOff(file)
      } finally {
        temps.delete(file)
      }
    },
  })
  const answerRight = async () => {
    const state = flow.current
    assert.equal(state.step, 'challenge')
    if (state.step !== 'challenge') throw new Error('not in challenge')
    await flow.answer(state.question.id, state.question.answer)
  }
  const flowId = () => ('flowId' in flow.current ? flow.current.flowId : '')
  /** The decision preview of the picture on screen finished loading. */
  const previewLoads = () => flow.previewReady(flowId(), item!.revision)
  /** Hold, right answer, preview loaded: the decision is ready to tap. */
  const toDecision = async () => {
    flow.start()
    await tick()
    await answerRight()
    previewLoads()
    assert.equal(flow.current.step, 'decide')
  }
  return {
    native, flow, temps, staged, cleaned, states, answerRight, flowId, previewLoads, toDecision,
    setItem: (next: Item | null) => { item = next; flow.itemChanged(next) },
    /** Changes the picture without telling the flow, as if a screen missed it. */
    setItemSilently: (next: Item | null) => { item = next },
    holdStage: () => { holdStage = deferred(); return holdStage },
  }
}
