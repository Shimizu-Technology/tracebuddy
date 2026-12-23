import { createGrownUpQuestion } from '../../../../shared/approvalItem'
import type { GrownUpQuestion } from '../../../../shared/approvalItem'
import { previewFailed, shownPreview } from './paperReviewContract'
import type { PaperViewReport } from './paperReviewContract'
import { changeCutoutRegion, freshCutoutTouchUp, undoCutoutRegion } from './cutoutTouchUpModel'
import type { CutoutEdit, CutoutTouchUp } from './cutoutTouchUpModel'

// A grown-up photographs a paper drawing and checks a page-only crop before anything of it can reach the reef (#128).
// A private trial behind EXPO_PUBLIC_REEF_PAPER. This file has no React Native imports so the scripts can drive it.
//
// One request is one uninterrupted import. A deliberate hold (or the accessible activate action) opens the grown-up
// question, and only the right answer asks the native camera package for a request: an unguessable ID that names the
// photo, which stays in native memory. JavaScript holds only that ID, the crop corners, revisions and approvals.
//
// - The crop confirmation is a second, separate decision: a hold of at least `paperHoldMs` on the page-only preview
//   with its magnified edges. The accessible activation (VoiceOver's double-tap, the actions rotor) can't approve on
//   its own, since anyone can make one: it asks the grown-up question again, for that same crop and preview, and
//   only the right answer confirms. A tap never confirms anything, and nothing can be confirmed unless native code
//   reports that the page and all four edges are drawn from one preview version of that exact crop, and the
//   confirmation names that version. Drawn means each part's view is mounted in the active window at a non-zero
//   size. It doesn't mean the part is scrolled into view: the review scrolls.
// - Moving a corner makes a new crop revision and clears both approvals (the crop's and, from #129, the result's).
// - Retake, a source change, cancel, finishing, backgrounding or an interruption ends the request. Native code erases
//   the photo and every preview of it, and starting again needs a fresh question.
// - The only interruption a request survives is the camera permission prompt it asked for itself, and only once.
// - Every answer from native code is checked against the request and the operation that asked for it, so a late
//   answer (a photo, a permission choice, a confirmation) for anything that has since changed does nothing.

export type Point = { x: number; y: number }
/** Top left, top right, bottom right, bottom left, from 0 to 1 across and down the photo as it is shown. */
export type Quad = readonly [Point, Point, Point, Point]
export type PaperSource = 'camera' | 'synthetic' | 'existing'
/** What the confirm control saw. Only a long enough hold or the accessible activate action counts. */
/**
 * `session`: for the crop's hold, the `armed` number the hold started under. A hold that began before the preview last
 * stopped qualifying belongs to an earlier session and confirms nothing.
 */
export type PaperGesture = { kind: 'tap' } | { kind: 'hold'; heldMs: number; session?: number } | { kind: 'accessibility' }
export type PaperEnd = 'canceled' | 'denied' | 'interrupted' | 'background' | 'source' | 'failed' | 'done' | 'left'
export type PaperFrame = { width: number; height: number }
export type PaperCrop = { revision: number; quad: Quad }
/** `crop`: the crop revision a grown-up confirmed. `result`: the postcard or cutout revision confirmed (#129). */
export type PaperApprovals = { crop: number | null; result: string | null }
export type CameraProblem = 'none' | 'failed'
export type CameraEvent = 'starting' | 'live' | 'none' | 'failed' | 'blocked' | 'interrupted' | 'denied'

export type PaperResult = 'postcard' | 'cutout'
export type CutoutSensitivity = 0 | 1 | 2

type Request = { requestId: string; source: PaperSource }
export type Recheck = { question: GrownUpQuestion; wrong: boolean; revision: number; preview: string }
type ShadowReview = { preview: string; status: 'checking' | 'clear' | 'prompt' | 'used' }
type Photo = Request & { frame: PaperFrame; crop: PaperCrop; approvals: PaperApprovals }

