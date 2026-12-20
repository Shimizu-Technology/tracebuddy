import type { PracticeSticker, PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { hasChildInk } from '../../data/blankPage'
import { bundledLineForSource } from '../../data/catalog'
import type { PictureLine } from '../../data/pictureLineModel'
import { practiceStickerShapes } from '../../data/practiceStickerShapes'
import { theme } from '../../ui/theme'

export type ReefSource = Pick<SavedPracticeSession, 'sessionId' | 'createdAt' | 'updatedAt'>

export function reefSource({ sessionId, createdAt, updatedAt }: ReefSource): ReefSource {
  return { sessionId, createdAt, updatedAt }
}

export function matchesReefSource(source: ReefSource, drawing: ReefSource) {
  return matchesReefDrawing(source, drawing) && source.updatedAt === drawing.updatedAt
}

export function matchesReefDrawing(source: ReefSource, drawing: ReefSource) {
  return source.sessionId === drawing.sessionId && source.createdAt === drawing.createdAt
}

export type InkCoverage = (strokes: readonly PracticeStroke[]) => boolean

export function hasReefMarks(drawing: Pick<SavedPracticeSession, 'strokes'>, hasCoverage: InkCoverage) {
  return hasChildInk(drawing.strokes) && hasCoverage(drawing.strokes)
}

export type ReefAppearance = {
  document: Pick<SavedPracticeSession, 'strokes' | 'guideOpacity' | 'guideHidden' | 'stamp'>
    & { source?: never; paperPhoto?: never; stickers: (Pick<PracticeSticker, 'stickerId' | 'label' | 'x' | 'y' | 'width' | 'height' | 'opacity' | 'rotation'>
      & { kind: 'shape'; svg: string })[] }
  guideSvg?: string
  needsPreview: boolean
}

type ReadLine = (line: PictureLine) => Promise<string | undefined>

export async function reefAppearance(drawing: SavedPracticeSession, hasCoverage: InkCoverage, readLine: ReadLine): Promise<ReefAppearance | null> {
  if (!hasReefMarks(drawing, hasCoverage)) return null
  const { source, paperPhoto, strokes, guideOpacity, guideHidden, stamp } = drawing
  const stickers = drawing.stickers.flatMap(({ stickerId, kind, label, svg, x, y, width, height, opacity, rotation }) => {
    // Older saves contain SVG bytes instead of the shape's catalog ID. Match the exact local artwork.
    const known = kind === 'shape' && practiceStickerShapes.find((shape) => shape.svg === svg)
    return known ? [{ stickerId, kind: 'shape' as const, label, svg: known.svg, x, y, width, height, opacity, rotation }] : []
  })

  const showsGuide = !guideHidden && guideOpacity > 0 && !paperPhoto
  let guideSvg: string | undefined
  if (showsGuide) {
    const line = bundledLineForSource(source)
    const local = line && await readLine(line)
    if (source.drawingSvg === undefined || local === source.drawingSvg) guideSvg = local
  }

  return {
    document: { strokes, stickers, guideOpacity, guideHidden, stamp },
    guideSvg,
    needsPreview: source.kind === 'upload' || Boolean(paperPhoto) || stickers.length !== drawing.stickers.length
      || (showsGuide && Boolean(source.drawingSvg) && guideSvg === undefined),
  }
}

export function reefLayout(width: number, height: number, fontScale: number) {
  const contentWidth = Math.max(1, Math.min(760, width - 2 * theme.space.lg))
  const sceneHeight = Math.min(contentWidth * 0.86, 460, Math.max(150, height * 0.62))
  return {
    contentWidth,
    sceneHeight,
    artworkSide: Math.min(sceneHeight * 0.92, contentWidth * 0.68),
    swimDistance: Math.min(contentWidth * 0.13, sceneHeight * 0.25),
    stackedHeader: fontScale >= theme.layout.stackedHeaderFontScale,
  }
}
