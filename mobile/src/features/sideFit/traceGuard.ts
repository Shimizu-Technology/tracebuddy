import { deferral } from './pageCheck'
import type { Position } from './pageCheck'
import type { SideFitStep, ViewTurn } from './sideFitModel'

// Who may change a side fit while a child traces (#118). It reuses Stick to paper's child mode (#94, #140, #164):
// useChildModeGuard turns off Close, Back, the edge swipes and in-app links, and LockBadge is the only way out.
//
// - open: nothing is protected. Every step before tracing, and tracing at a position the research hasn't qualified.
// - tracing: tracing locked. The child sees the Fish and Pause, and nothing that moves, refits or leaves.
// - paused: still locked, with the Fish hidden. The child tapped Pause, or something interrupted the picture.
// - review: a grown-up held the lock. They check a fresh look at the page, then trace again or go back to the pause.
//
// Nothing but the grown-up's Unlock leaves a protected pause: no camera frame, tap, return or turn can bring the Fish
// back by itself.

export type TraceGuard = 'open' | 'tracing' | 'paused' | 'review'

export type GuardEvent =
  /** Looks right. `protects`: tracing at the qualified position, which locks. */
  | { type: 'trace'; protects: boolean }
  /** The child tapped Pause. */
  | { type: 'pause' }
  /** The picture can't be trusted for now: see `interrupted`. */
  | { type: 'interrupt' }
  /** The grown-up held the lock, or confirmed Unlock with VoiceOver. */
  | { type: 'unlock' }
  /** The grown-up stopped reviewing without tracing again. */
  | { type: 'backToPause' }
  /** The grown-up chose another way to draw (Trace from above, Draw on the screen): nothing is protected any more. */
  | { type: 'leave' }

/** Close, Back, swipes and every adjustment are off. */
export const childMode = (guard: TraceGuard) => guard === 'tracing' || guard === 'paused'

/** The Fish and anything else placed by the fit stays out of sight. */
export const hidesGuide = (guard: TraceGuard) => guard === 'paused'

export function guardAfter(guard: TraceGuard, event: GuardEvent): TraceGuard {
  switch (event.type) {
    // Looks right is a grown-up's answer. Under child mode there is nobody to give it.
    case 'trace': return childMode(guard) ? guard : event.protects ? 'tracing' : 'open'
    case 'pause':
    case 'interrupt': return guard === 'tracing' ? 'paused' : guard
    case 'unlock': return childMode(guard) ? 'review' : guard
    case 'backToPause': return guard === 'review' ? 'paused' : guard
    case 'leave': return guard === 'review' ? 'open' : guard
  }
}

/**
 * Tracing locks only where the page check is qualified (pageCheck.ts, Leon's call of 2026-12-21). Whether this build can
 * find the page doesn't matter here: a fit marked by hand at that position locks too.
 */
export function protects(position: Omit<Position, 'finder'>) {
  return deferral({ ...position, finder: true }) === null
}

/** What the screen knows about the live picture while tracing. */
export type PictureState = {
  /** The fit's own step: the background or a return can send it back to be checked. */
  step: SideFitStep
  /** This screen is the one showing. */
  focused: boolean
  /** Camera access is allowed and the camera hasn't failed. */
  cameraOn: boolean
  /** Which way the device is turned, or null when nothing says where the picture is: never the fit's own turn. */
  turn: ViewTurn | null | undefined
  /** The turn the corners were marked in. */
  fitTurn: ViewTurn | null
  /** The upright page was asked for and its renderer failed: the live picture would show the Angled view instead. */
  uprightFailed: boolean
}

/** The Fish can't be trusted to sit on the paper any more. Tracing pauses, and stays paused until a grown-up unlocks. */
export function interrupted({ step, focused, cameraOn, turn, fitTurn, uprightFailed }: PictureState) {
  return step !== 'trace' || !focused || !cameraOn || turn !== fitTurn || uprightFailed
}