export type PaperReviewState =
  | { step: 'closed' }
  /** The flag is on but this build or device has no native review (Android, older builds, web). */
  | { step: 'unavailable' }
  /** `after`: why this is a second question, for its words. */
  | { step: 'check'; question: GrownUpQuestion; wrong: boolean; source: PaperSource; after: 'retake' | 'source' | null }
  | { step: 'opening'; source: PaperSource }
  /** The camera permission prompt this request asked for. `away`: the prompt's one interruption. */
  | (Request & { step: 'permission'; away: 'no' | 'away' | 'returned' })
  /** `missed`: the last shot didn't work (nothing was kept), so say so beside Take photo. */
  | (Request & { step: 'camera'; live: boolean; capturing: boolean; missed: boolean; problem: CameraProblem | null })
  | (Photo & { step: 'crop' })
  /**
   * `reports`: the latest report from each part for this crop. `preview`: the version the page and all four edges draw
   * now, or null whenever they don't all agree. `failed`: the page couldn't be made. `recheck`: the grown-up question
   * an accessible activation asked, bound to the crop revision and preview version it was asked for. `armed`: a new
   * number each time `preview` becomes available, so a hold that spans a moment without it can't confirm.
   */
  | (Photo & { step: 'review'; confirming: boolean; reports: readonly PaperViewReport[]; preview: string | null; failed: boolean; recheck: Recheck | null; armed: number; shadow: ShadowReview | null })
  /** The crop is confirmed. #129 continues from here with the postcard or cutout and its own final confirmation. */
  | (Photo & { step: 'approved'; cropPreview: string; shown: boolean; armed: number; selected: boolean;
      result: PaperResult | null; resultRevision: number; resultPreview: string | null; sensitivity: CutoutSensitivity;
      resultIssue: 'empty' | 'failed' | 'excessive' | null; resultEditable: boolean; touchUp: CutoutTouchUp;
      recheck: Recheck | null; saving: boolean; failed: false | 'failed' | 'full' | KeptReef })
  | { step: 'ended'; reason: PaperEnd }

export type PaperAccess = 'granted' | 'denied' | 'revoked'
export type PaperCapture = PaperFrame & { requestId: string }

/** The native camera package (modules/tracebuddy-ar, TraceBuddyPaperReview). Only IDs, numbers and answers cross. */
export type PaperReviewPort = {
  /** A new request bound to this source, or null (the app isn't active). Any earlier request ends first. */
  begin(source: PaperSource): Promise<string | null>
  /** Ends the request and erases its photo and previews. Safe to repeat. */
  end(requestId: string, reason: PaperEnd): void
  /** Asks for the camera if it hasn't been asked. Only this request's own prompt may make the app inactive. */
  requestAccess(requestId: string): Promise<PaperAccess>
  /** One still into native memory for this request, or null when it couldn't be taken or was too late. */
  capture(requestId: string, source: PaperSource): Promise<PaperCapture | null>
  setCrop(requestId: string, revision: number, quad: Quad): Promise<boolean>
  /**
   * True once native code recorded the grown-up's confirmation of exactly this crop revision, its corners and the
   * preview version that the page and all four edges draw.
   */
  confirmCrop(requestId: string, revision: number, quad: Quad, preview: string): Promise<boolean>
  editCutout?(requestId: string, revision: number, previous: number, result: number, edits: readonly CutoutEdit[]): Promise<boolean>
  inspectShadow?(requestId: string, revision: number, preview: string): Promise<boolean>
  selectResult?(requestId: string, revision: number, cropPreview: string, resultRevision: number, sensitivity: CutoutSensitivity | null): Promise<boolean>
}

export const paperHoldMs = 1500

/** Paper entry needs both flags and a native build. Without the flags nothing new can be reached. */
export function paperEntryAllowed(flags: { reef: boolean; paper: boolean }) {
  return flags.reef && flags.paper
}

export function isDeliberate(gesture: PaperGesture, holdMs = paperHoldMs) {
  return gesture.kind === 'accessibility' || (gesture.kind === 'hold' && Number.isFinite(gesture.heldMs) && gesture.heldMs >= holdMs)
}

/** These end with the reef just as it was, so the screen goes straight back to it. */
export function returnsToPlay(state: PaperReviewState) {
  return state.step === 'ended' && (state.reason === 'canceled' || state.reason === 'denied' || state.reason === 'done' || state.reason === 'left')
}

