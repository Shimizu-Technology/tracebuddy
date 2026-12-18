// The grown-up decision before a picture leaves TraceBuddy for Photos.
//
// A hold (or the accessible activate action) only opens a grown-up question. A right answer only shows the
// decision: the actual picture, where it goes, and that a photo library can sync. The Save button there works only
// once that same picture has fully loaded. Only the decision tap asks the native TraceBuddyActions module to save,
// and the module checks a one-use approval bound to this exact picture, revision, destination, action, generation
// and flow before it stages and again at its final gate, where it consumes the approval and calls Photos with
// nothing in between. Revoking is synchronous and serialized with that gate, so Cancel either wins (nothing is
// written) or reports that Photos was already called. Anything that changes the picture, leaves the screen,
// cancels or interrupts ends the flow for good, and its cleanups run at once.
//
// This file has no React Native imports so the scripts can drive the real flow in Node.

export const photoDestination = 'photos'
export const photoAction = 'save-picture'

/**
 * The picture as the screen sees it. `revision` must change with anything the exported picture shows (see
 * exportRevision). `snapshot` is the exact content the approval covers; the stage step exports that, never newer state.
 * `content`, when given, is that snapshot's exact serialized form: two items are the same picture only if it matches,
 * so a fingerprint collision in `revision` can never pass for the approved picture.
 */
export type PhotoItem = { itemId: string; revision: string; snapshot?: unknown; content?: string }
export type PhotoBinding = { itemId: string; revision: string } & {
  destination: typeof photoDestination
  action: typeof photoAction
  generation: number
  flowId: string
}

export type PhotoAccessResult = 'granted' | 'denied' | 'revoked'
/** uncertain: the picture was handed to the system, but whether it is in Photos can't be told (Android). */
export type PhotoSaveResult = 'saved' | 'denied' | 'revoked' | 'failed' | 'uncertain'
/** revoked: Cancel won and nothing will be written. dispatched: Photos was already called. unknown: no such approval. */
export type PhotoRevokeResult = 'revoked' | 'dispatched' | 'unknown'

/** The native contract (modules/tracebuddy-actions). */
export type PhotoActionsNative = {
  /** `surface` names the decision sheet's native view, so Android can watch that window's focus. */
  open(binding: PhotoBinding, surface: number | null): Promise<string | null>
  decide(id: string, binding: PhotoBinding): Promise<boolean>
  requestAccess(id: string, binding: PhotoBinding): Promise<PhotoAccessResult>
  check(id: string, binding: PhotoBinding): Promise<boolean>
  /** `source`: a file in the app's own internal storage, or (Android) the capture itself as a data: URI. */
  save(id: string, binding: PhotoBinding, source: string): Promise<PhotoSaveResult>
  /** Synchronous: recorded at the native entry before it returns, under the same lock as the final gate. */
  revoke(id: string): PhotoRevokeResult
  /**
   * Android: watch the sheet's own window for this flow. Once that window has had focus, losing it (the notification
   * shade, another app's dialog) ends the flow, except for the module's own permission prompt for this flow. `order`
   * increases with each flow, so a late call for an older one changes nothing. True once watched and ready: the
   * window has been seen focused and still is. False while the view isn't mounted or focused yet (ask again), or for
   * an older or ended flow; without an accepted watch, open refuses.
   */
  watch?(flowId: string, surface: number | null, order: number): Promise<boolean>
  /**
   * Android: the watched flow was interrupted, once, with the reason: 'focus', 'paused', 'stopped', 'replaced', or
   * 'expired' (the view left its window, which is also how the sheet's normal dismissal looks). Returns the unsubscribe.
   */
  onInterrupted?(listener: (flowId: string, reason: string) => void): () => void
  /**
   * Android: true once the window of the view `view` (the Save button) has focus, at once if it has now. A newer call
   * answers an older one false. Android has no Modal onDismiss, so this, not a frame, says focus can go back.
   */
  whenFocused?(view: number): Promise<boolean>
}

