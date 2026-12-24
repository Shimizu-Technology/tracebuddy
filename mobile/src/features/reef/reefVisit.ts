import { libraryClearCount } from '../../data/previousWork'
import type { ReefCrewMember } from '../../data/reefCrew'

export type ReefVisitSource = ReefCrewMember & { clearCount: number }

// Offers only live long enough to hand a saved drawing to the next reef visit.
let pending: { token: string; source: ReefVisitSource } | undefined
let nextToken = 0

export function offerReefDrawing({ sessionId, createdAt }: ReefCrewMember) {
  const token = String(++nextToken)
  pending = { token, source: { sessionId, createdAt, clearCount: libraryClearCount() } }
  return token
}

export function takeReefOffer(token: string | undefined) {
  if (!pending || pending.token !== token) return undefined
  const { source } = pending
  pending = undefined
  return source
}