export const defaultQuad: Quad = [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }]

const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

/** Inside the photo, clockwise, convex and not too small or thin to check. */
export function validQuad(quad: readonly Point[]): quad is Quad {
  if (quad.length !== 4 || !quad.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1)) return false
  const turns = quad.map((point, index) => cross(point, quad[(index + 1) % 4]!, quad[(index + 2) % 4]!))
  if (!turns.every((turn) => turn > 0)) return false
  const area = Math.abs(quad.reduce((sum, point, index) => sum + point.x * quad[(index + 1) % 4]!.y - quad[(index + 1) % 4]!.x * point.y, 0)) / 2
  const shortest = Math.min(...quad.map((point, index) => Math.hypot(point.x - quad[(index + 1) % 4]!.x, point.y - quad[(index + 1) % 4]!.y)))
  return area >= 0.04 && shortest >= 0.08
}

/** The reef holds a scene this build won't replace, or the new record would fail readback. */
export type KeptReef = 'newer-reef' | 'unreadable-reef' | 'refused-reef'
type KeepPaper = (requestId: string, revision: number, preview: string, isCurrent: () => boolean, result: PaperResult) => Promise<boolean | 'full' | KeptReef>

export type PaperReviewDeps = {
  /** Null where there is no native review. */
  port: PaperReviewPort | null
  enabled: boolean
  cutoutEnabled?: boolean
  onChange: (state: PaperReviewState) => void
  random?: () => number
  holdMs?: number
}

const requestSteps = new Set<PaperReviewState['step']>(['permission', 'camera', 'crop', 'review', 'approved'])

function requestOf(state: PaperReviewState): Request | null {
  return requestSteps.has(state.step) ? state as PaperReviewState & Request : null
}

/** Just the photo's own fields, so a step never carries another step's (a review's reports into the corners). */
function photoFields(photo: Photo): Photo {
  return { requestId: photo.requestId, source: photo.source, frame: photo.frame, crop: photo.crop, approvals: photo.approvals }
}

function photoOf(state: PaperReviewState): (Photo & { step: 'crop' | 'review' | 'approved' }) | null {
  return state.step === 'crop' || state.step === 'review' || state.step === 'approved' ? state : null
}

export class PaperReviewFlow {
  private current: PaperReviewState = { step: 'closed' }
  /** Bumped by every change an answer from native code could be late for. */
  private operation = 0
  private questions = 0
  private armings = 0
  private disposed = false
  private keep?: KeepPaper

  constructor(private readonly deps: PaperReviewDeps) {}

  get state() { return this.current }

  /** The requestId the native review view may show, or null. */
  get requestId() { return requestOf(this.current)?.requestId ?? null }

  private set(next: PaperReviewState) {
    this.current = next
    if (!this.disposed) this.deps.onChange(next)
  }

  private question(source: PaperSource, after: 'retake' | 'source' | null, wrong = false): PaperReviewState {
    this.questions += 1
    return { step: 'check', question: createGrownUpQuestion(this.questions, this.deps.random), wrong, source, after }
  }

  /** Ends any request natively (erasing its photo), so nothing that was asked for it can land any more. */
  private endRequest(reason: PaperEnd) {
    this.operation += 1
    this.keep = undefined
    const request = requestOf(this.current)
    if (request) this.deps.port?.end(request.requestId, reason)
  }

  private end(reason: PaperEnd) {
    this.endRequest(reason)
    this.set({ step: 'ended', reason })
  }

  /** The entry hold. A tap does nothing; with the flag off nothing opens at all. */
  open(gesture: PaperGesture, source: PaperSource = 'camera') {
    if (!this.deps.enabled || this.disposed || !isDeliberate(gesture, this.deps.holdMs)) return false
    if (this.current.step !== 'closed' && this.current.step !== 'ended') return false
    if (!this.deps.port) {
      this.set({ step: 'unavailable' })
      return false
    }
    this.operation += 1
    this.set(this.question(source, null))
    return true
  }