export type PhotoStageContext = {
  /** The approved item, including its snapshot. Export exactly this. */
  item: PhotoItem
  /** False as soon as the flow ends, so slow staging can stop early. */
  isCurrent: () => boolean
  /** Runs `cleanup` the moment the flow ends (cancel, leave, change, interruption), or at once if it already has. */
  onEnd: (cleanup: () => void) => void
  handOff: (fileUri: string) => Promise<void>
}
/** Makes the picture file and hands it to `handOff`, then deletes any temporary file it made, whatever happened. */
export type PhotoStage = (context: PhotoStageContext) => Promise<void>

export type GrownUpQuestion = { id: number; text: string; answer: number; choices: number[] }
export type PhotoPreview = 'loading' | 'ready' | 'failed'

export type PhotoSaveState =
  | { step: 'idle' }
  | { step: 'unavailable' }
  /** Reserved while the drawing settles and saves, before the question. Cancel ends it. */
  | { step: 'preparing'; flowId: string }
  /** `watched`: Android watches the sheet's window and it has had focus. Until then no answer counts. */
  | { step: 'challenge'; flowId: string; question: GrownUpQuestion; wrong: boolean; watched: boolean }
  | { step: 'opening'; flowId: string }
  | { step: 'decide'; flowId: string; preview: PhotoPreview }
  | { step: 'working'; flowId: string; phase: 'access' | 'preparing' | 'saving' }
  | { step: 'denied' }
  | { step: 'saved' }
  | { step: 'failed' }
  /** The flow stopped by itself (the picture changed, or the app checked and refused). Nothing new was saved. */
  | { step: 'stopped' }
  /** Photos was already called and the result can't be known (a Cancel after it, or an unclear system answer). */
  | { step: 'maybe-saved' }

export type PhotoSaveEnd = 'cancel' | 'changed' | 'left' | 'background' | 'inactive' | 'interrupted'

export type PhotoSaveFlowDeps = {
  native: PhotoActionsNative | null
  /** The picture as it is right now, or null when there is none (the screen moved to another item or closed). */
  currentItem: () => PhotoItem | null
  stage: PhotoStage
  onChange: (state: PhotoSaveState) => void
  /**
   * Runs after the hold, inside a reserved flow, before the question (for example to settle and save the drawing).
   * False stops. A result that arrives after the flow ended is ignored.
   */
  beforeStart?: (isCurrent: () => boolean) => Promise<boolean>
  /**
   * Checked at entry, so a delayed hold or accessible activation counts only on the focused route, while the app is
   * active, on the surface that is showing now and while its button is enabled.
   */
  admit?: (surface: string | undefined) => boolean
  /** The decision sheet's native view tag, if it has one. */
  surface?: () => number | null
  /**
   * Called as a flow opens its sheet, so the native module can watch that sheet's window (Android). With
   * `awaitsWatch`, the question can't be answered until surfaceWatched reports that watch ready.
   */
  watchSurface?: (flowId: string) => void
  awaitsWatch?: boolean
  /** Android pauses the app (AppState background) for the system permission prompt; iOS makes it inactive. */
  accessPromptBackgrounds?: boolean
  random?: () => number
}

const terminal = new Set<PhotoSaveState['step']>(['idle', 'unavailable', 'denied', 'saved', 'failed', 'stopped', 'maybe-saved'])

export function isPhotoSaveBusy(state: PhotoSaveState) {
  return !terminal.has(state.step)
}

export function samePhotoItem(a: PhotoItem | null, b: PhotoItem | null) {
  if (!a || !b || a.itemId !== b.itemId || a.revision !== b.revision) return false
  return a.content === undefined || b.content === undefined || a.content === b.content
}

