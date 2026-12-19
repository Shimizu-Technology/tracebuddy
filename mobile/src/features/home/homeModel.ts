import type { ArtLevel, Picture } from '../../data/catalog'
import { shownValue } from './preferenceReader'
import type { PreferenceReading } from './preferenceReader'

// Familiar subjects shown at the top of Home in a fixed order, whatever else appears below.
// Doodle Owl only exists in Detailed, so a Simple household still finds it here.
export const featuredSubjectIds = ['fish', 'puppy', 'owl-doodle', 'rocket', 't-rex', 'butterfly'] as const

export type ResolveSubject = (id: string, level: ArtLevel) => Picture | null

// A household that never chose a style draws Simple pictures. Nothing is written until someone picks.
// While the stored choice is loading or could not be read there is no style yet, so no picture can open
// in the wrong version.
export function homeStyle(reading: PreferenceReading<ArtLevel | null>): ArtLevel | undefined {
  return reading.status === 'ready' ? reading.value ?? 'simple' : undefined
}

// The style a screen lays its pictures out in: the confirmed one, or while a refocus read runs (or after it
// failed) the last confirmed one, so nothing jumps. It never decides which version opens.
export function layoutStyle(reading: PreferenceReading<ArtLevel | null>): ArtLevel | undefined {
  const shown = shownValue(reading)
  return shown ? shown.value ?? 'simple' : undefined
}

// Whether a picture tile may open. `pending`: a read is running, so a tap waits in place and does nothing.
// `blocked`: the read failed; the tile is disabled beside Try again.
export type PictureOpening = 'ready' | 'pending' | 'blocked'

export function pictureOpening(reading: PreferenceReading<unknown>): PictureOpening {
  if (reading.status === 'ready') return 'ready'
  return reading.status === 'failed' ? 'blocked' : 'pending'
}

// My words' letter style. A pick made on the sheet wins at once and over any late read; otherwise Home's
// confirmed style, otherwise the household's once its read confirms it. Never Bubble on a guess.
export function wordsStyle(
  chosen: ArtLevel | undefined, passed: ArtLevel | undefined, reading: PreferenceReading<ArtLevel | null>,
): ArtLevel | undefined {
  return chosen ?? passed ?? homeStyle(reading)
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

// Thumbnails share one row: as large as the design allows, smaller when the card is narrow.
export function thumbnailSide(available: number, count: number, gap: number, max: number) {
  if (count < 1 || available <= 0) return max
  return Math.max(1, Math.min(max, Math.floor((available - gap * (count - 1)) / count)))
}