  answer(questionId: number, choice: number) {
    const state = this.current
    if (state.step !== 'check' || state.question.id !== questionId || !this.deps.port) return
    if (choice !== state.question.answer) {
      this.set(this.question(state.source, state.after, true))
      return
    }
    const operation = ++this.operation
    const { source } = state
    this.set({ step: 'opening', source })
    void this.deps.port.begin(source).then((requestId) => {
      if (operation !== this.operation || this.current.step !== 'opening') {
        // Cancelled while native code opened it: end the orphan at once.
        if (requestId) this.deps.port?.end(requestId, 'canceled')
        return
      }
      if (!requestId) return this.end('interrupted')
      // The in-memory test page needs no camera, so no camera permission either.
      if (source !== 'camera') {
        this.set({ step: 'camera', requestId, source, live: false, capturing: false, missed: false, problem: null })
        if (source === 'existing') this.capture()
        return
      }
      this.askAccess({ requestId, source })
    }, () => { if (operation === this.operation) this.end('failed') })
  }

  private askAccess(request: Request) {
    const operation = ++this.operation
    this.set({ step: 'permission', ...request, away: 'no' })
    void this.deps.port!.requestAccess(request.requestId).then((access) => {
      const state = this.current
      // Only this request's own prompt can finish it.
      if (operation !== this.operation || state.step !== 'permission' || state.requestId !== request.requestId) return
      if (access === 'granted') this.set({ step: 'camera', ...request, live: false, capturing: false, missed: false, problem: null })
      else this.end(access === 'denied' ? 'denied' : 'interrupted')
    }, () => { if (operation === this.operation) this.end('failed') })
  }

  /** The camera view's state for this request's preview. */
  cameraEvent(requestId: string, event: CameraEvent) {
    const state = this.current
    if (state.step !== 'camera' || state.requestId !== requestId) return
    switch (event) {
      case 'denied': return this.end('denied')
      case 'interrupted': return this.end('interrupted')
      case 'live': return this.set({ ...state, live: true, problem: null })
      case 'none': return this.set({ ...state, live: false, problem: 'none' })
      // A still on its way from a preview that stopped is late: drop it.
      case 'failed':
      case 'blocked':
        this.operation += 1
        return this.set({ ...state, live: false, capturing: false, problem: 'failed' })
      case 'starting':
        if (!state.live) return
        this.operation += 1
        return this.set({ ...state, live: false, capturing: false })
    }
  }

  /** Try again after the camera didn't start: the same request and source, a fresh preview. */
  retryCamera() {
    const state = this.current
    if (state.step === 'camera' && state.problem === 'failed') this.set({ ...state, live: false, problem: null })
  }

  capture() {
    const state = this.current
    const ready = state.step === 'camera' && !state.capturing && (state.live || state.source !== 'camera')
    if (!ready || !this.deps.port) return
    const operation = ++this.operation
    const { requestId, source } = state
    this.set({ ...state, capturing: true, missed: false })
    void this.deps.port.capture(requestId, source).then((shot) => {
      const now = this.current
      if (operation !== this.operation || now.step !== 'camera' || now.requestId !== requestId) return
      if (!shot || shot.requestId !== requestId || !(shot.width > 0 && shot.height > 0)) {
        this.set({ ...now, capturing: false, missed: true })
        return
      }
      this.setPhoto({ requestId, source, frame: { width: shot.width, height: shot.height }, crop: { revision: 0, quad: defaultQuad }, approvals: { crop: null, result: null } }, 1, defaultQuad)
    }, () => {
      const now = this.current
      if (operation === this.operation && now.step === 'camera') this.set({ ...now, capturing: false, missed: true })
    })
  }

  /** A new crop revision: both approvals go, and the grown-up is back to adjusting the corners. */
  private setPhoto(photo: Photo, revision: number, quad: Quad) {
    const operation = ++this.operation
    this.keep = undefined
    const next: Photo = { ...photoFields(photo), crop: { revision, quad }, approvals: { crop: null, result: null } }
    this.set({ step: 'crop', ...next })
    void this.deps.port!.setCrop(next.requestId, revision, quad).then((saved) => {
      if (!saved && operation === this.operation && this.requestId === next.requestId) this.end('failed')
    }, () => { if (operation === this.operation) this.end('failed') })
  }

