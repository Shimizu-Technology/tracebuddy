import type { ReefPostcard } from '../../data/reefPostcardRecord'
import type { ReefSlot } from '../../data/reefSceneRecord'
import type { ReefAppearance } from './reefModel'

/** Someone who lives in the reef: a screen drawing, or an approved paper cutout. Still postcards are not residents. */
/** `id` stays the same while the same drawing keeps its place, so it carries on swimming from where it was. */
export type ReefResident = { id: string; slot: ReefSlot; entrance: boolean } & (
  | { kind: 'drawing'; appearance: ReefAppearance }
  | { kind: 'cutout'; card: ReefPostcard }
)

export type LivingReefProps = {
  width: number; height: number
  /** The longest side of a drawing in the water. */
  side: number
  residents: readonly ReefResident[]
  /** The open place the swimmer should visit, once the child taps its ripple. */
  greet?: ReefSlot
  /** On a page that scrolls, a drag belongs to the page. */
  onPage?: boolean
  /** Swims to the next place that way. A new `count` is a new request. */
  go?: { direction: 1 | -1; count: number }
  /** The window is now in this place. */
  onPlace?: (place: number) => void
  /** Shows the one resident waiting in its bubble: what will swim, before it is sent. */
  preview?: boolean
  /** A cutout couldn't open. The screen then shows it still, where VoiceOver can read what happened. */
  onCutoutFailed?: (id: string) => void
}
