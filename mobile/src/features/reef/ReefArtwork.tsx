import { DrawingDocument } from '../draw/DrawingDocument'
import type { ReefAppearance } from './reefModel'

/** The child's own marks, still. The reef never shows the tracing outline a drawing was made over (#261). */
export function ReefArtwork({ appearance, side }: { appearance: ReefAppearance; side: number }) {
  return <DrawingDocument side={side} session={appearance.document} transparent />
}
