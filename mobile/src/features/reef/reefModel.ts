import type { PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { hasChildInk } from '../../data/blankPage'
import { bundledAssetLine, bundledLineForSource } from '../../data/catalog'
import { digestReplayPayload } from '../../data/libraryReplay'
import type { PictureLine } from '../../data/pictureLineModel'
import { practiceStickerShapes } from '../../data/practiceStickerShapes'
import { newReefSnapshot, ReefSnapshotTooLargeError } from '../../data/reefSnapshot'
import type { ReefSnapshot } from '../../data/reefSnapshot'
import { theme } from '../../ui/theme'

export type InkCoverage = (strokes: readonly PracticeStroke[]) => boolean

export function hasReefMarks(drawing: Pick<SavedPracticeSession, 'strokes'>, hasCoverage: InkCoverage) {
  return hasChildInk(drawing.strokes) && hasCoverage(drawing.strokes)
}

/**
 * `guideSvg`: the line art the child drew over, read back only if it is still the same art. Its lines are never shown.
 * Its shape holds loose marks and Fill together (paperBody.ts). `pictureId`: which picture that is, which decides how the drawing moves. A
 * drawing on paper of its own has none, since a child who hid the fish may have drawn an arrow. Not stored.
 */
export type ReefAppearance = ReefSnapshot & { needsPreview: boolean; pictureId?: string }

/** What the child drew that still shows: each Fill takes away what was under it, instead of coloring it. */
export function withoutCovered(strokes: readonly PracticeStroke[]): PracticeStroke[] {
  return strokes.map((stroke) => stroke.kind === 'fill' ? { ...stroke, mode: 'erase' } : stroke)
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

  // A hidden outline can mean the child drew something else, so the picture is left out. Unless they used Fill: those colors
  // are the picture's own parts, and would be loose patches without it.
  const isOnPicture = !paperPhoto && ((!guideHidden && guideOpacity > 0) || strokes.some(({ kind }) => kind === 'fill'))
  let guideSvg: string | undefined
  let guideRef: ReefSnapshot['guideRef']
  if (isOnPicture) {
    const line = bundledLineForSource(source)
    const local = line && await readLine(line)
    if (source.drawingSvg === undefined || local === source.drawingSvg) {
      guideSvg = local
      if (line?.kind === 'asset' && local) guideRef = { drawingId: source.drawingId, revision: digestReplayPayload(local) }
    }
  }

  return {
    document: { strokes, stickers, guideOpacity, guideHidden, stamp }, guideSvg, guideRef, pictureId: guideSvg ? source.drawingId : undefined,
    // The outline never shows in the reef (#261), so one that can't be read is no reason to ask first.
    needsPreview: source.kind === 'upload' || Boolean(paperPhoto) || stickers.length !== drawing.stickers.length,
  }
}

export function snapshotForAppearance({ document, guideSvg, guideRef }: ReefAppearance) {
  return newReefSnapshot({ document, guideSvg: guideRef ? undefined : guideSvg, guideRef })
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

export async function appearanceForSnapshot(snapshot: ReefSnapshot, readLine: ReadLine, pictureId = snapshot.guideRef?.drawingId): Promise<ReefAppearance> {
  const { guideRef } = snapshot
  let { guideSvg } = snapshot
  if (guideRef) {
    const line = bundledAssetLine(guideRef.drawingId)
    const local = line && await readLine(line).catch(() => undefined)
    if (local && digestReplayPayload(local) === guideRef.revision) guideSvg = local
  }
  return { ...snapshot, guideSvg, pictureId: guideSvg ? pictureId : undefined, needsPreview: false }
}

export function reefLayout(width: number, height: number, fontScale: number) {
  const contentWidth = Math.max(1, Math.min(960, width - 2 * theme.space.lg))
  const sceneHeight = Math.min(contentWidth * 0.95, 640, Math.max(150, height * 0.62))
  return {
    contentWidth,
    sceneHeight,
    /** The longest side of a drawing while it swims, and while it waits in its bubble. */
    swimmerSide: Math.min(sceneHeight * 0.4, contentWidth * 0.34),
    previewSide: Math.min(sceneHeight * 0.66, contentWidth * 0.6),
    friendSide: Math.min(sceneHeight * 0.71, contentWidth * 0.39),
    /** The longest side of a drawing in the full-screen sea: big enough to know it, small enough that the sea is big. */
    roamSide: Math.min(width, height) * 0.2 + 58,
    stackedHeader: fontScale >= theme.layout.stackedHeaderFontScale,
  }
}
