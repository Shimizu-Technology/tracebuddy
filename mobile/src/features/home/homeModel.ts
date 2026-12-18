import type { ArtLevel, Picture } from '../../data/catalog'

// Familiar subjects shown at the top of Home in a fixed order, whatever else appears below.
// Doodle Owl only exists in Detailed, so a Simple household still finds it here.
export const featuredSubjectIds = ['fish', 'puppy', 'owl-doodle', 'rocket', 't-rex', 'butterfly'] as const

export type ResolveSubject = (id: string, level: ArtLevel) => Picture | null

// A household that never chose a style draws Simple pictures. Nothing is written until someone picks.
export function homeStyle(stored: ArtLevel | null | undefined): ArtLevel {
  return stored ?? 'simple'
}

// Each id resolves to the household's style when that version exists, otherwise to the one it has.
// Legacy fallbacks and unknown ids are left out so a tile always opens a real catalog subject.
export function subjectsFor(ids: readonly string[], level: ArtLevel, resolve: ResolveSubject): Picture[] {
  const seen = new Set<string>()
  return ids.flatMap((id) => {
    if (seen.has(id)) return []
    seen.add(id)
    const picture = resolve(id, level)
    return picture?.level && picture.id === id ? [picture] : []
  })
}

// Search covers the household's style first, then subjects that only exist in the other style.
export function searchSubjects(query: string, current: readonly Picture[], other: readonly Picture[]): Picture[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized) return []
  const matches = (picture: Picture) => picture.name.toLocaleLowerCase().includes(normalized)
  const currentIds = new Set(current.map((picture) => picture.id))
  return [...current.filter(matches), ...other.filter((picture) => !currentIds.has(picture.id) && matches(picture))]
}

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

export const recentPreviewCount = 4

export type RecentWork<T> =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'empty' }
  | { kind: 'ready'; keepGoing?: T; preview: readonly T[]; count: number; partial: boolean }

// Home shows saved work only when there is some. Loading and empty add no rows,
// and a failed first read offers Retry instead of pretending the library is empty.
export function recentWork<T>(
  drawings: readonly T[] | undefined, failed: boolean, keepGoing: (drawings: readonly T[]) => T | undefined,
  previewCount = recentPreviewCount,
): RecentWork<T> {
  if (!drawings) return failed ? { kind: 'failed' } : { kind: 'loading' }
  if (!drawings.length) return failed ? { kind: 'failed' } : { kind: 'empty' }
  return { kind: 'ready', keepGoing: keepGoing(drawings), preview: drawings.slice(0, previewCount), count: drawings.length, partial: failed }
}
