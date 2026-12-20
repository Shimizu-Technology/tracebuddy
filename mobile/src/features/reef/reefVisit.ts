import { libraryClearCount } from '../../data/previousWork'
import type { ReefSource } from './reefModel'

export type ReefVisitSource = ReefSource & { clearCount: number }

// One reference for this app run. The library remains the only owner of the drawing.
let occupant: ReefVisitSource | undefined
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

export function reefOccupant() {
  if (occupant?.clearCount !== libraryClearCount()) occupant = undefined
  return occupant
}

export function selectReefDrawing(source: ReefVisitSource) {
  if (source.clearCount !== libraryClearCount()) return false
  occupant = source
  return true
}

export function forgetReefDrawing(source: ReefVisitSource) {
  if (occupant === source) occupant = undefined
}
