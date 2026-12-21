import { clamp } from '../paper/paperModel'
import type { PageOrientation, Point } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { fitProblem, insideFrame, likelyOrientation } from './sideFitGeometry'
import type { Corners, FitProblem, Optics, PaperSize } from './sideFitGeometry'
import { qualifiedPosition } from './pageCheck'
import type { Placement } from './pageCheck'
import type { Hand } from './sideFitPose'

/**
 * The order the caregiver sees. `find` (#117) comes before `mark` only where the page check is qualified (pageCheck.ts).
 * `find` and later show the camera; asking for it is a step of its own (shownStep).
 */
export type SideFitStep = 'sheet' | 'stand' | 'find' | 'mark' | 'confirm' | 'trace'

/** How the device was turned when the corners were marked. A turn moves the camera, so the fit no longer holds. */
export type ViewTurn = 'portrait' | 'portraitUpsideDown' | 'landscapeLeft' | 'landscapeRight'

/** Two ways to see the same fit (#115): the live picture as the camera has it, or the page laid flat and upright. */
export type PageView = 'angled' | 'upright'

/**
 * Who put the corners where they are (#117): the grown-up by hand, or the page check that the grown-up confirmed. Any
 * change by hand makes a fit manual for good: it never becomes a found one again without a new look and confirmation.
 */
export type FitSource = 'manual' | 'found'

/** One fit in progress. Corners are in frame coordinates, clockwise from the page's top left as the child sees it. */
export type SideFitDraft = {
  step: SideFitStep
  hand: Hand
  size: PaperSize
  orientation: PageOrientation
  corners: readonly Point[]
  turn: ViewTurn | null
  fade: number
  view: PageView
  source: FitSource
}

/** Upright first: from beside the page, Angled turns the child's strokes on the screen (research-p3-side-view.md, section 5). */
export const newDraft: SideFitDraft = {
  step: 'sheet', hand: 'right', size: 'letter', orientation: 'portrait', corners: [], turn: null, fade: paperTheme.fade.initial, view: 'upright', source: 'manual',
}

/** What the camera is showing the corners through right now. */
export type SideFitView = Optics & { turn: ViewTurn }

/** `dragged`: a corner that was already down was moved off the picture, and went back. The phone can stay. */
export type DraftProblem = FitProblem | { reason: 'turned' } | { reason: 'dragged'; corner: number }

export const needsCamera = (step: SideFitStep) => step === 'find' || step === 'mark' || step === 'confirm' || step === 'trace'

/** The camera question comes first on any step that needs the camera, and goes away once it is allowed. */
export function shownStep(step: SideFitStep, cameraAllowed: boolean): SideFitStep | 'camera' {
  return needsCamera(step) && !cameraAllowed ? 'camera' : step
}

function fourCorners({ corners }: SideFitDraft) {
  return corners.length === 4 ? corners as unknown as Corners : null
}

/** What keeps these corners from being a fit, if there are four; or that the device has turned since. */
export function draftProblem(draft: SideFitDraft, view: SideFitView): DraftProblem | null {
  if (draft.corners.length > 0 && draft.turn !== view.turn) return { reason: 'turned' }
  const corners = fourCorners(draft)
  return corners && fitProblem(corners, view, draft.size, draft.orientation)
}

/** The four corners of a fit that may be shown, or null. */
export function fittedCorners(draft: SideFitDraft, view: SideFitView): Corners | null {
  return draftProblem(draft, view) ? null : fourCorners(draft)
}

/** Which way the page runs follows from the corners: they can't look tall and be wide. */
function withOrientation(draft: SideFitDraft, view: SideFitView): SideFitDraft {
  const corners = fourCorners(draft)
  return corners ? { ...draft, orientation: likelyOrientation(corners, view, draft.size) } : draft
}

/**
 * Puts down the next corner, or moves one that is there (`index`), leaving the others alone. After the device turned,
 * nothing changes. A new corner off the picture means the phone has to move, which puts every corner marked so far in
 * the wrong place: they all go, to be marked again. One dragged off the picture goes back. The fourth good corner goes
 * on to confirming.
 */