/** FNV-1a over a string, as 8 hex digits. Too short on its own for identity; see contentFingerprint. */
export function contentHash(text: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** A 53-bit mix of a string (cyrb53), seeded. */
function mix53(text: string, seed: number) {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/**
 * A fingerprint for the revision string the native gate compares: the length plus two independently seeded 53-bit
 * mixes. Exact identity is still checked in JavaScript (PhotoItem.content); this only keeps the string short.
 */
export function contentFingerprint(text: string) {
  return `${text.length.toString(36)}-${mix53(text, 1)}-${mix53(text, 2)}`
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
  private reservedItemId: string | null = null
  private approval: string | null = null
  private watchedFlow: string | null = null
  /**
   * The picture that may be in Photos after a flow ended while this screen wasn't showing it (another route covered
   * it, or the item changed) once something was handed over: shown as maybe-saved when the screen comes back to that
   * same item. `flowId` lets that flow's late save result clear it when nothing remained.
   */
  private handedOver: { itemId: string; flowId: string } | null = null
  /**
   * The maybe-saved notice on screen now: its drawing and flow. Hidden by the background, a covering route or another
   * drawing, it moves to handedOver and shows again on return to that drawing. Only the grown-up closing it, a new
   * flow, or that flow's late result saying nothing remains takes it back.
   */
  private shown: { itemId: string; flowId: string } | null = null
  private cleanups: (() => void)[] = []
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

  /** The binding for the picture as it is now. A changed picture gives none, and the native module refuses. */
  private binding(flowId: string): PhotoBinding | null {
    const item = this.deps.currentItem()
    if (!item || !samePhotoItem(item, this.item)) return null
    return { itemId: item.itemId, revision: item.revision, destination: photoDestination, action: photoAction, generation: this.generation, flowId }
  }

  private live(generation: number, flowId: string) {
    return () => this.generation === generation && 'flowId' in this.state && this.state.flowId === flowId
  }

  /**
   * Called by the deliberate hold or the accessible activate action of the button on `surface`. Opens the grown-up
   * question only, and only if that surface is admitted right now (see PhotoSaveFlowDeps.admit).
   */
  start(surface?: string) {
    if (isPhotoSaveBusy(this.state)) return
    if (this.deps.admit && !this.deps.admit(surface)) return
    if (!this.deps.native) {
      this.set({ step: 'unavailable' })
      return
    }
    const item = this.deps.currentItem()
    if (!item) return
    this.handedOver = null
    this.shown = null
    this.generation += 1
    const flowId = `${this.generation}-${++this.flowCount}-${Math.floor(this.random()() * 1e9).toString(36)}`
    const beforeStart = this.deps.beforeStart
    if (!beforeStart) {
      this.openChallenge(flowId, item.itemId)
      if (this.isFlow(flowId)) this.deps.watchSurface?.(flowId)
      return
    }
    // Reserve the flow first, so Cancel, leaving or a change can end it while the drawing settles.
    this.reservedItemId = item.itemId
    this.set({ step: 'preparing', flowId })
    this.deps.watchSurface?.(flowId)
    const isLive = this.live(this.generation, flowId)
    let ready: Promise<boolean>
    try { ready = beforeStart(isLive) } catch { ready = Promise.resolve(false) }
    void ready.then((ok) => {
      if (!isLive()) return
      if (!ok) return this.finish({ step: 'idle' })
      this.openChallenge(flowId, item.itemId)
    }, () => { if (isLive()) this.finish({ step: 'failed' }) })
  }

  private isFlow(flowId: string) {
    return 'flowId' in this.state && this.state.flowId === flowId
  }

  /** This flow is the one in progress. */
  owns(flowId: string) {
    return this.isFlow(flowId)
  }

  /** Android: this flow's sheet is watched and has had focus, so its question may be answered. */
  surfaceWatched(flowId: string) {
    if (!this.isFlow(flowId)) return
    this.watchedFlow = flowId
    const state = this.state
    if (state.step === 'challenge' && !state.watched) this.set({ ...state, watched: true })
  }

  /** Android: the sheet couldn't be watched. Nothing can be approved, so the flow stops. */
  surfaceUnwatched(flowId: string) {
    if (this.isFlow(flowId)) this.finish({ step: 'stopped' })
  }

  /**
   * The screen is back (the app active again, or the route focused again) on `item`. If an interrupted flow had
   * already handed this same picture over, say that it may be in Photos. Never for another drawing, and never while
   * anything else shows.
   */
  returned() {
    const pending = this.handedOver
    if (!pending || this.state.step !== 'idle') return
    if (this.deps.currentItem()?.itemId !== pending.itemId) return
    this.handedOver = null
    this.shown = pending
    this.set({ step: 'maybe-saved' })
  }

  /** Whether ending for `reason` now would leave the flow running: only its own Photos prompt does. */
  survives(reason: PhotoSaveEnd) {
    const state = this.state
    const promptInterruption = reason === 'inactive' || (reason === 'background' && !!this.deps.accessPromptBackgrounds)
    return promptInterruption && state.step === 'working' && state.phase === 'access'
  }

  /**
   * Android: the sheet's window lost focus to something else (the notification shade over the question or the
   * decision). Ends that flow, so its question and any answer still on the way count for nothing.
   */
  surfaceInterrupted(flowId: string) {
    if (this.isFlow(flowId)) this.end('interrupted')
  }

  private openChallenge(flowId: string, itemId: string) {
    const item = this.deps.currentItem()
    this.reservedItemId = null
    if (!item || item.itemId !== itemId) return this.finish({ step: 'stopped' })
    this.item = { ...item }
    const watched = !this.deps.awaitsWatch || this.watchedFlow === flowId
    this.set({ step: 'challenge', flowId, question: createGrownUpQuestion(++this.questionCount, this.random()), wrong: false, watched })
  }

  /**
   * The picture on screen changed. While the flow is reserved, the same drawing may get a new revision from
   * settling its last stroke; anything else ends the flow.
   */
  itemChanged(next: PhotoItem | null) {
    if (this.state.step === 'preparing' && next && next.itemId === this.reservedItemId) return
    this.end('changed')
  }

  /** An answer counts only for the question on screen. A right answer shows the decision; it never saves. */
  async answer(questionId: number, value: number) {
    const state = this.state
    if (state.step !== 'challenge' || state.question.id !== questionId || !state.watched) return
    if (value !== state.question.answer) {
      this.set({ ...state, question: createGrownUpQuestion(++this.questionCount, this.random()), wrong: true })
      return
    }
    const { flowId } = state
    const isLive = this.live(this.generation, flowId)
    const binding = this.binding(flowId)
    if (!binding) return this.end('changed')
    this.set({ step: 'opening', flowId })
    let id: string | null
    try {
      id = await this.deps.native!.open(binding, this.deps.surface?.() ?? null)
    } catch {
      id = null
    }
    if (!isLive()) {
      if (id) this.revokeQuietly(id)
      return
    }
    if (!id) return this.finish({ step: 'failed' })
    this.approval = id
    this.set({ step: 'decide', flowId, preview: 'loading' })
  }

  /** The decision preview finished loading. Only the same flow and the same picture count. */
  previewReady(flowId: string, revision: string) {
    const state = this.state
    if (state.step !== 'decide' || state.flowId !== flowId || state.preview !== 'loading') return
    if (!this.item || this.item.revision !== revision || !this.binding(flowId)) return
    this.set({ ...state, preview: 'ready' })
  }

  /** The decision preview couldn't load: no Save, Cancel stays. */
  previewFailed(flowId: string) {
    const state = this.state
    if (state.step !== 'decide' || state.flowId !== flowId || state.preview === 'failed') return
    this.set({ ...state, preview: 'failed' })
  }

  /** The one explicit decision. A second tap, an old screen's tap, an unloaded preview or a change does nothing. */
  async decide(flowId: string) {
    const state = this.state
    if (state.step !== 'decide' || state.flowId !== flowId || state.preview !== 'ready' || !this.approval) return
    const native = this.deps.native!
    const id = this.approval
    const approved = this.item!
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
      await this.deps.stage({
        item: approved,
        isCurrent: isLive,
        onEnd: (cleanup) => { if (isLive()) this.cleanups.push(cleanup); else cleanup() },
        handOff: async (fileUri) => {
          const final = bound()
          if (!isLive() || !final) return
          this.set({ step: 'working', flowId, phase: 'saving' })
          result = await native.save(id, final, fileUri)
        },
      })
      if (!isLive()) {
        // Ended while saving. A result that says nothing remains takes back the interrupted flow's notice.
        const late = result as PhotoSaveResult | null
        if (late && late !== 'saved' && late !== 'uncertain') {
          if (this.handedOver?.flowId === flowId) this.handedOver = null
          if (this.shown?.flowId === flowId) this.shown = null
        }
        return
      }
      if (result === 'saved') { this.approval = null; return this.finish({ step: 'saved' }) }
      if (result === 'denied') return this.finish({ step: 'denied' })
      if (result === 'failed') return this.finish({ step: 'failed' })
      // Handed to the system, outcome unknown: the grown-up checks Photos.
      if (result === 'uncertain') { this.approval = null; return this.finish({ step: 'maybe-saved' }, undefined, { itemId: approved.itemId, flowId }) }
      return this.stop(isLive)
    } catch {
      if (isLive()) this.finish({ step: 'failed' })
    }
  }

  private stop(isLive: () => boolean) {
    if (isLive()) this.finish({ step: 'stopped' })
  }

  private revokeQuietly(id: string): PhotoRevokeResult | null {
    try {
      return this.deps.native?.revoke(id) ?? null
    } catch {
      return null
    }
  }

  /**
   * Ends the flow, revokes the approval and runs its cleanups. It only clears; nothing it ends can come back. A
   * maybe-saved `state` names its drawing and flow in `notice`.
   */
  private finish(state: PhotoSaveState, revoked?: PhotoRevokeResult | null, notice?: { itemId: string; flowId: string }) {
    const id = this.approval
    this.approval = null
    this.item = null
    this.reservedItemId = null
    this.generation += 1
    if (id && revoked === undefined) this.revokeQuietly(id)
    const cleanups = this.cleanups
    this.cleanups = []
    for (const cleanup of cleanups) {
      try { cleanup() } catch { /* every cleanup still runs */ }
    }
    this.shown = state.step === 'maybe-saved' ? notice ?? null : null
    this.set(state)
  }

  /**
   * Cancel, a changed picture, leaving the screen and interruptions all end the flow. Only the system Photos prompt
   * may interrupt the access step (inactive on iOS, a pause on Android); the native module keeps only the approval
   * that is waiting on its own prompt and refuses to save while the app isn't active.
   */
  end(reason: PhotoSaveEnd) {
    const state = this.state
    if (this.survives(reason)) return
    if (!isPhotoSaveBusy(state)) {
      if (state.step === 'idle' || reason === 'inactive') return
      // A maybe-saved notice the grown-up didn't close waits for this same drawing to show again.
      if (state.step === 'maybe-saved' && reason !== 'cancel' && this.shown) this.handedOver = this.shown
      this.finish({ step: 'idle' })
      return
    }
    const id = this.approval
    const revoked = id ? this.revokeQuietly(id) : null
    // Native says whether Cancel won. If it can't say, a copy already handed over may be in Photos.
    const dispatched = revoked === 'dispatched' || (revoked === null && state.step === 'working' && state.phase === 'saving')
    // The screen still shows this picture after the shade, another app or the background: say so now, so it is there
    // on return. A covering route or another item can't show it now: keep it for this same item.
    const inPlace = reason === 'cancel' || reason === 'interrupted' || reason === 'background' || reason === 'inactive'
    const itemId = this.item?.itemId
    const notice = itemId && 'flowId' in state ? { itemId, flowId: state.flowId } : undefined
    if (dispatched && !inPlace && notice) this.handedOver = notice
    this.finish(inPlace && dispatched ? { step: 'maybe-saved' } : { step: 'idle' }, revoked, notice)
  }

  /** Closes a result message. */
  dismiss() {
    if (!isPhotoSaveBusy(this.state)) this.finish({ step: 'idle' })
  }
}
