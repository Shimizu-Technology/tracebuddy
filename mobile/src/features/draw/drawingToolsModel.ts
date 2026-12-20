import { brushSizes, coloringBrushTools, defaultMarkerColor } from '../../../practiceStorageModel'
import type { BrushToolId, PracticeSource, SavedPracticeSession } from '../../../practiceStorageModel'
import type { ArtLevel } from '../../data/catalog'
import { crayons, selectedCrayon } from './crayonShades'

export type DrawBrushId = Exclude<BrushToolId, 'eraser'>
export type StrokeBrushId = Exclude<BrushToolId, 'eraser' | 'fill'>

export const simpleDefaultBrush: StrokeBrushId = 'crayon'
export const simpleDefaultWidth = 16 // 'Big' in brushSizes — broad crayon for a new Simple drawing.
export const standardDefaultBrush: StrokeBrushId = 'marker'
export const standardDefaultWidth = 9 // 'Round' in brushSizes.

export type DrawingToolPreferences = {
  version: 1
  /** Explicitly chosen tool (brush, Fill, or Eraser). Undefined means no tool has been chosen yet. */
  brushToolId?: BrushToolId
  /** Last non-eraser tool, restored when tapping a color while erasing. */
  lastBrush?: DrawBrushId
  /** Last stroke brush (never Fill or Eraser), shown on the Brush tray button and offered as Fill's alternative. */
  lastStrokeBrush?: StrokeBrushId
  /** Explicitly chosen brush size from brushSizes. */
  markerWidth?: number
  /** Explicitly chosen color or shade hex. */
  markerColor?: string
  /** Remembered shade per crayon family index (0..crayons.length - 1). */
  colorChoices?: Record<number, string>
}

export const emptyDrawingToolPreferences: DrawingToolPreferences = { version: 1 }

const validBrushIds = new Set<BrushToolId>(coloringBrushTools.map(({ id }) => id))
const validSizes = new Set<number>(brushSizes.map(({ value }) => value))
const hexColorPattern = /^#[\dA-Fa-f]{6}$/

export function isDrawBrush(id: unknown): id is DrawBrushId {
  return typeof id === 'string' && id !== 'eraser' && validBrushIds.has(id as BrushToolId)
}

export function isStrokeBrush(id: unknown): id is StrokeBrushId {
  return isDrawBrush(id) && id !== 'fill'
}

export function isBrushToolId(id: unknown): id is BrushToolId {
  return typeof id === 'string' && validBrushIds.has(id as BrushToolId)
}

function normalizeColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toUpperCase()
  return hexColorPattern.test(trimmed) ? trimmed : undefined
}

function normalizeColorChoices(value: unknown): Record<number, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const choices: Record<number, string> = {}
  let count = 0
  for (const [key, rawColor] of Object.entries(value as Record<string, unknown>)) {
    const index = Number(key)
    if (!Number.isInteger(index) || index < 0 || index >= crayons.length) continue
    const color = normalizeColor(rawColor)
    if (!color) continue
    choices[index] = color
    count += 1
  }
  return count > 0 ? choices : undefined
}

export function normalizeDrawingToolPreferences(value: unknown): DrawingToolPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...emptyDrawingToolPreferences }
  }
  const candidate = value as Partial<DrawingToolPreferences>
  const brushToolId = isBrushToolId(candidate.brushToolId) ? candidate.brushToolId : undefined
  const lastBrush = isDrawBrush(candidate.lastBrush)
    ? candidate.lastBrush
    : isDrawBrush(brushToolId) ? brushToolId : undefined
  const lastStrokeBrush = isStrokeBrush(candidate.lastStrokeBrush)
    ? candidate.lastStrokeBrush
    : isStrokeBrush(lastBrush) ? lastBrush : isStrokeBrush(brushToolId) ? brushToolId : undefined
  const markerWidth = typeof candidate.markerWidth === 'number' && validSizes.has(candidate.markerWidth)
    ? candidate.markerWidth
    : undefined
  const markerColor = normalizeColor(candidate.markerColor)
  const colorChoices = normalizeColorChoices(candidate.colorChoices)

  return {
    version: 1,
    ...(brushToolId ? { brushToolId } : {}),
    ...(lastBrush ? { lastBrush } : {}),
    ...(lastStrokeBrush ? { lastStrokeBrush } : {}),
    ...(markerWidth !== undefined ? { markerWidth } : {}),
    ...(markerColor ? { markerColor } : {}),
    ...(colorChoices ? { colorChoices } : {}),
  }
}

export function parseDrawingToolPreferences(raw: string | null): DrawingToolPreferences {
  if (!raw) return { ...emptyDrawingToolPreferences }
  try {
    return normalizeDrawingToolPreferences(JSON.parse(raw))
  } catch (error) {
    if ((error as Error)?.name !== 'SyntaxError') throw error
    return { ...emptyDrawingToolPreferences }
  }
}

export function serializeDrawingToolPreferences(preferences: DrawingToolPreferences) {
  return JSON.stringify(normalizeDrawingToolPreferences(preferences))
}

export function pictureLevelFromSource(source: Pick<PracticeSource, 'drawingId'>): ArtLevel | undefined {
  const typed = /^custom-text-tb2:(simple|detailed):/.exec(source.drawingId)
  if (typed) return typed[1] as ArtLevel
  const catalog = /^tb2-(simple|detailed)-/.exec(source.drawingId)
  if (catalog) return catalog[1] as ArtLevel
  return undefined
}

export type ResolvedDrawingTools = {
  brushToolId: BrushToolId
  lastBrush: DrawBrushId
  lastStrokeBrush: StrokeBrushId
  markerWidth: number
  markerColor: string
  colorChoices: Record<number, string>
}

