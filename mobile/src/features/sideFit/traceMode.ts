import type { NativeFollowState } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import type { SideFitDraft } from './sideFitModel'

// The three ways the guide can stay on the paper, kept apart (spec "Distinguish …", #117):
// - fixed: the camera and the sheet stand still and the guide stays where it was put, whether the corners were marked
//   by hand or found and confirmed. "Keep the paper and phone still."
// - table: Stick to paper's surface comparison, anchored to the table, never to the sheet. Its own words live in
//   arTraceState.ts (arDisplayCopy), and the side fit never uses them.
// - following (#119): the guide moves with the sheet, only with current evidence of that same sheet. The native view
//   tracks the sheet in every frame and draws the Fish in that frame's own pass (TraceBuddyPageFollow.swift), so the
//   Fish and the picture under it always come from the same frame. "Following paper" shows only while that is
//   continuous: never while it starts, after a missed update, or once it is lost.

export type SideFitMode = 'fixed' | 'following'

/** This app can follow the paper (#119), where the build, the position and the fit allow it (followsFit). */
export const followsPaper = true

/**
 * What the tracing step may claim. Only a sheet the page check found and the grown-up confirmed, with a current
 * sighting of it, is ever "following". A fit marked or fixed by hand never is.
 */
export function sideFitMode(draft: Pick<SideFitDraft, 'step' | 'source'>, evidence: { current: boolean }, follows: boolean = followsPaper): SideFitMode {
  return follows && draft.step === 'trace' && draft.source === 'found' && evidence.current ? 'following' : 'fixed'
}

export const sideFitModeTitle: Record<SideFitMode, string> = {
  fixed: 'Keep the paper and phone still',
  following: 'Following paper',
}

/** While following has started but isn't continuous yet, or missed an update: the Fish is hidden meanwhile. */
export const followWaitTitle = 'Checking the paper…'

/** While following, the paper may move: the one thing left for the child is the pencil's tip. */
export const followTracingLine = 'If you can’t see the pencil’s tip, tap Pause.'

/**
 * Whether this trace follows the paper: a found sheet the grown-up confirmed, traced locked at the qualified position
 * (traceGuard.ts), shown as the upright page by a build that can follow it. Anything else stays fixed.
 */
export function followsFit({ draft, tracing, upright, build }: {
  draft: Pick<SideFitDraft, 'step' | 'source'>
  /** The guard is `tracing` (traceGuard.ts): locked, which it is only at the qualified position. */
  tracing: boolean
  /** The live upright page is what shows: the native view draws the followed Fish on it. */
  upright: boolean
  /** This build's camera can follow the sheet (hasTraceBuddyPageFollower), never the stand-in. */
  build: boolean
}) {
  return followsPaper && build && tracing && upright && draft.step === 'trace' && draft.source === 'found'
}

/** One run of following: its number, and the last thing the native view said about it. */
export type FollowRun = { session: number; state: NativeFollowState['state'] }

/** A new run, from a Looks right: no Fish until the first pair is shown. */
export const startRun = (session: number): FollowRun => ({ session, state: 'starting' })

/**
 * The run after a native report. A report about any other run says nothing, and nothing comes back from a loss: only a
 * grown-up's Unlock, check and Looks right start a new run.
 */
export function readFollow(run: FollowRun | null, report: NativeFollowState): FollowRun | null {
  if (!run || report.session !== run.session || run.state === 'lost') return run
  if (!['starting', 'following', 'held', 'lost'].includes(report.state)) return { ...run, state: 'lost' }
  return report.state === run.state ? run : { ...run, state: report.state }
}

/** The run is over: tracing must pause for a grown-up (traceGuard.ts). */
export const followLost = (run: FollowRun | null) => run?.state === 'lost'

/** A report that ends its run, as readFollow reads it: a loss, or anything this app can't read. */
export const endsRun = (report: NativeFollowState) => followLost(readFollow(startRun(report.session), report))

/** Following is continuous: the Fish is on the page, laid through the current frame's own fit. */
export const continuous = (run: FollowRun | null) => run?.state === 'following'

/** The tracing title: "Following paper" only while following is continuous. */
export function tracingTitle(run: FollowRun | null, follows: boolean) {
  if (!follows) return sideFitModeTitle.fixed
  return continuous(run) ? sideFitModeTitle.following : followWaitTitle
}

/**
 * What VoiceOver is told as tracing starts, or undefined for the title. While following, the title changes with every
 * missed update and recovery; those are routine, so they are never announced: the title says them for anyone who looks,
 * and only a loss speaks, through the pause (#119 review).
 */
export const tracingSpoken = (follows: boolean) => (follows ? followWaitTitle : undefined)
