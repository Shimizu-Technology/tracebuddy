import { libraryClearCount } from '../../data/previousWork'
import type { ReefSource } from '../../data/reefScene'

export type ReefVisitSource = ReefSource & { clearCount: number }

// Offers only live long enough to hand a saved revision to the next reef visit.
let pending: { token: string; source: ReefVisitSource } | undefined
let nextToken = 0

export function offerReefDrawing(source: ReefSource) {
  const token = String(++nextToken)
  pending = { token, source: { ...source, clearCount: libraryClearCount() } }
  return token
}

export function takeReefOffer(token: string | undefined) {
  if (!pending || pending.token !== token) return undefined
  const { source } = pending
  pending = undefined
  return source
}