/**
 * Resolves the starting tool, size, color and saved shades for a drawing.
 * - For a new Simple drawing, defaults to a broad crayon (Crayon + Big size) ONLY when no drawing brush
 *   has been chosen yet. Never infers age from household settings.
 * - For a new drawing, maps a saved `'eraser'` back to `lastBrush` so a fresh picture never starts on Eraser.
 * - Preserves the artist's saved brush, size, color, and per-crayon shades.
 * - For an existing saved drawing, keeps that drawing's saved tool/size/color while restoring shades.
 */
export function resolveInitialDrawingTools({
  isNewDrawing,
  level,
  fillAvailable,
  savedSession,
  preferences,
}: {
  isNewDrawing: boolean
  level?: ArtLevel
  fillAvailable: boolean
  savedSession: Pick<SavedPracticeSession, 'brushToolId' | 'markerWidth' | 'markerColor'>
  preferences: DrawingToolPreferences
}): ResolvedDrawingTools {
  const fallbackStrokeBrush: StrokeBrushId = preferences.lastStrokeBrush
    ?? (level === 'simple' ? simpleDefaultBrush : standardDefaultBrush)

  let brushToolId: BrushToolId
  let markerWidth: number
  let markerColor: string

  if (isNewDrawing) {
    const savedTool = preferences.brushToolId === 'eraser' ? preferences.lastBrush : preferences.brushToolId
    const useSimpleBroadCrayon = level === 'simple' && savedTool === undefined
    if (useSimpleBroadCrayon) {
      brushToolId = simpleDefaultBrush
      markerWidth = preferences.markerWidth ?? simpleDefaultWidth
    } else {
      const preferred = savedTool ?? standardDefaultBrush
      // On a new picture that doesn't support Fill, start on a usable brush without overwriting the saved preference.
      brushToolId = preferred === 'fill' && !fillAvailable ? fallbackStrokeBrush : preferred
      markerWidth = preferences.markerWidth ?? standardDefaultWidth
    }
    markerColor = preferences.markerColor ?? defaultMarkerColor
  } else {
    brushToolId = savedSession.brushToolId
    markerWidth = savedSession.markerWidth
    markerColor = savedSession.markerColor
  }

  const lastStrokeBrush: StrokeBrushId = isStrokeBrush(brushToolId)
    ? brushToolId
    : fallbackStrokeBrush

  const lastBrushCandidate: DrawBrushId = isDrawBrush(brushToolId)
    ? brushToolId
    : preferences.lastBrush ?? lastStrokeBrush
  const lastBrush: DrawBrushId = lastBrushCandidate === 'fill' && !fillAvailable
    ? lastStrokeBrush
    : lastBrushCandidate

  const colorChoices: Record<number, string> = {
    ...(preferences.colorChoices ?? {}),
    [selectedCrayon(markerColor)]: markerColor,
  }

  return {
    brushToolId,
    lastBrush,
    lastStrokeBrush,
    markerWidth,
    markerColor,
    colorChoices,
  }
}

export function rememberToolChoice(current: DrawingToolPreferences, brushToolId: BrushToolId): DrawingToolPreferences {
  return normalizeDrawingToolPreferences({
    ...current,
    brushToolId,
    ...(isDrawBrush(brushToolId) ? { lastBrush: brushToolId } : {}),
    ...(isStrokeBrush(brushToolId) ? { lastStrokeBrush: brushToolId } : {}),
  })
}

export function rememberSizeChoice(current: DrawingToolPreferences, markerWidth: number): DrawingToolPreferences {
  return normalizeDrawingToolPreferences({ ...current, markerWidth })
}

export function rememberColorChoice(
  current: DrawingToolPreferences,
  markerColor: string,
  crayonIndex?: number,
  switchedToBrush?: DrawBrushId,
): DrawingToolPreferences {
  const index = crayonIndex ?? selectedCrayon(markerColor)
  const next = normalizeDrawingToolPreferences({
    ...current,
    markerColor,
    colorChoices: { ...(current.colorChoices ?? {}), [index]: markerColor },
  })
  return switchedToBrush ? rememberToolChoice(next, switchedToBrush) : next
}

export type ToolUnavailableReason = 'unsupported-picture' | 'guide-failed' | 'region-limit'

export type ToolAlternative = {
  tool: 'fill'
  reason: ToolUnavailableReason
  message: string
  alternativeBrush: StrokeBrushId
  alternativeLabel: string
}

export function brushLabelFor(id: BrushToolId) {
  return coloringBrushTools.find((tool) => tool.id === id)?.label ?? 'Brush'
}

/**
 * When a tool cannot act (for example Fill on a photo or a region that hit the limit),
 * explain in short, plain, kind words and offer a visual brush alternative instead of a dead button.
 */
export function unavailableToolAlternative(
  reason: ToolUnavailableReason,
  preferredBrush?: StrokeBrushId,
  level?: ArtLevel,
): ToolAlternative {
  const alternativeBrush: StrokeBrushId = preferredBrush
    ?? (level === 'simple' ? simpleDefaultBrush : standardDefaultBrush)
  const name = brushLabelFor(alternativeBrush)
  const message = reason === 'unsupported-picture'
    ? `Fill works on outline pictures. Try ${name} here.`
    : reason === 'guide-failed'
      ? `Fill couldn’t read this picture. Try ${name} instead.`
      : `That spot is too tricky to fill. Try ${name} instead.`
  return {
    tool: 'fill',
    reason,
    message,
    alternativeBrush,
    alternativeLabel: `Use ${name}`,
  }
}
