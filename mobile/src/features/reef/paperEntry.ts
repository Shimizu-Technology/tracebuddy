import type { ReefSource } from '../../data/reefScene'
import { isDeliberate } from './paperReviewModel'
import type { PaperGesture } from './paperReviewModel'

// The grown-up's hold on the reef hands one entry to the paper review screen. It is used once: reopening the screen,
// going back to it or a link never brings it back, so a cancelled entry can't revive.
let pending: { token: string; gesture: PaperGesture; source?: ReefSource } | undefined
let nextToken = 0

export function offerPaperEntry(gesture: PaperGesture, source?: ReefSource) {
  if (!isDeliberate(gesture)) return undefined
  const token = `${++nextToken}-${Math.random().toString(36).slice(2)}`
  pending = { token, gesture, source }
  return token
}

export function takePaperEntry(token: string | undefined) {
  if (!pending || !token || pending.token !== token) return undefined
  const { gesture, source } = pending
  pending = undefined
  return { gesture, source }
}