export function setCorner(draft: SideFitDraft, index: number, point: Point, view: SideFitView): { draft: SideFitDraft; problem: DraftProblem | null } {
  const adding = index === draft.corners.length
  if (draft.step !== 'mark' && draft.step !== 'confirm') return { draft, problem: null }
  if (index < 0 || index > 3 || index > draft.corners.length) return { draft, problem: null }
  if (draft.corners.length > 0 && draft.turn !== view.turn) return { draft, problem: { reason: 'turned' } }
  if (!insideFrame(point)) {
    if (!adding) return { draft, problem: { reason: 'dragged', corner: index } }
    return { draft: draft.corners.length > 0 ? refit(draft) : draft, problem: { reason: 'clipped', corner: index } }
  }
  const corners = adding ? [...draft.corners, point] : draft.corners.map((corner, at) => (at === index ? point : corner))
  const next = withOrientation({ ...draft, corners, turn: view.turn, source: 'manual' }, view)
  const problem = draftProblem(next, view)
  return { draft: adding && corners.length === 4 && !problem ? { ...next, step: 'confirm' } : next, problem }
}

/** Takes back the corner marked last. */
export function undoCorner(draft: SideFitDraft): SideFitDraft {
  const corners = draft.corners.slice(0, -1)
  return { ...draft, step: 'mark', corners, turn: corners.length > 0 ? draft.turn : null, source: 'manual' }
}

export function setSize(draft: SideFitDraft, size: PaperSize, view: SideFitView): SideFitDraft {
  return withOrientation({ ...draft, size, source: size === draft.size ? draft.source : 'manual' }, view)
}

/**
 * The marked corners stay where they are; which of them is the page's top left changes, so the picture turns and
 * stays inside the same sheet.
 */
function reorder(draft: SideFitDraft, quarters: number, orientation: PageOrientation): SideFitDraft {
  if (draft.corners.length !== 4) return draft
  return { ...draft, orientation, source: 'manual', corners: draft.corners.map((_, index) => draft.corners[(index + quarters) % 4]) }
}

/**
 * Angled or Upright. The page check finds the sheet only for the qualified view (pageCheck.ts), so a found fit shown
 * any other way is the grown-up's from then on: manual for good, with its corners kept. Back then goes to marking them,
 * never to a page check this view can't use.
 */
export function setView(draft: SideFitDraft, view: PageView): SideFitDraft {
  if (view === draft.view) return draft
  return { ...draft, view, source: draft.source === 'found' && view !== qualifiedPosition.view ? 'manual' : draft.source }
}

/** The child sees the page the other way round: a quarter turn, and choosing the first way again undoes it. */
export function turnPage(draft: SideFitDraft, orientation: PageOrientation): SideFitDraft {
  return orientation === draft.orientation ? draft : reorder(draft, orientation === 'landscape' ? 1 : 3, orientation)
}

export function flipPicture(draft: SideFitDraft): SideFitDraft {
  return reorder(draft, 2, draft.orientation)
}

export const fadeStep = 0.1

export function stepDraftFade(draft: SideFitDraft, direction: 1 | -1): SideFitDraft {
  const { min, max } = paperTheme.fade
  return { ...draft, fade: clamp(Math.round((draft.fade + direction * fadeStep) * 100) / 100, min, max) }
}

/** Refit: the corners and their turn go. The paper, hand, fade and chosen view are still true. */
export function refit(draft: SideFitDraft): SideFitDraft {
  return { ...draft, step: 'mark', corners: [], turn: null, orientation: newDraft.orientation, source: 'manual' }
}

/**
 * Look for the page again (#117): a found sheet is only as good as the last look, so after Back, the background or
 * reopening it is looked for afresh, never brought back. The paper, hand, fade and chosen view stay.
 */
export function lookAgain(draft: SideFitDraft): SideFitDraft {
  return { ...draft, step: 'find', corners: [], turn: null, size: 'letter', orientation: 'portrait', source: 'manual' }
}