  moveCorner(index: number, point: Point) {
    const photo = photoOf(this.current)
    const confirming = this.current.step === 'review' && this.current.confirming
    if (!photo || (this.current.step === 'approved' && this.current.saving) || !(index >= 0 && index < 4) || confirming) return false
    const quad = photo.crop.quad.map((corner, at) => (at === index ? { x: point.x, y: point.y } : corner))
    if (!validQuad(quad)) return false
    this.setPhoto(photo, photo.crop.revision + 1, quad)
    return true
  }

  /** From the corners to the page-only preview with its magnified edges, which starts unseen every time. */
  checkPage() {
    const state = this.current
    if (state.step !== 'crop' || !validQuad(state.crop.quad)) return
    this.set({ ...photoFields(state), step: 'review', confirming: false, reports: [], preview: null, failed: false, recheck: null, armed: 0, shadow: null })
  }

  /**
   * One review part's report from native code. The hold wakes only while the page and all four edges draw one
   * preview version of this exact crop, and sleeps again the moment one stops (concealed, missing, waiting, failed).
   */
  previewReport(report: PaperViewReport) {
    const state = this.current
    if (state.step === 'approved') {
      if (report.part !== state.result || report.requestId !== state.requestId || report.revision !== state.crop.revision
        || (report.part === 'cutout' && report.resultRevision !== state.resultRevision)) return
      const preview = report.state === 'showing' && (report.part === 'cutout' || report.preview === state.cropPreview)
        ? report.preview ?? null : null
      const issue = report.state === 'empty' || report.state === 'failed' || report.state === 'excessive' ? report.state : preview ? null : state.resultIssue
      const finished = preview !== null || report.state === 'empty' || report.state === 'failed' || report.state === 'excessive'
      const resultEditable = finished ? report.editable === true && issue !== 'excessive' : state.resultEditable
      const pending = state.touchUp.pending && !finished
      if (preview !== state.resultPreview || issue !== state.resultIssue || resultEditable !== state.resultEditable || pending !== state.touchUp.pending) {
        const draft = state.touchUp
        // Keep the checkpoint until native has actually drawn the restored
        // preview (or reported an empty one). A failed restore can be retried.
        const restored = draft.restoring && (preview !== null || report.state === 'empty') ? draft.checkpoint : null
        const touchUp = restored
          ? { ...restored, checkpoint: null, pending: false, restoring: false }
          : { ...draft, pending, restoring: pending && draft.restoring }
        this.set({ ...state, shown: preview !== null, resultPreview: preview, resultIssue: issue, resultEditable,
          touchUp, recheck: null, armed: ++this.armings })
      }
      return
    }
    if (state.step !== 'review' || report.part === 'postcard' || report.part === 'cutout'
      || report.requestId !== state.requestId || report.revision !== state.crop.revision) return
    const reports = [...state.reports.filter((other) => other.part !== report.part), report]
    const preview = shownPreview(reports, state.requestId, state.crop.revision)
    // A question asked for another preview (or none) no longer stands.
    const recheck = state.recheck && state.recheck.preview === preview ? state.recheck : null
    // Whenever the hold wakes again, it is a new session: a hold already under way doesn't carry over.
    const armed = preview && preview !== state.preview ? ++this.armings : state.armed
    const inspect = this.deps.cutoutEnabled && state.source !== 'existing' ? this.deps.port?.inspectShadow : undefined
    const startInspection = preview && inspect && state.shadow?.preview !== preview
    const shadow = startInspection ? { preview, status: 'checking' as const } : state.shadow
    this.set({ ...state, reports, preview, failed: previewFailed(reports, state.requestId, state.crop.revision), recheck, armed, shadow })
    if (startInspection && preview && inspect) {
      const operation = this.operation
      const complete = (found: boolean) => {
        const now = this.current
        if (operation !== this.operation || now.step !== 'review' || now.shadow?.preview !== preview
          || now.shadow.status !== 'checking') return
        this.set({ ...now, shadow: { preview, status: found ? 'prompt' : 'clear' }, armed: ++this.armings })
      }
      void inspect(state.requestId, state.crop.revision, preview).then(complete, () => complete(false))
    }
  }

