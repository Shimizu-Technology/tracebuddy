import { theme } from '../../ui/theme'
import type { Size } from '../paper/paperModel'
import { pauseCue } from './traceGuardCopy'

/** The picture's height over its width. */
const shape = 0.7
/** Below this the picture says nothing: the words show alone. */
const smallest = 48
const pad = theme.space.lg
const gap = theme.space.md
/** Around and between the picture and its words. */
export const pauseCueSpace = { pad, gap } as const

/**
 * How big the picture can be so the picture and the words fit the camera view below `topInset`, at this text size. The
 * words are estimated generously (a wide character, a tall line); if they still need more room, the cue scrolls.
 */
export function pauseCueLayout(view: Size, fontScale: number, topInset = 0) {
  const width = view.width - pad * 2
  const height = view.height - topInset - pad * 2
  const size = theme.type.body.fontSize * fontScale
  const perLine = Math.max(1, Math.floor(width / (size * 0.6)))
  const words = Math.ceil(pauseCue.length / perLine) * size * 1.35
  const room = Math.max(0, height - words - gap)
  const picture = Math.min(220, width * 0.6, room / shape)
  const shown = picture >= smallest ? picture : 0
  return { picture: { width: shown, height: shown * shape }, words, fits: shown * shape + (shown ? gap : 0) + words <= height }
}
