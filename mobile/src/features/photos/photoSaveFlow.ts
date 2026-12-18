// The grown-up decision before a picture leaves TraceBuddy for Photos.
//
// A hold (or the accessible activate action) only opens a grown-up question. A right answer only shows the
// decision: the actual picture, where it goes, and that Photos can sync. Only the decision tap asks the native
// TraceBuddyActions module to save, and the module checks a one-use approval bound to this exact picture,
// revision, destination, action, generation and flow before it stages and again when it hands the file to Photos.
// Anything that changes the picture, leaves the screen, cancels or interrupts ends the flow for good.
//
// This file has no React Native imports so the scripts can drive the real flow in Node.

export const photoDestination = 'photos'
export const photoAction = 'save-picture'

export type PhotoItem = { itemId: string; revision: string }
export type PhotoBinding = PhotoItem & {
  destination: typeof photoDestination
  action: typeof photoAction
  generation: number
  flowId: string
}

export type PhotoAccessResult = 'granted' | 'denied' | 'revoked'
export type PhotoSaveResult = 'saved' | 'denied' | 'revoked' | 'failed'

/** The native contract (modules/tracebuddy-actions). Every call checks the binding on the main queue. */
export type PhotoActionsNative = {
  open(binding: PhotoBinding): Promise<string | null>
  decide(id: string, binding: PhotoBinding): Promise<boolean>
  requestAccess(id: string, binding: PhotoBinding): Promise<PhotoAccessResult>
  check(id: string, binding: PhotoBinding): Promise<boolean>
  save(id: string, binding: PhotoBinding, fileUri: string): Promise<PhotoSaveResult>
  revoke(id: string): Promise<void>
}

/**
 * Makes the picture file and hands it to `handOff`, then deletes any temporary file it made, whatever happened.
 * `isCurrent` turns false as soon as the flow ends, so slow staging can stop early.
 */
export type PhotoStage = (isCurrent: () => boolean, handOff: (fileUri: string) => Promise<void>) => Promise<void>

export type GrownUpQuestion = { id: number; text: string; answer: number; choices: number[] }

export type PhotoSaveState =
  | { step: 'idle' }
  | { step: 'unavailable' }
  | { step: 'challenge'; flowId: string; question: GrownUpQuestion; wrong: boolean }
  | { step: 'opening'; flowId: string }
  | { step: 'decide'; flowId: string }
  | { step: 'working'; flowId: string; phase: 'access' | 'preparing' | 'saving' }
  | { step: 'denied' }
  | { step: 'saved' }
  | { step: 'failed' }
  /** The flow stopped by itself (the picture changed, or the app checked and refused). Nothing new was saved. */
  | { step: 'stopped' }
  /** The grown-up cancelled while the copy was already on its way: it may be in Photos. */
  | { step: 'maybe-saved' }

export type PhotoSaveEnd = 'cancel' | 'changed' | 'left' | 'background' | 'inactive'

export type PhotoSaveFlowDeps = {
  native: PhotoActionsNative | null
  /** The picture as it is right now, or null when there is none (the screen moved to another item or closed). */
  currentItem: () => PhotoItem | null
  stage: PhotoStage
  onChange: (state: PhotoSaveState) => void
  random?: () => number
}

const terminal = new Set<PhotoSaveState['step']>(['idle', 'unavailable', 'denied', 'saved', 'failed', 'stopped', 'maybe-saved'])

export function isPhotoSaveBusy(state: PhotoSaveState) {
  return !terminal.has(state.step)
}

export function samePhotoItem(a: PhotoItem | null, b: PhotoItem | null) {
  return !!a && !!b && a.itemId === b.itemId && a.revision === b.revision
}

/** Two-digit addition with four spaced choices. A child can't read or sum it at a glance; a grown-up can. */
export function createGrownUpQuestion(id: number, random: () => number = Math.random): GrownUpQuestion {
  const pick = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  const a = pick(12, 29)
  const b = pick(6, 19)
  const answer = a + b
  const offsets = [-10, -2, 2, 10, 1, -1]
  const wrong: number[] = []
  while (wrong.length < 3) {
    const candidate = answer + offsets[pick(0, offsets.length - 1)]!
    if (!wrong.includes(candidate)) wrong.push(candidate)
  }
  const choices = [answer, ...wrong]
  for (let index = choices.length - 1; index > 0; index -= 1) {
    const other = pick(0, index)
    ;[choices[index], choices[other]] = [choices[other]!, choices[index]!]
  }
  return { id, text: `What is ${a} + ${b}?`, answer, choices }
}

export class PhotoSaveFlow {
  private state: PhotoSaveState = { step: 'idle' }
  private generation = 0
  private flowCount = 0
  private questionCount = 0
  private item: PhotoItem | null = null
  private approval: string | null = null
  private readonly deps: PhotoSaveFlowDeps

  constructor(deps: PhotoSaveFlowDeps) {
    this.deps = deps
  }

  get current() { return this.state }

  private set(state: PhotoSaveState) {
    this.state = state
    this.deps.onChange(state)
  }