  useShadowedPage() {
    const state = this.current
    if (state.step !== 'review' || state.shadow?.status !== 'prompt' || state.shadow.preview !== state.preview) return
    this.set({ ...state, shadow: { ...state.shadow, status: 'used' }, armed: ++this.armings })
  }

  /** Back to the corners without changing them. */
  adjust() {
    const state = this.current
    if ((state.step !== 'review' && state.step !== 'approved')
      || (state.step === 'review' ? state.confirming : state.saving)) return
    if (state.step === 'approved') {
      this.setPhoto(state, state.crop.revision + 1, state.crop.quad)
      return
    }
    this.operation += 1
    this.keep = undefined
    this.set({ ...photoFields(state), step: 'crop', approvals: { crop: null, result: null } })
  }

  /**
   * The grown-up's hold on "Use this page" confirms the crop, if it began while the current preview was already on
   * screen (its `session` is `armed`). The accessible activation only asks the grown-up question again, bound to this
   * crop and preview (`answerRecheck`). A tap does nothing.
   */
  confirmCrop(gesture: PaperGesture) {
    const state = this.current
    if (state.step !== 'review' || state.confirming || state.recheck || !state.preview || !this.deps.port
      || state.shadow?.status === 'checking' || state.shadow?.status === 'prompt') return false
    if (gesture.kind === 'accessibility') {
      this.questions += 1
      const question = createGrownUpQuestion(this.questions, this.deps.random)
      this.set({ ...state, recheck: { question, wrong: false, revision: state.crop.revision, preview: state.preview } })
      return true
    }
    if (gesture.kind !== 'hold' || gesture.session !== state.armed || !isDeliberate(gesture, this.deps.holdMs)) return false
    this.sendConfirmation(state, state.preview)
    return true
  }

  /** The answer to the question the accessible activation asked. Only the right one, for the same crop and preview, confirms. */
  answerRecheck(questionId: number, choice: number) {
    const state = this.current
    if (state.step === 'approved') return this.answerResult(questionId, choice)
    if (state.step !== 'review' || !state.recheck || state.recheck.question.id !== questionId || state.confirming) return
    const { recheck } = state
    if (choice !== recheck.question.answer) {
      this.questions += 1
      this.set({ ...state, recheck: { ...recheck, question: createGrownUpQuestion(this.questions, this.deps.random), wrong: true } })
      return
    }
    if (recheck.revision !== state.crop.revision || recheck.preview !== state.preview) return this.set({ ...state, recheck: null })
    this.sendConfirmation({ ...state, recheck: null }, recheck.preview)
  }

  /** Not now: back to the page, nothing confirmed. */
  cancelRecheck() {
    const state = this.current
    if ((state.step === 'review' || state.step === 'approved') && state.recheck) this.set({ ...state, recheck: null })
  }

  private sendConfirmation(state: PaperReviewState & { step: 'review' }, preview: string) {
    const operation = ++this.operation
    const { requestId, crop } = state
    this.set({ ...state, confirming: true })
    void this.deps.port!.confirmCrop(requestId, crop.revision, crop.quad, preview).then((confirmed) => {
      const now = this.current
      if (operation !== this.operation || now.step !== 'review' || now.requestId !== requestId || now.crop.revision !== crop.revision) return
      if (!confirmed) return this.end('failed')
      if (now.preview !== preview) return this.end('failed')
      this.set({ ...photoFields(now), step: 'approved', approvals: { crop: crop.revision, result: null }, cropPreview: preview,
        result: this.deps.cutoutEnabled ? null : 'postcard', resultRevision: 0, resultPreview: null, sensitivity: 1,
        resultIssue: null, resultEditable: false, touchUp: freshCutoutTouchUp(),
        shown: false, armed: ++this.armings, selected: false, recheck: null, saving: false, failed: false })
    }, () => { if (operation === this.operation) this.end('failed') })
  }

  /** Changing the reef destination revokes holds, questions and the previous selection. */
  chooseDestination(keep?: KeepPaper) {
    const state = this.current
    if (state.step !== 'approved' || state.saving) return
    this.keep = keep
    this.set({ ...state, selected: Boolean(keep), recheck: null, armed: ++this.armings, failed: false })
  }

