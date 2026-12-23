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
  /** Shows the one resident waiting in its bubble: what will swim, before it is sent. */
  preview?: boolean
  /** A cutout couldn't open. The screen then shows it still, where VoiceOver can read what happened. */
  onCutoutFailed?: (id: string) => void
}
