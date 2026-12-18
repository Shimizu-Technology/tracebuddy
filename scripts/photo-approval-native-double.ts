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
type Approval = {
  binding: Binding; stage: Stage; access?: (result: 'granted' | 'denied' | 'revoked') => void
  /** The prompt took the app away once (exempt), and the app has since come back from it. */
  promptAway?: boolean; promptReturned?: boolean
}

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
  /** Android: the IS_PENDING update (or legacy rename) that makes the copy visible fails. */
  publishFails = false
  /** Android: the permission service throws synchronously (no activity, or another request in progress). */
  promptThrows = false
  /** The surface tag each open was given. */
  surfaces: (number | null)[] = []
  /** Android host activity callbacks: only the live host counts. */
  host = 'main-1'
  /**
   * `splitGate` reproduces 7796ce8's Android gate: consume and record "dispatched" under the lock, release it, then
   * make the entry visible. A Cancel in that window was told "dispatched" though nothing was visible yet.
   */
  holdVisible: ReturnType<typeof deferred<void>> | null = null
  /**
   * Android 9 and earlier (Kotlin publishLegacy): no private copy on shared storage. At the gate the module creates
   * the DCIM file and writes the first bytes under the lock (the handoff), then writes the rest outside it.
   */
  legacy = false
  /** Legacy: the writes after the first chunk, not yet done. */
  holdRest: ReturnType<typeof deferred<void>> | null = null
  /** Legacy: the rest of the write fails; `cleanupFails` also leaves the partial file undeletable. */
  restFails = false
  cleanupFails = false
  /** Files in shared storage (DCIM), complete or partial. Nothing else ever reaches it. */
  shared = new Map<string, 'partial' | 'complete'>()
  /** Android ≤9: what the media scanner answers after a complete write. Only 'indexed' is reported as saved. */
  scan: 'indexed' | 'null' | 'throw' | 'late' = 'indexed'
  /** Android 10+: how the IS_PENDING update goes. 'throw-published': applied, then threw; 'throw-unknown': unknowable. */
  update: 'ok' | 'zero' | 'throw-published' | 'throw-unknown' = 'ok'
  /** Pending MediaStore rows this app still owns, and rows made visible. */
  rows = new Map<string, 'pending' | 'visible'>()
  /** Android: the decision sheet's own window has focus. The watch counts focus loss only after it was focused. */
  windowFocused = true
  watching: { flowId: string; seen: boolean; order: number } | null = null
  /** Android (PhotoGate): flows ended by an interruption, never watched or approved again. */
  ended = new Set<string>()
  /** Android watch calls (kept out of `calls`, which records the approval protocol). */
  watches = 0
  interruptedFlow: string | null = null
  /** PhotoGate's reason for each report: focus, paused, stopped, expired or replaced. */
  reasons: string[] = []
  /**
   * Android: the Save button's own window has focus (whenFocused). True unless a test says the sheet or something
   * else holds it; `focusButtonWindow` is TraceBuddy's window actually regaining focus.
   */
  buttonWindowFocused = true
  /** whenFocused calls, and the one still waiting (a newer call answers the older one false, as the module does). */
  focusWaits = 0
  private focusWait: ((focused: boolean) => void) | null = null
  private listeners = new Set<(flowId: string, reason: string) => void>()
  private count = 0
  constructor(readonly platform: 'ios' | 'android' = 'ios', readonly queuedRevoke = false, readonly splitGate = false) {
    // Only the Kotlin module watches the sheet's window.
    if (platform === 'android') Object.assign(this.api, this.watchApi)
  }

  /** A call naming this approval with a different binding invalidates it, whatever its stage. */
  private valid(id: string, binding: Binding, stage: Stage) {
    const approval = this.approvals.get(id)
    if (!approval) return null
    if (JSON.stringify(approval.binding) !== JSON.stringify(binding)) {
      this.approvals.delete(id)
      approval.access?.('revoked')
      approval.access = undefined
      return null
    }
    return approval.stage === stage ? approval : null
  }
  /** Swift appActive; Kotlin active(): the host resumed and the sheet's window focused. */
  private isActive() { return this.active && (this.platform !== 'android' || this.windowFocused) }
  /** Returns the flow an approval waiting on its own prompt kept, if any. */
  private revokeAll(keepAwaiting: boolean) {
    let kept: string | undefined
    for (const [id, approval] of this.approvals) {
      // The prompt's one interruption is exempt; once the app is back from it, the next one revokes. On Android
      // (PhotoGate) a grant waiting for the return is still within the prompt too.
      const prompting = approval.stage === 'awaitingAccess' || (this.platform === 'android' && approval.stage === 'returning')
      if (keepAwaiting && prompting && !approval.promptReturned) { approval.promptAway = true; kept = approval.binding.flowId; continue }
      this.approvals.delete(id)
      approval.access?.('revoked')
    }
    return kept
  }
  /** Android (PhotoGate): an interruption ends the watched flow, unless its own prompt kept it. */
  private report(kept: string | undefined, seenOnly: boolean, reason: string) {
    const watched = this.watching
    if (this.platform !== 'android' || !watched || watched.flowId === kept || this.ended.has(watched.flowId)) return
    if (seenOnly && !watched.seen) return
    this.ended.add(watched.flowId)
    this.interruptedFlow = watched.flowId
    this.reasons.push(reason)
    for (const listener of this.listeners) listener(watched.flowId, reason)
  }
  /** Android: the watched view left its window (the sheet's Modal dismissed, or the view unmounted). */
  expireWatch() {
    this.windowFocused = false
    this.revokeAll(false)
    this.report(undefined, false, 'expired')
    this.watching = null
  }
  /** Android (PhotoGate): a resume or a focus gain is a return from the prompt. */
  private returned() {
    for (const approval of this.approvals.values()) {
      const prompting = approval.stage === 'awaitingAccess' || approval.stage === 'returning'
      if (prompting && approval.promptAway) approval.promptReturned = true
    }
  }
  /** iOS willResignActive / Android onPause (an observed pause also ends the watched flow there). */
  interrupt() { this.active = false; this.report(this.revokeAll(true), false, 'paused') }
  /** iOS didEnterBackground / Android onStop. */
  leave() { this.active = false; this.revokeAll(false); this.report(undefined, false, 'stopped') }
  /** iOS didBecomeActive / Android onResume. */
  resume() {
    this.active = true
    if (this.platform === 'android') {
      this.returned()
      // Released only once the host is resumed and the sheet's window focused (Kotlin active()).
      if (!this.windowFocused) return
    }
    for (const approval of this.approvals.values()) {
      if (approval.stage === 'awaitingAccess' && approval.promptAway) approval.promptReturned = true
      if (approval.stage !== 'returning') continue
      approval.stage = 'decided'
      const access = approval.access
      approval.access = undefined
      access?.('granted')
    }
  }
  /**
   * Android: the decision sheet's window lost focus (notification shade, another app's dialog, the prompt). After the
   * sheet was focused once, this ends the watched flow, unless that flow is waiting on the module's own prompt.
   */
  blurSurface() {
    this.windowFocused = false
    this.report(this.revokeAll(true), true, 'focus')
  }
  /**
   * Android: the sheet's window loses focus to TraceBuddy's own window as it closes (an ordinary teardown, which the
   * gate reports exactly like a shade), and that window has focus.
   */
  teardownBlur() {
    this.windowFocused = false
    this.report(this.revokeAll(true), true, 'focus')
    this.focusButtonWindow()
  }
  /** Android: the Save button's window has focus again (the sheet gone, or the shade lifted). */
  focusButtonWindow() {
    this.buttonWindowFocused = true
    const wait = this.focusWait
    this.focusWait = null
    wait?.(true)
  }
  /** Android: the decision sheet's window has focus (first shown, or back). */
  focusSurface() {
    this.windowFocused = true
    if (this.watching) this.watching.seen = true
    this.returned()
    if (this.active) this.resume()
  }
  /** Android OnActivityEntersForeground for the React host: a new host replaces the old one. */
  hostResumed(host: string) { this.host = host; this.resume() }
  /** Android onActivityStopped: only the live host's stop revokes. */
  activityStopped(activity: string) { if (activity === this.host) this.leave() }
  answerPrompt(answer: 'authorized' | 'denied') {
    const prompt = this.prompt!
    this.prompt = null
    this.status = answer
    prompt.resolve(answer)
  }

  private watchApi = {
    watch: async (flowId: string, surface: number | null, order: number) => {
      this.watches += 1
      if (surface === null) return false
      // PhotoGate: an older order never replaces a newer watch, and an ended flow is never watched again.
      if (this.watching && order < this.watching.order) return false
      // PhotoGate: ready (true) only once the sheet's window has been seen focused and still is.
      if (this.watching && order === this.watching.order) {
        if (this.watching.flowId !== flowId || this.ended.has(flowId)) return false
        if (this.windowFocused) this.watching.seen = true
        return this.watching.seen && this.windowFocused
      }
      if (this.ended.has(flowId)) return false
      this.watching = { flowId, seen: this.windowFocused, order }
      return this.windowFocused
    },
    whenFocused: (view: number) => {
      this.focusWaits += 1
      const older = this.focusWait
      this.focusWait = null
      older?.(false)
      if (this.buttonWindowFocused) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => { this.focusWait = resolve; void view })
    },
    onInterrupted: (listener: (flowId: string, reason: string) => void) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }

  api: Native = {
    open: async (binding, surface) => {
      this.calls.push('open')
      this.surfaces.push(surface ?? null)
      if (binding.destination !== 'photos' || binding.action !== 'save-picture') return null
      // PhotoGate: only the flow its live watch names, never an ended one, with the sheet's window focused.
      if (this.platform === 'android' && (this.watching?.flowId !== binding.flowId || this.ended.has(binding.flowId) || !this.windowFocused)) return null
      // Swift: never issued while inactive. Kotlin: an observed pause wins (see hostResumed / activityStopped).
      if (!this.active) return null
      if (this.platform === 'android') this.watching!.seen = true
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
      // Both modules: a decision while inactive (or, on Android, unfocused) is refused and spends the approval.
      if (!this.active || (this.platform === 'android' && !this.windowFocused)) { this.approvals.delete(id); return false }
      approval.stage = 'decided'
      return true
    },
    requestAccess: (id, binding) => {
      this.calls.push('requestAccess')
      const approval = this.isActive() ? this.valid(id, binding, 'decided') : null
      if (!approval) { this.approvals.delete(id); return Promise.resolve('revoked' as const) }
      if (this.status === 'authorized') return Promise.resolve('granted' as const)
      if (this.status === 'denied') { this.approvals.delete(id); return Promise.resolve('denied' as const) }
      approval.stage = 'awaitingAccess'
      let settled = 0
      const result = new Promise<'granted' | 'denied' | 'revoked'>((resolve) => { approval.access = (answer) => { settled += 1; assert.equal(settled, 1, 'one answer'); resolve(answer) } })
      if (this.promptThrows) {
        // Kotlin: the synchronous throw takes the promise back under the lock, drops the approval and answers once.
        this.approvals.delete(id)
        const access = approval.access
        approval.access = undefined
        access?.('revoked')
        return result
      }
      this.prompt = deferred()
      void this.prompt.promise.then((answer) => {
        if (this.approvals.get(id) !== approval || approval.stage !== 'awaitingAccess') return
        if (answer !== 'authorized') { this.approvals.delete(id); approval.access?.('denied'); approval.access = undefined; return }
        if (this.isActive()) { approval.stage = 'decided'; approval.access?.('granted'); approval.access = undefined; return }
        approval.stage = 'returning'
      })
      return result
    },
    check: async (id, binding) => {
      this.calls.push('check')
      return this.isActive() && !!this.valid(id, binding, 'decided')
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
        if (!live() || !this.isActive()) return 'revoked'
        if (this.status !== 'authorized') { this.approvals.delete(id); return 'denied' }
        if (this.platform === 'android' && this.splitGate) {
          this.approvals.delete(id)
          this.dispatched.add(id)
          if (this.holdVisible) await this.holdVisible.promise
          if (this.publishFails) return 'failed'
          this.saved.push({ file, binding })
          return 'saved'
        }
        if (this.platform === 'android' && this.legacy) {
          // Under the lock: consume, create the DCIM file and write its first bytes; that is the handoff.
          this.approvals.delete(id)
          if (this.publishFails) return 'failed'
          this.shared.set(file, 'partial')
          this.dispatched.add(id)
          // Outside the lock: the rest. A failure removes the partial file this module created, if it can.
          if (this.holdRest) await this.holdRest.promise
          if (this.restFails) {
            if (this.cleanupFails) return 'uncertain'
            this.shared.delete(file)
            return 'failed'
          }
          this.shared.set(file, 'complete')
          // Complete: never removed. Saved only once the scanner confirms; otherwise uncertain.
          if (this.scan !== 'indexed') return 'uncertain'
          this.saved.push({ file, binding })
          return 'saved'
        }
        if (this.platform === 'android') {
          // One decision under the lock: check, make the entry visible, then record the outcome. Revoke waits for it.
          this.approvals.delete(id)
          this.rows.set(copy, 'pending')
          if (this.publishFails) return 'failed'
          const update = this.update
          if (update === 'zero') return 'failed'
          if (update === 'throw-unknown') { this.dispatched.add(id); this.rows.set(copy, 'visible'); return 'uncertain' }
          // 'ok', or applied then threw: the module asks MediaStore whether the row is still pending.
          this.rows.set(copy, 'visible')
          this.dispatched.add(id)
          this.saved.push({ file, binding })
          return 'saved'
        }
        this.approvals.delete(id)
        this.dispatched.add(id)
        this.saved.push({ file, binding })
        const ok = this.holdPhotos ? await this.holdPhotos.promise : true
        if (!ok) this.saved.pop()
        return ok ? 'saved' : 'failed'
      } finally {
        this.ownedCopies.delete(copy)
        this.pending.delete(copy)
        // Only a row MediaStore confirms is still pending is deleted; a visible or unknown one stays.
        if (this.rows.get(copy) === 'pending') this.rows.delete(copy)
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

let watchOrder = 0
export function setup(options: {
  native?: boolean; item?: Item | null; platform?: 'ios' | 'android'; queuedRevoke?: boolean; splitGate?: boolean
  beforeStart?: (isCurrent: () => boolean) => Promise<boolean>
  admit?: (surface: string | undefined) => boolean
  surface?: () => number | null
  /** Android: the sheet's native view tag the watch is given (null: not mounted yet). */
  sheetTag?: () => number | null
} = {}) {
  const native = new NativeDouble(options.platform ?? 'ios', options.queuedRevoke, options.splitGate)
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
    admit: options.admit,
    surface: options.surface,
    accessPromptBackgrounds: options.platform === 'android',
    random: (() => { let seed = 7; return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) })(),
    onChange: (state) => states.push(state),
    watchSurface: (id) => { void native.api.watch?.(id, options.sheetTag ? options.sheetTag() : 1, ++watchOrder) },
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
  native.api.onInterrupted?.((id) => flow.surfaceInterrupted(id))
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
