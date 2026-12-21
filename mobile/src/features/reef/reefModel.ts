import type { PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { hasChildInk } from '../../data/blankPage'
import { bundledAssetLine, bundledLineForSource } from '../../data/catalog'
import { digestReplayPayload } from '../../data/libraryReplay'
import type { PictureLine } from '../../data/pictureLineModel'
import { practiceStickerShapes } from '../../data/practiceStickerShapes'
import { readReefSnapshot, ReefSnapshotTooLargeError } from '../../data/reefSnapshot'
import type { ReefSnapshot } from '../../data/reefSnapshot'
import { theme } from '../../ui/theme'

export type InkCoverage = (strokes: readonly PracticeStroke[]) => boolean

export function hasReefMarks(drawing: Pick<SavedPracticeSession, 'strokes'>, hasCoverage: InkCoverage) {
  return hasChildInk(drawing.strokes) && hasCoverage(drawing.strokes)
}

export type ReefAppearance = ReefSnapshot & { needsPreview: boolean }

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
  let guideRef: ReefSnapshot['guideRef']
  if (showsGuide) {
    const line = bundledLineForSource(source)
    const local = line && await readLine(line)
    if (source.drawingSvg === undefined || local === source.drawingSvg) {
      guideSvg = local
      if (line?.kind === 'asset' && local) guideRef = { drawingId: source.drawingId, revision: digestReplayPayload(local) }
    }
  }

  return {
    document: { strokes, stickers, guideOpacity, guideHidden, stamp },
    guideSvg, guideRef,
    needsPreview: source.kind === 'upload' || Boolean(paperPhoto) || stickers.length !== drawing.stickers.length
      || (showsGuide && Boolean(source.drawingSvg) && guideSvg === undefined),
  }
}

export function snapshotForAppearance({ document, guideSvg, guideRef }: ReefAppearance) {
  return readReefSnapshot({ document, guideSvg: guideRef ? undefined : guideSvg, guideRef })
}

export type PreparedReefAppearance = { kind: 'ready'; appearance: ReefAppearance; snapshot: ReefSnapshot }

export async function prepareReefAppearance(
  drawing: SavedPracticeSession, hasCoverage: InkCoverage, readLine: ReadLine,
): Promise<PreparedReefAppearance | { kind: 'too-large' | 'unavailable' }> {
  const appearance = await reefAppearance(drawing, hasCoverage, readLine)
  if (!appearance) return { kind: 'unavailable' }
  try {
    const snapshot = snapshotForAppearance(appearance)
    return { kind: 'ready', appearance: { ...appearance, document: snapshot.document }, snapshot }
  } catch (error) {
    return { kind: error instanceof ReefSnapshotTooLargeError ? 'too-large' : 'unavailable' }
  }
}

export async function appearanceForSnapshot(snapshot: ReefSnapshot, readLine: ReadLine): Promise<ReefAppearance> {
  const { guideRef } = snapshot
  let { guideSvg } = snapshot
  if (guideRef) {
    const line = bundledAssetLine(guideRef.drawingId)
    const local = line && await readLine(line).catch(() => undefined)
    if (local && digestReplayPayload(local) === guideRef.revision) guideSvg = local
  }
  return { ...snapshot, guideSvg, needsPreview: false }
}

export function reefLayout(width: number, height: number, fontScale: number) {
  const contentWidth = Math.max(1, Math.min(760, width - 2 * theme.space.lg))
  const sceneHeight = Math.min(contentWidth * 0.86, 460, Math.max(150, height * 0.62))
  return {
    contentWidth,
    sceneHeight,
    artworkSide: Math.min(sceneHeight * 0.92, contentWidth * 0.68),
    friendSide: Math.min(sceneHeight * 0.71, contentWidth * 0.39),
    greetDistance: Math.min(contentWidth * 0.10, sceneHeight * 0.26),
    stackedHeader: fontScale >= theme.layout.stackedHeaderFontScale,
  }
}