  chooseResult(result: PaperResult, sensitivity?: CutoutSensitivity) {
    const state = this.current
    const select = this.deps.port?.selectResult
    if (state.step !== 'approved' || state.saving || !this.deps.cutoutEnabled || !select) return false
    const level = sensitivity ?? state.sensitivity
    if (result === state.result && (result === 'postcard' || (level === state.sensitivity && state.resultIssue !== 'failed'))) return false
    const operation = ++this.operation
    const resultRevision = state.resultRevision + 1
    this.set({ ...state, result, resultRevision, sensitivity: level, resultPreview: null, shown: false,
      resultIssue: null, resultEditable: false, touchUp: freshCutoutTouchUp(), recheck: null, armed: ++this.armings, failed: state.selected ? false : state.failed, approvals: { crop: state.crop.revision, result: null } })
    void select(state.requestId, state.crop.revision, state.cropPreview, resultRevision, result === 'cutout' ? level : null)
      .then((accepted) => { if (!accepted && this.operation === operation) this.end('failed') },
        () => { if (this.operation === operation) this.end('failed') })
    return true
  }

  openTouchUp() {
    const state = this.current
    if (!this.deps.cutoutEnabled || !this.deps.port?.editCutout || state.step !== 'approved'
      || state.result !== 'cutout' || !state.resultEditable || state.saving || state.touchUp.checkpoint || state.touchUp.pending
      || (!state.resultPreview && state.resultIssue !== 'empty')) return false
    const { regions, undo } = state.touchUp
    this.set({ ...state, touchUp: { ...state.touchUp, checkpoint: { regions, undo } },
      recheck: null, armed: ++this.armings })
    return true
  }

  finishTouchUp(cancel = false) {
    const state = this.current
    if (state.step !== 'approved' || !state.touchUp.checkpoint || state.touchUp.pending) return false
    const draft = state.touchUp
    const checkpoint = state.touchUp.checkpoint
    if (cancel && (draft.regions !== checkpoint.regions || state.resultIssue === 'failed')) {
      return this.renderTouchUp(state, { ...draft, restoring: true }, checkpoint.regions)
    }
    if (!cancel && state.resultIssue === 'failed') return false
    this.set({ ...state, touchUp: { ...draft, checkpoint: null }, armed: ++this.armings })
    return true
  }

  editCutoutRegion(region: number, edit: CutoutEdit) {
    const state = this.current
    return state.step === 'approved' && this.renderTouchUp(state, changeCutoutRegion(state.touchUp, region, edit))
  }

  undoTouchUp() {
    const state = this.current
    return state.step === 'approved' && this.renderTouchUp(state, undoCutoutRegion(state.touchUp))
  }

  private renderTouchUp(state: PaperReviewState & { step: 'approved' }, next: CutoutTouchUp | null,
                        target = next?.regions) {
    const edit = this.deps.port?.editCutout
    if (!next || !target || !edit || state.result !== 'cutout' || !state.resultEditable
      || state.saving || state.touchUp.pending || !state.touchUp.checkpoint) return false
    const operation = ++this.operation
    const resultRevision = state.resultRevision + 1
    this.set({ ...state, resultRevision, resultPreview: null, shown: false, resultIssue: null,
      touchUp: { ...next, pending: true }, recheck: null, armed: ++this.armings,
      approvals: { crop: state.crop.revision, result: null } })
    const failed = () => {
      const now = this.current
      if (operation !== this.operation || now.step !== 'approved' || !now.touchUp.pending) return
      // A refused command never changed the native bitmap or its revision.
      this.set({ ...now, resultRevision: state.resultRevision, resultIssue: state.resultIssue,
        resultPreview: state.resultPreview, shown: state.shown,
        touchUp: { ...state.touchUp, pending: false, restoring: false } })
    }
    void edit(state.requestId, state.crop.revision, state.resultRevision, resultRevision, target)
      .then((accepted) => { if (!accepted) failed() }, failed)
    return true
  }

