import type { ReefPostcard } from '../../data/reefPostcardRecord'
import type { ReefAppearance } from './reefModel'

/** Someone who lives in the reef: a screen drawing, or an approved paper cutout. Still postcards are not residents. */
/** `id` stays the same while the same drawing swims, so it carries on swimming from where it was. */
export type ReefResident = { id: string; entrance: boolean } & (
  | { kind: 'drawing'; appearance: ReefAppearance }
  | { kind: 'cutout'; card: ReefPostcard }
)

/** `place`: where the window is. `left` and `right`: the places the arrows go to, or -1 at that end of the sea. `far`: seen from afar. */
export type ReefLook = { place: number; left: number; right: number; far: boolean }

export type LivingReefProps = {
  width: number; height: number
  /** The longest side of a drawing in the water. */
  side: number
  residents: readonly ReefResident[]
  /** How many there will be once they have all opened. */
  crowd?: number
  /** On a page that scrolls, a drag belongs to the page. */
  onPage?: boolean
  /** Looks at the sea from far away, or comes back close. Each new object is a new press. */
  zoom?: { far: boolean }
  /** Swims to the next place that way. Each new object is a new press. */
  go?: { direction: 1 | -1 }
  /** The place a press is taking the window to. Quick presses add up, so it can be further on than the next one. */
  onGo?: (place: number) => void
  /** What the window shows has changed. */
  onLook?: (look: ReefLook) => void
  /** A cutout couldn't open. The screen then shows it still, where VoiceOver can read what happened. */
  onCutoutFailed?: (id: string) => void
}

/** This many drawings fit in memory as sharp as the screen. */
const sharpCount = 32

/** The longest side of each drawing's picture, in pixels. `side`: what the screen shows. Twice as many drawings share the same memory. */
export function pixelsFor(count: number, side: number) {
  const steps = Math.max(0, Math.ceil(Math.log2(count / sharpCount)))
  return Math.max(120, Math.ceil(Math.min(720, side) / Math.SQRT2 ** steps))
}
