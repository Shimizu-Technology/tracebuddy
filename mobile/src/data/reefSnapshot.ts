import { normalizeStamp } from '../../finishFindModel'
import { normalizeSavedPracticeStroke } from '../../practiceStorageModel'
import type { PracticeSticker, PracticeStroke, SavedPracticeSession } from '../../practiceStorageModel'
import { practiceStickerShapes } from './practiceStickerShapes'

export type ReefSnapshot = {
  document: Pick<SavedPracticeSession, 'strokes' | 'guideOpacity' | 'guideHidden' | 'stamp'>
    & { source?: never; paperPhoto?: never; stickers: (Pick<PracticeSticker, 'stickerId' | 'label' | 'x' | 'y' | 'width' | 'height' | 'opacity' | 'rotation'>
      & { kind: 'shape'; svg: string })[] }
  guideSvg?: string
  guideRef?: { drawingId: string; revision: string }
}

// At most two snapshots in one AsyncStorage row. Leave room for UTF-8 and the source metadata.
const maxSnapshotLength = 256 * 1024
export const maxReefRecordLength = 2 * maxSnapshotLength + 8 * 1024

export class ReefSnapshotTooLargeError extends Error {}

const vectorPath = /^[MmLlHhVvCcSsQqTtAaZzEe0-9+.,\s-]+$/
const color = /^(?:#[0-9a-f]{3,8}|[a-z]{1,24}|rgba?\([\d.,%\s]+\))$/i
const guideTags = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect', 'text'])
const guideAttributes = new Set([
  'xmlns', 'viewBox', 'width', 'height', 'fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
  'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'fill-opacity', 'stroke-opacity', 'transform',
  'd', 'points', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'text-anchor', 'font-family', 'font-size', 'font-weight',
])

/** The live preview already checks the bundled guide. When reading saved bytes, allow only its vector/text vocabulary. */
function isVectorGuide(svg: string) {
  const markup = svg.match(/<[^<>]+>/g) ?? []
  if (!svg.startsWith('<svg ') || !svg.trimEnd().endsWith('</svg>') || svg.replace(/<[^<>]+>/g, '').includes('<')) return false
  return markup.every((tag) => {
    const parts = /^<\/?([a-z]+)((?:\s+[\w-]+="[^"<>]*")*)\s*\/?>$/.exec(tag)
    if (!parts || !guideTags.has(parts[1])) return false
    return [...parts[2].matchAll(/([\w-]+)="([^"]*)"/g)].every(([, name, value]) =>
      guideAttributes.has(name) && (name === 'xmlns' ? value === 'http://www.w3.org/2000/svg' : /^[\w\s#,().%+:-]*$/.test(value))
      && !/url\s*\(|:|&/i.test(name === 'xmlns' ? '' : value))
  })
}

function safeStroke(value: unknown): PracticeStroke {
  const stroke = normalizeSavedPracticeStroke(value)
  if (!stroke || !vectorPath.test(stroke.path) || !color.test(stroke.color)) throw new Error('Invalid reef stroke')
  const { dasharray, ...mark } = stroke
  return dasharray === undefined ? mark : { ...mark, dasharray }
}

function safeSticker(value: unknown, index: number): ReefSnapshot['document']['stickers'][number] {
  const { kind, svg, x, y, width, height, opacity, rotation } = value as Partial<PracticeSticker>
  const shape = kind === 'shape' && practiceStickerShapes.find((known) => known.svg === svg)
  if (!shape || ![x, y, width, height, opacity, rotation].every(Number.isFinite)) throw new Error('Invalid reef sticker')
  return { kind: 'shape', stickerId: String(index), label: shape.label, svg: shape.svg, x: x!, y: y!, width: width!, height: height!, opacity: opacity!, rotation: rotation! }
}

/** Strip extra fields at both boundaries. A snapshot contains only renderable ink and trusted vector decorations. */
export function readReefSnapshot(value: unknown): ReefSnapshot {
  if (JSON.stringify(value).length > maxSnapshotLength) throw new ReefSnapshotTooLargeError('Reef snapshot is too large')
  const { document, guideSvg, guideRef } = value as ReefSnapshot
  const { strokes, stickers, guideOpacity, guideHidden, stamp } = document
  if (!Array.isArray(strokes) || !strokes.length || !Array.isArray(stickers)
    || !Number.isFinite(guideOpacity) || guideOpacity < 0 || guideOpacity > 1
    || (guideSvg !== undefined && (typeof guideSvg !== 'string' || !isVectorGuide(guideSvg)))) throw new Error('Invalid reef snapshot')
  if (guideRef !== undefined && (!guideRef || guideSvg !== undefined
    || typeof guideRef.drawingId !== 'string' || !/^tb2-(simple|detailed)-[a-z0-9-]{1,128}$/.test(guideRef.drawingId)
    || typeof guideRef.revision !== 'string' || !/^[a-f0-9]{16}-\d{1,7}$/.test(guideRef.revision))) throw new Error('Invalid reef guide reference')
  return {
    document: {
      strokes: strokes.map(safeStroke), stickers: stickers.map(safeSticker),
      guideOpacity, guideHidden: guideHidden === true ? true : undefined, stamp: normalizeStamp(stamp),
    },
    guideSvg,
    guideRef: guideRef && { drawingId: guideRef.drawingId, revision: guideRef.revision },
  }
}

/**
 * A snapshot made from a drawing (#248, round 12). It is written as read here, with its defaults filled in, so its size is
 * checked as written too: the strict reader checks that same form when the record is read back.
 */
export function newReefSnapshot(value: unknown): ReefSnapshot {
  const snapshot = readReefSnapshot(value)
  if (JSON.stringify(snapshot).length > maxSnapshotLength) throw new ReefSnapshotTooLargeError('Reef snapshot is too large')
  return snapshot
}

/**
 * Whether two drawings are the same to a child: the same marks, not made on two different pictures. The outline's lines never
 * show (#261), so fading, hiding or showing them is not a change to ask about: a drawing in the reef keeps the paper it was
 * sent with. Words in a font give no shape.
 */
export function sameSnapshot(left: ReefSnapshot, right: ReefSnapshot) {
  const marks = ({ document: { strokes, stickers, stamp } }: ReefSnapshot) => JSON.stringify([strokes, stickers, stamp])
  const picture = ({ guideSvg }: ReefSnapshot) => guideSvg && !/<text\b/i.test(guideSvg) ? guideSvg : undefined
  const [before, after] = [picture(left), picture(right)]
  return marks(left) === marks(right) && (!before || !after || before === after)
}