  private random() { return this.deps.random ?? Math.random }

  /** The binding for the picture as it is now. A changed picture gives a binding the native module refuses. */
  private binding(flowId: string): PhotoBinding | null {
    const item = this.deps.currentItem()
    if (!item || !samePhotoItem(item, this.item)) return null
    return { itemId: item.itemId, revision: item.revision, destination: photoDestination, action: photoAction, generation: this.generation, flowId }
  }

  private live(generation: number, flowId: string) {
    return () => this.generation === generation && 'flowId' in this.state && this.state.flowId === flowId
  }

  /** Called by the deliberate hold or the accessible activate action. Opens the grown-up question only. */
  start() {
    if (isPhotoSaveBusy(this.state)) return
    if (!this.deps.native) {
      this.set({ step: 'unavailable' })
      return
    }
    const item = this.deps.currentItem()
    if (!item) return
    this.generation += 1
    this.item = { ...item }
    const flowId = `${this.generation}-${++this.flowCount}-${Math.floor(this.random()() * 1e9).toString(36)}`
    this.set({ step: 'challenge', flowId, question: createGrownUpQuestion(++this.questionCount, this.random()), wrong: false })
  }

  /** An answer counts only for the question on screen. A right answer shows the decision; it never saves. */
  async answer(questionId: number, value: number) {
    const state = this.state
    if (state.step !== 'challenge' || state.question.id !== questionId) return
    if (value !== state.question.answer) {
      this.set({ ...state, question: createGrownUpQuestion(++this.questionCount, this.random()), wrong: true })
      return
    }
    const { flowId } = state
    const isLive = this.live(this.generation, flowId)
    const binding = this.binding(flowId)
    if (!binding) return this.end('changed')
    this.set({ step: 'opening', flowId })
    let id: string | null = null
    try {
      id = await this.deps.native!.open(binding)
    } catch {
      id = null
    }
    if (!isLive()) {
      if (id) void this.deps.native!.revoke(id).catch(() => undefined)
      return
    }
    if (!id) return this.finish({ step: 'failed' })
    this.approval = id
    this.set({ step: 'decide', flowId })
  }

  /** The one explicit decision. A second tap, an old screen's tap, or a changed picture does nothing. */
  async decide(flowId: string) {
    const state = this.state
    if (state.step !== 'decide' || state.flowId !== flowId || !this.approval) return
    const native = this.deps.native!
    const id = this.approval
    const isLive = this.live(this.generation, flowId)
    const bound = () => this.binding(flowId)
    this.set({ step: 'working', flowId, phase: 'access' })
    try {
      let binding = bound()
      if (!binding || !await native.decide(id, binding)) return this.stop(isLive)
      if (!isLive()) return
      binding = bound()
      if (!binding) return this.stop(isLive)
      const access = await native.requestAccess(id, binding)
      if (!isLive()) return
      if (access === 'denied') return this.finish({ step: 'denied' })
      if (access !== 'granted') return this.stop(isLive)
      // Check before staging any private export.
      binding = bound()
      if (!binding || !await native.check(id, binding)) return this.stop(isLive)
      if (!isLive()) return
      this.set({ step: 'working', flowId, phase: 'preparing' })
      let result: PhotoSaveResult | null = null
      await this.deps.stage(isLive, async (fileUri) => {
        const final = bound()
        if (!isLive() || !final) return
        this.set({ step: 'working', flowId, phase: 'saving' })
        result = await native.save(id, final, fileUri)
      })
      if (!isLive()) return
      this.approval = null
      if (result === 'saved') return this.finish({ step: 'saved' })
      if (result === 'denied') return this.finish({ step: 'denied' })
      if (result === 'failed') return this.finish({ step: 'failed' })
      return this.stop(isLive)
    } catch {
      if (isLive()) this.finish({ step: 'failed' })
    }
  }

  private stop(isLive: () => boolean) {
    if (isLive()) this.finish({ step: 'stopped' })
  }

  /** Ends the flow and revokes the approval. It only clears; nothing it ends can come back. */
  private finish(state: PhotoSaveState) {
    const id = this.approval
    this.approval = null
    this.item = null
    this.generation += 1
    if (id) void this.deps.native?.revoke(id).catch(() => undefined)
    this.set(state)
  }

  /**
   * Cancel, a changed picture, leaving the screen and interruptions all end the flow. Only the system Photos
   * prompt that this flow asked for may make the app briefly inactive; going to the background always ends it.
   */
  end(reason: PhotoSaveEnd) {
    const state = this.state
    if (reason === 'inactive' && state.step === 'working' && state.phase === 'access') return
    if (!isPhotoSaveBusy(state)) {
      if (state.step !== 'idle' && reason !== 'inactive') this.finish({ step: 'idle' })
      return
    }
    const handedOff = state.step === 'working' && state.phase === 'saving'
    this.finish(reason === 'cancel' && handedOff ? { step: 'maybe-saved' } : { step: 'idle' })
  }

  /** Closes a result message. */
  dismiss() {
    if (!isPhotoSaveBusy(this.state)) this.finish({ step: 'idle' })
  }
}
