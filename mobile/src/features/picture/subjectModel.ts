import type { ArtLevel } from '../../data/catalog'

export type StyleChoice =
  | { kind: 'compare'; levels: readonly ArtLevel[] }
  | { kind: 'only'; level: ArtLevel }
  | { kind: 'none' }

// Offer a comparison only when both styles really exist for this subject.
export function styleChoice(levels: readonly ArtLevel[]): StyleChoice {
  if (levels.includes('simple') && levels.includes('detailed')) return { kind: 'compare', levels: ['simple', 'detailed'] }
  return levels.length === 1 ? { kind: 'only', level: levels[0] } : { kind: 'none' }
}

export function styleLabel(level: ArtLevel) {
  return level === 'simple' ? 'Simple' : 'Detailed'
}

// Whether any style of this subject has a lesson. The sheet sizes its preview from the subject, not the
// selected style, so switching Simple and Detailed (Fish has a lesson only in Simple) never moves the switch.
export function subjectHasLesson(levels: readonly ArtLevel[], hasLesson: (level: ArtLevel | undefined) => boolean, current: ArtLevel | undefined) {
  return levels.length ? levels.some((level) => hasLesson(level)) : hasLesson(current)
}

export function previewSide(windowHeight: number, withLesson: boolean, max: number) {
  return Math.min(max, windowHeight * (withLesson ? 0.19 : 0.255))
}