/** The grown-up confirmed the sheet the page check found: Letter, standing tall, near and far as shown. */
export function takeFoundPage(draft: SideFitDraft, placement: Placement): SideFitDraft {
  if (draft.step !== 'find') return draft
  return { ...draft, step: 'confirm', corners: [...placement.corners], turn: placement.turn, size: 'letter', orientation: 'portrait', source: 'found' }
}

/** The grown-up marks or fixes the corners by hand instead, from the sheet the check found if there is one. */
export function markByHand(draft: SideFitDraft, placement: Placement | null): SideFitDraft {
  if (draft.step !== 'find') return draft
  return placement
    ? { ...draft, step: 'mark', corners: [...placement.corners], turn: placement.turn, size: 'letter', orientation: 'portrait', source: 'manual' }
    : { ...draft, step: 'mark', source: 'manual' }
}

/** One step back, or null to leave for Home with the draft kept. `finds`: the page check comes before marking. */
export function previousStep(step: SideFitStep, finds = false): SideFitStep | null {
  switch (step) {
    case 'sheet': return null
    case 'stand': return 'sheet'
    case 'find': return 'stand'
    case 'mark': return finds ? 'find' : 'stand'
    case 'confirm': return 'mark'
    case 'trace': return 'confirm'
  }
}

/**
 * Coming back (reopening, or the app returning from the background): the page or phone may have moved, so a
 * finished fit is shown for checking, never straight back to tracing. A found one is looked for again.
 */
export function checkAgain(draft: SideFitDraft): SideFitDraft {
  if (draft.source === 'found') return lookAgain(draft)
  return draft.step === 'trace' ? { ...draft, step: 'confirm' } : draft
}

// Storage

const version = 1
const steps: readonly unknown[] = ['sheet', 'stand', 'find', 'mark', 'confirm', 'trace'] satisfies SideFitStep[]
const turns: readonly unknown[] = ['portrait', 'portraitUpsideDown', 'landscapeLeft', 'landscapeRight'] satisfies ViewTurn[]

export function serializeDraft(draft: SideFitDraft) {
  return JSON.stringify({ version, ...draft })
}

/** The stored fit, ready to check again, or null for none, a discarded one or anything damaged. */
export function parseDraft(raw: string | null): SideFitDraft | null {
  if (!raw) return null
  let stored: Partial<Record<keyof SideFitDraft | 'version', unknown>> | null
  try {
    stored = JSON.parse(raw)
  } catch {
    return null
  }
  if (!stored || typeof stored !== 'object' || stored.version !== version) return null
  const { step, hand, size, orientation, corners, turn, fade, view = newDraft.view, source = 'manual' } = stored
  if (!steps.includes(step) || (hand !== 'right' && hand !== 'left') || (size !== 'letter' && size !== 'a4')) return null
  if ((orientation !== 'portrait' && orientation !== 'landscape') || typeof fade !== 'number' || !Number.isFinite(fade)) return null
  // Fits from before #115 have no view; any other answer is damage.
  if (view !== 'angled' && view !== 'upright') return null
  // Fits from before #117 were all marked by hand.
  if (source !== 'manual' && source !== 'found') return null
  // Only four corners can have been found, and nothing finds them but the page check.
  if (source === 'found' && (corners as unknown[] | undefined)?.length !== 4) return null
  if (!Array.isArray(corners) || corners.length > 4) return null
  if (!corners.every((corner) => Number.isFinite(corner?.x) && Number.isFinite(corner?.y) && insideFrame(corner))) return null
  if (corners.length > 0 ? !turns.includes(turn) : turn !== null) return null
  // Only four corners can be confirmed or traced, and corners belong to a step that shows them.
  if ((step === 'confirm' || step === 'trace') && corners.length !== 4) return null
  return checkAgain({
    step: step as SideFitStep, hand, size, orientation, view, source, turn: turn as ViewTurn | null,
    corners: corners.map(({ x, y }: Point) => ({ x, y })),
    fade: clamp(fade, paperTheme.fade.min, paperTheme.fade.max),
  })
}