  confirmResult(gesture: PaperGesture) {
    const state = this.current
    if (state.step !== 'approved' || !state.selected || !state.resultPreview || state.saving || state.recheck || !this.keep || state.touchUp.checkpoint || state.touchUp.pending) return false
    if (gesture.kind === 'accessibility') {
      const question = createGrownUpQuestion(++this.questions, this.deps.random)
      this.set({ ...state, recheck: { question, wrong: false, revision: state.crop.revision, preview: state.resultPreview } })
      return true
    }
    if (gesture.kind !== 'hold' || gesture.session !== state.armed || !isDeliberate(gesture, this.deps.holdMs)) return false
    this.saveResult()
    return true
  }

  private answerResult(questionId: number, choice: number) {
    const state = this.current
    if (state.step !== 'approved' || !state.resultPreview || !state.selected || !state.recheck
      || state.recheck.question.id !== questionId || state.recheck.preview !== state.resultPreview) return
    if (choice !== state.recheck.question.answer) {
      this.set({ ...state, recheck: { ...state.recheck, question: createGrownUpQuestion(++this.questions, this.deps.random), wrong: true } })
      return
    }
    this.saveResult()
  }

  private saveResult() {
    const state = this.current
    const keep = this.keep
    if (state.step !== 'approved' || !keep || !state.result || !state.resultPreview) return
    const operation = ++this.operation
    const { requestId, crop, result, resultPreview, armed } = state
    const isCurrent = () => this.operation === operation && this.current.step === 'approved'
      && this.current.resultPreview === resultPreview && this.current.armed === armed
    this.set({ ...state, recheck: null, saving: true, failed: false, approvals: { crop: crop.revision, result: resultPreview } })
    void keep(requestId, crop.revision, resultPreview, isCurrent, result).catch(() => false).then((kept) => {
      const now = this.current
      if (operation !== this.operation || now.step !== 'approved') return
      if (kept === true) return this.end('done')
      this.keep = undefined
      this.set({ ...now, selected: false, saving: false, failed: kept === 'full' || kept === 'newer-reef' || kept === 'unreadable-reef' || kept === 'refused-reef' ? kept : 'failed', armed: ++this.armings, approvals: { crop: crop.revision, result: null } })
    })
  }

  /**
   * A new photo is a new request: this one ends and its photo is erased, and the grown-up answers again. Also while a
   * confirmation is on its way: ending the request drops its answer.
   */
  retake() {
    const request = requestOf(this.current)
    if (!request) return
    this.endRequest('canceled')
    this.set(this.question(request.source, 'retake'))
  }

  /**
   * Switching between the camera and the in-memory test page (development builds): during the question it asks a new
   * one, and during a request it ends the request too. Either way the grown-up answers again for the new source.
   */
  changeSource(source: PaperSource) {
    const state = this.current
    if (state.step === 'check') {
      if (state.source !== source) this.set(this.question(source, 'source'))
      return
    }
    const request = requestOf(state)
    if (!request || request.source === source) return
    this.endRequest('source')
    this.set(this.question(source, 'source'))
  }

  appState(next: 'active' | 'inactive' | 'background') {
    const state = this.current
    if (state.step === 'permission') {
      if (next === 'background' || (next === 'inactive' && state.away === 'returned')) return this.end(next === 'background' ? 'background' : 'interrupted')
      if (next === 'inactive' && state.away === 'no') return this.set({ ...state, away: 'away' })
      if (next === 'active' && state.away === 'away') return this.set({ ...state, away: 'returned' })
      return
    }
    if (next === 'active') return
    // Nothing is approved during the question, so a moment's inactivity (Control Center) can keep it.
    if (state.step === 'check' && next === 'inactive') return
    if (requestOf(state) || state.step === 'opening' || state.step === 'check') this.end(next === 'background' ? 'background' : 'interrupted')
  }

  /** Native code ended the request by itself (the app resigned active or went to the background). */
  nativeEnded(requestId: string, reason: PaperEnd) {
    if (this.requestId === requestId) this.end(reason)
  }

  cancel() {
    if (this.current.step === 'closed' || this.current.step === 'ended') return
    this.end('canceled')
  }

  /** The screen went away. Ends any request without telling it. */
  dispose() {
    if (this.disposed) return
    this.endRequest('left')
    this.current = { step: 'ended', reason: 'left' }
    this.disposed = true
  }
}
