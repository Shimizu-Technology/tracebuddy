import type { SideFitDraft } from './sideFitModel'

// The three ways the guide can stay on the paper, kept apart (spec "Distinguish …", #117):
// - fixed: the camera and the sheet stand still and the guide stays where it was put, whether the corners were marked
//   by hand or found and confirmed. "Keep the paper and phone still."
// - table: Stick to paper's surface comparison, anchored to the table, never to the sheet. Its own words live in
//   arTraceState.ts (arDisplayCopy), and the side fit never uses them.
// - following: the guide moves with the sheet, only with current evidence of that same sheet. Not built yet (p4.03):
//   until it is, nothing here can say "Following paper".

export type SideFitMode = 'fixed' | 'following'

/** Following the paper is p4.03's work. Until then no fit is followed, found or not. */
export const followsPaper = false

/**
 * What the tracing step may claim. Only a sheet the page check found and the grown-up confirmed, with a current
 * sighting of it, while following exists, is ever "following". A fit marked or fixed by hand never is.
 */
export function sideFitMode(draft: Pick<SideFitDraft, 'step' | 'source'>, evidence: { current: boolean }, follows: boolean = followsPaper): SideFitMode {
  return follows && draft.step === 'trace' && draft.source === 'found' && evidence.current ? 'following' : 'fixed'
}

export const sideFitModeTitle: Record<SideFitMode, string> = {
  fixed: 'Keep the paper and phone still',
  following: 'Following paper',
}
