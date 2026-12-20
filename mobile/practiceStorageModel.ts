import { normalizeStamp } from './finishFindModel'
import type { KeepsakeStamp } from './finishFindModel'

// Pure Previous Work model: input, persistence and SVG rendering share document units.
// 1,000,000 covers all existing native widths (even a 1 pt canvas and legacy
// pixel-to-document migration), with headroom and a finite SVG geometry bound.
export const defaultMarkerColor = '#18243A'
export const maxPracticeStrokeWidth = 1_000_000
export function practiceStrokeWidth(width: number) {
  'worklet'
  return Number.isFinite(width) ? Math.min(maxPracticeStrokeWidth, Math.max(Number.MIN_VALUE, width)) : 1
}

export function documentStrokeWidth(markerWidth: number, multiplier: number, side: number, zoom: number) {
  'worklet'
  return practiceStrokeWidth(markerWidth * multiplier * 1000 / Math.max(1, side) / Math.max(1, zoom))
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export type BrushToolId = 'pencil' | 'marker' | 'crayon' | 'paint' | 'fill' | 'eraser'
export type PracticeStrokeMode = 'draw' | 'erase'

type BrushTool = {
  id: BrushToolId
  label: string
  widthMultiplier: number
  opacity: number
  mode: PracticeStrokeMode
  dasharray?: number[]
}

export type PracticeStroke = {
  path: string
  color: string
  width: number
  opacity: number
  mode: PracticeStrokeMode
  kind?: 'fill'
  blend?: 'multiply'
  dasharray?: number[]
  lessonStep?: number
}

export type PracticeSticker = {
  stickerId: string
  kind: 'shape' | 'image'
  label: string
  x: number
  y: number
  width: number
  height: number
  rotation: number
  opacity: number
  svg?: string
  uri?: string
}

export type PracticeSource = {
  kind: 'drawing' | 'custom' | 'upload'
  drawingId: string
  drawingName: string
  drawingTheme: string
  drawingSvg?: string
  uploadedImage?: UploadedImage
}

export type SavedPracticeSession = {
  version: 2
  sessionId: string
  title: string
  source: PracticeSource
  createdAt: string
  updatedAt: string
  strokes: PracticeStroke[]
  stickers: PracticeSticker[]
  canvasWidth: number
  canvasHeight: number
  guideOpacity: number
  guideOnTop: boolean
  /** The artist hid both guide layers. Absent means visible, as in every older drawing; `guideOpacity` keeps the strength to show again. */
  guideHidden?: true
  markerColor: string
  markerWidth: number
  brushToolId: BrushToolId
  stamp?: KeepsakeStamp
  finishedAt?: string
  lessonFinished?: true
  /** A photo of the child's own drawing, traced On paper. The session has no ink; `source` is the picture traced. */
  paperPhoto?: PaperPhoto
}

export type PaperPhoto = {
  uri: string
  width?: number
  height?: number
}

export type UploadedImage = {
  uri: string
  name: string
  width?: number
  height?: number
}

export const brushTools: BrushTool[] = [
  { id: 'pencil', label: 'Pencil', widthMultiplier: 0.62, opacity: 0.72, mode: 'draw' },
  { id: 'marker', label: 'Marker', widthMultiplier: 1, opacity: 0.9, mode: 'draw' },
  { id: 'crayon', label: 'Crayon', widthMultiplier: 1.35, opacity: 0.62, mode: 'draw', dasharray: [1, 5] },
  { id: 'paint', label: 'Paint', widthMultiplier: 2.05, opacity: 0.42, mode: 'draw' },
  { id: 'eraser', label: 'Eraser', widthMultiplier: 2.2, opacity: 1, mode: 'erase' },
]

export const watercolorOpacity = 0.72
export const coloringBrushTools: BrushTool[] = [
  { ...brushTools[1], opacity: 1 },
  brushTools[2],
  { ...brushTools[3], label: 'Watercolor', opacity: watercolorOpacity },
  brushTools[0],
  { id: 'fill', label: 'Fill', widthMultiplier: 1, opacity: 1, mode: 'draw' },
  brushTools[4],
]

export const brushSizes = [
  { label: 'Fine', value: 5 },
  { label: 'Round', value: 9 },
  { label: 'Big', value: 16 },
  // Twice Big, for coloring in large areas quickly.
  { label: 'Huge', value: 32 },
] as const

export function normalizeSavedPracticeStroke(value: unknown): PracticeStroke | null {
  if (!value || typeof value !== 'object') return null
  const stroke = value as Partial<PracticeStroke>
  if (typeof stroke.path !== 'string' || !stroke.path.startsWith('M ')) return null
  if (typeof stroke.width !== 'number' || !Number.isFinite(stroke.width) || stroke.width <= 0) return null
  const fill = stroke.kind === 'fill' && stroke.mode !== 'erase'

  return {
    ...(fill ? { kind: 'fill' } : {}),
    ...(stroke.blend === 'multiply' && !fill && stroke.mode !== 'erase' ? { blend: 'multiply' } : {}),
    ...(typeof stroke.lessonStep === 'number' && Number.isSafeInteger(stroke.lessonStep) && stroke.lessonStep >= 0
      ? { lessonStep: stroke.lessonStep } : {}),
    path: stroke.path,
    color: typeof stroke.color === 'string' ? stroke.color : defaultMarkerColor,
    width: practiceStrokeWidth(stroke.width),
    opacity: typeof stroke.opacity === 'number' && Number.isFinite(stroke.opacity) ? clamp(stroke.opacity, 0.05, 1) : 0.9,
    mode: stroke.mode === 'erase' ? 'erase' : 'draw',
    dasharray: Array.isArray(stroke.dasharray) && stroke.dasharray.every((item) => typeof item === 'number' && Number.isFinite(item)) ? stroke.dasharray : undefined,
  }
}

function normalizeSavedPracticeSticker(value: unknown): PracticeSticker | null {
  if (!value || typeof value !== 'object') return null
  const sticker = value as Partial<PracticeSticker>
  if (typeof sticker.stickerId !== 'string' || typeof sticker.label !== 'string') return null
  if (sticker.kind !== 'shape' && sticker.kind !== 'image') return null
  if (typeof sticker.x !== 'number' || typeof sticker.y !== 'number' || typeof sticker.width !== 'number' || typeof sticker.height !== 'number') return null
  if (!Number.isFinite(sticker.x) || !Number.isFinite(sticker.y) || !Number.isFinite(sticker.width) || !Number.isFinite(sticker.height)) return null
  if (sticker.kind === 'shape' && typeof sticker.svg !== 'string') return null
  if (sticker.kind === 'image' && typeof sticker.uri !== 'string') return null

  return {
    stickerId: sticker.stickerId,
    kind: sticker.kind,
    label: sticker.label,
    x: clamp(sticker.x, -200, 1200),
    y: clamp(sticker.y, -200, 1200),
    width: clamp(sticker.width, 24, 1000),
    height: clamp(sticker.height, 24, 1000),
    rotation: typeof sticker.rotation === 'number' && Number.isFinite(sticker.rotation) ? sticker.rotation : 0,
    opacity: typeof sticker.opacity === 'number' && Number.isFinite(sticker.opacity) ? clamp(sticker.opacity, 0.08, 1) : 0.88,
    svg: sticker.kind === 'shape' ? sticker.svg : undefined,
    uri: sticker.kind === 'image' ? sticker.uri : undefined,
  }
}

export function makePracticeSessionTitle(source: PracticeSource) {
  return source.kind === 'custom' ? `${source.drawingName} practice` : source.drawingName
}

export function normalizePracticeSource(value: unknown): PracticeSource | null {
  if (!value || typeof value !== 'object') return null
  const source = value as Partial<PracticeSource>
  if (source.kind !== 'drawing' && source.kind !== 'custom' && source.kind !== 'upload') return null
  if (typeof source.drawingId !== 'string' || typeof source.drawingName !== 'string' || typeof source.drawingTheme !== 'string') return null

  return {
    kind: source.kind,
    drawingId: source.drawingId,
    drawingName: source.drawingName,
    drawingTheme: source.drawingTheme,
    drawingSvg: typeof source.drawingSvg === 'string' ? source.drawingSvg : undefined,
    uploadedImage: source.kind === 'upload' && source.uploadedImage && typeof source.uploadedImage === 'object' && typeof source.uploadedImage.uri === 'string'
      ? {
          uri: source.uploadedImage.uri,
          name: typeof source.uploadedImage.name === 'string' ? source.uploadedImage.name : source.drawingName,
          width: typeof source.uploadedImage.width === 'number' && Number.isFinite(source.uploadedImage.width) ? source.uploadedImage.width : undefined,
          height: typeof source.uploadedImage.height === 'number' && Number.isFinite(source.uploadedImage.height) ? source.uploadedImage.height : undefined,
        }
      : undefined,
  }
}

function positiveSize(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function normalizePaperPhoto(value: unknown): PaperPhoto | undefined {
  if (!value || typeof value !== 'object') return undefined
  const photo = value as Partial<PaperPhoto>
  if (typeof photo.uri !== 'string' || !photo.uri) return undefined
  const width = positiveSize(photo.width)
  const height = positiveSize(photo.height)
  return { uri: photo.uri, ...(width ? { width } : {}), ...(height ? { height } : {}) }
}

/**
 * A missing edit date stays unknown even when creation is dated. Restore cannot infer edit order from creation.
 * Use a stable sentinel instead of "now": that would change the record each time it is read, so an editor that opened it
 * would see someone else's drawing, and it would jump to the top of the gallery on every load. Real dates are kept.
 */
export const undatedDrawingTime = new Date(0).toISOString()

const dayMs = 24 * 60 * 60 * 1000
const maxTime = 8.64e15

/**
 * The one spelling of a saved time, so a time with an offset names the same archive as everywhere else. An imported time at
 * the end of what a date can hold moves back two days, which leaves room for later edits. Anything that isn't a time stays.
 */
export function savedTime(value: string) {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return value
  return new Date(time > maxTime - dayMs ? maxTime - 2 * dayMs : time).toISOString()
}

/** The moment after a saved time. */
export const momentAfter = (value: string) => Date.parse(savedTime(value)) + 1

function savedDates(session: Partial<SavedPracticeSession>) {
  const created = typeof session.createdAt === 'string' ? savedTime(session.createdAt) : undefined
  const updated = typeof session.updatedAt === 'string' ? savedTime(session.updatedAt) : undefined
  return { createdAt: created ?? updated ?? undatedDrawingTime, updatedAt: updated ?? undatedDrawingTime }
}

export function normalizeSavedPracticeSession(value: unknown): SavedPracticeSession | null {
  if (!value || typeof value !== 'object') return null
  const session = value as Partial<SavedPracticeSession>
  const source = normalizePracticeSource(session.source)
  if (!source || typeof session.sessionId !== 'string') return null

  const strokes = Array.isArray(session.strokes)
    ? session.strokes.map(normalizeSavedPracticeStroke).filter((stroke): stroke is PracticeStroke => Boolean(stroke))
    : []
  const stickers = Array.isArray(session.stickers)
    ? session.stickers.map(normalizeSavedPracticeSticker).filter((sticker): sticker is PracticeSticker => Boolean(sticker))
    : []
  const paperPhoto = normalizePaperPhoto(session.paperPhoto)

  return {
    version: 2,
    ...(session.lessonFinished === true ? { lessonFinished: true } : {}),
    ...(paperPhoto ? { paperPhoto } : {}),
    stamp: normalizeStamp(session.stamp),
    finishedAt: typeof session.finishedAt === 'string' && Number.isFinite(Date.parse(session.finishedAt)) ? session.finishedAt : undefined,
    sessionId: session.sessionId,
    title: typeof session.title === 'string' ? session.title : makePracticeSessionTitle(source),
    source,
    ...savedDates(session),
    strokes,
    stickers,
    canvasWidth: typeof session.canvasWidth === 'number' && Number.isFinite(session.canvasWidth) ? Math.max(1, session.canvasWidth) : 1000,
    canvasHeight: typeof session.canvasHeight === 'number' && Number.isFinite(session.canvasHeight) ? Math.max(1, session.canvasHeight) : 1000,
    guideOpacity: typeof session.guideOpacity === 'number' && Number.isFinite(session.guideOpacity) ? clamp(session.guideOpacity, 0.08, 0.66) : 0.24,
    guideOnTop: typeof session.guideOnTop === 'boolean' ? session.guideOnTop : true,
    ...(session.guideHidden === true ? { guideHidden: true } : {}),
    markerColor: typeof session.markerColor === 'string' ? session.markerColor : defaultMarkerColor,
    markerWidth: typeof session.markerWidth === 'number' && Number.isFinite(session.markerWidth) ? session.markerWidth : 9,
    brushToolId: session.brushToolId && coloringBrushTools.some((tool) => tool.id === session.brushToolId) ? session.brushToolId : 'marker',
  }
}

