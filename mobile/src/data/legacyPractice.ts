import { createTextDrawing, drawingById } from '../../../shared'
import { brushTools, defaultMarkerColor, makePracticeSessionTitle, maxPracticeStrokeWidth, normalizeSavedPracticeStroke, practiceStrokeWidth, undatedDrawingTime } from '../../practiceStorageModel'
import type { BrushToolId, PracticeSource, PracticeStroke, SavedPracticeSession } from '../../practiceStorageModel'
import { canUseDrawingRecordFile } from './drawingRecords'
import { makePracticeSource } from './practiceSource'
import { legacyPracticeAutosavePrefix } from './storageKeys'

export function historicalLegacyPracticeSessionId(storageKey: string) {
  const suffix = storageKey.slice(legacyPracticeAutosavePrefix.length).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150)
  return suffix ? `legacy-${suffix}` : undefined
}

export function isHistoricalLegacyPracticeSessionId(id: string) {
  return /^legacy-[a-zA-Z0-9._-]{1,150}$/.test(id)
}

export function legacyPracticeSessionId(storageKey: string) {
  const historicalId = historicalLegacyPracticeSessionId(storageKey)
  if (historicalId && canUseDrawingRecordFile(historicalId)) return historicalId

  // Uppercase letters take three bytes in a record filename. Keep a readable
  // prefix and distinguish long legacy keys that share it.
  let hash = 2166136261
  for (let i = 0; i < storageKey.length; i += 1) hash = Math.imul(hash ^ storageKey.charCodeAt(i), 16777619)
  return `${historicalId?.slice(0, 70) ?? 'legacy-empty'}-${(hash >>> 0).toString(36)}`
}

function isLegacyUploadAutosaveKey(storageKey: string) {
  return storageKey.slice(legacyPracticeAutosavePrefix.length).startsWith('uploaded_')
}

function scaleLegacyPathValue(value: number, axis: 'x' | 'y' | 'none', scaleX: number, scaleY: number) {
  const scaled = axis === 'x' ? value * scaleX : axis === 'y' ? value * scaleY : value
  return String(Math.round(scaled * 100) / 100)
}

function legacyPathAxisForCommand(command: string, valueIndex: number): 'x' | 'y' | 'none' {
  const commandType = command.toUpperCase()
  if (commandType === 'H') return 'x'
  if (commandType === 'V') return 'y'
  if (commandType === 'A') {
    const arcAxes: Array<'x' | 'y' | 'none'> = ['x', 'y', 'none', 'none', 'none', 'x', 'y']
    return arcAxes[valueIndex % arcAxes.length]
  }
  if (commandType === 'Z') return 'none'
  return valueIndex % 2 === 0 ? 'x' : 'y'
}

function scaleLegacyPracticePath(path: string, scaleX: number, scaleY: number) {
  const tokens = path.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)
  if (!tokens) return path

  let activeCommand = ''
  let commandValueIndex = 0

  return tokens.map((token) => {
    if (/^[a-zA-Z]$/.test(token)) {
      activeCommand = token
      commandValueIndex = 0
      return token
    }

    const value = Number(token)
    if (!Number.isFinite(value)) return token
    const axis = legacyPathAxisForCommand(activeCommand, commandValueIndex)
    commandValueIndex += 1
    return scaleLegacyPathValue(value, axis, scaleX, scaleY)
  }).join(' ')
}

function scaleLegacyPracticeStroke(stroke: PracticeStroke, scaleX: number, scaleY: number): PracticeStroke {
  return {
    ...stroke,
    path: scaleLegacyPracticePath(stroke.path, scaleX, scaleY),
    width: practiceStrokeWidth(stroke.width * Math.min(scaleX, scaleY)),
  }
}

function legacyPathParts(path: string) {
  const tokens = path.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []
  let command = ''
  let index = 0
  const values: Array<{ axis: 'x' | 'y' | 'none'; value: number }> = []
  for (const token of tokens) {
    if (/^[a-zA-Z]$/.test(token)) {
      command = token
      index = 0
    } else {
      values.push({ axis: legacyPathAxisForCommand(command, index), value: Number(token) })
      index += 1
    }
  }
  return values
}

/** The scales `factor` can have when `raw` became `published` under the upgrade's rounding to hundredths. */
function scaleRange(raw: number, published: number): [number, number] | null {
  if (raw === 0) return published === 0 ? [0, Number.POSITIVE_INFINITY] : null
  const low = (published - 0.005) / raw
  const high = (published + 0.005) / raw
  return raw > 0 ? [low, high] : [high, low]
}

/**
 * True when `existing` is the legacy row `legacyRaw` upgraded at some other screen size: every field matches the
 * upgrade `upgraded` except stroke coordinates and widths, and those are exactly what the upgrade rule gives from
 * the raw row at one canvas size. Each axis's possible scale is read from the raw coordinates (rounded to
 * hundredths); a width must then be the raw width times the smaller of the two axis scales, within the cap. Needs
 * several distinct raw coordinates per axis and a narrow scale, so a different drawing is never mistaken for the
 * same one (a wrong match would drop real work; a missed one keeps both). Anything ambiguous is a different version.
 */
export function sameLegacyUpgradeAtAnotherScale(existing: SavedPracticeSession, upgraded: SavedPracticeSession, legacyRaw: string) {
  let parsed: { strokes?: unknown }
  try { parsed = JSON.parse(legacyRaw) as { strokes?: unknown } } catch { return false }
  if (!parsed || !Array.isArray(parsed.strokes)) return false
  const rawStrokes = parsed.strokes.map(normalizeSavedPracticeStroke)
  if (existing.strokes.length === 0 || rawStrokes.length !== existing.strokes.length || existing.strokes.length !== upgraded.strokes.length) return false
  const withoutGeometry = (session: SavedPracticeSession) =>
    JSON.stringify({ ...session, strokes: session.strokes.map((stroke) => ({ ...stroke, path: '', width: 0 })) })
  if (withoutGeometry(existing) !== withoutGeometry(upgraded)) return false
  const range = { x: [0, Number.POSITIVE_INFINITY], y: [0, Number.POSITIVE_INFINITY] }
  const distinct = { x: new Set<number>(), y: new Set<number>() }
  let widthScale: number | undefined
  for (let i = 0; i < rawStrokes.length; i += 1) {
    const rawStroke = rawStrokes[i]
    if (!rawStroke) return false
    const width = existing.strokes[i].width
    if (width < maxPracticeStrokeWidth && width > Number.MIN_VALUE) widthScale ??= width / rawStroke.width
    const source = legacyPathParts(rawStroke.path)
    const published = legacyPathParts(existing.strokes[i].path)
    if (source.length !== published.length) return false
    for (let j = 0; j < source.length; j += 1) {
      const { axis, value } = source[j]
      const result = published[j].value
      if (!Number.isFinite(value) || !Number.isFinite(result)) return false
      if (axis === 'none') {
        if (Number(scaleLegacyPathValue(value, 'none', 1, 1)) !== result) return false
        continue
      }
      const scales = scaleRange(value, result)
      if (!scales) return false
      if (value !== 0) distinct[axis].add(value)
      range[axis] = [Math.max(range[axis][0], scales[0]), Math.min(range[axis][1], scales[1])]
      if (range[axis][0] > range[axis][1]) return false
    }
  }
  if (distinct.x.size < 3 || distinct.y.size < 3) return false
  // The upgrade scales widths by the smaller axis scale. It lies between these bounds.
  const low = Math.min(range.x[0], range.y[0])
  const high = Math.min(range.x[1], range.y[1])
  if (!(low > 0) || !Number.isFinite(high) || high - low > 0.01 * low) return false
  // An uncapped width fixes the smaller scale. Try each axis as the smaller one and reproduce the complete
  // paths, including command positions. Independent per-stroke bounds could discard an edit to just one line.
  const smaller = widthScale ?? (low + high) / 2
  if (!Number.isFinite(smaller) || smaller <= 0) return false
  const otherScale = ([min, max]: number[]) => (Math.max(smaller, min) + max) / 2
  function matches(x: number, y: number) {
    return rawStrokes.every((stroke, i) => {
      if (!stroke) return false
      const scaled = scaleLegacyPracticeStroke(stroke, x, y)
      const saved = existing.strokes[i]
      return scaled.path === saved.path && Math.abs(scaled.width - saved.width) <= saved.width * Number.EPSILON * 4
    })
  }
  return matches(smaller, otherScale(range.y)) || matches(otherScale(range.x), smaller)
}

function legacyPracticeSource(drawingId: string, drawingName: string, storageKey: string): PracticeSource {
  const libraryDrawing = !isLegacyUploadAutosaveKey(storageKey) ? drawingById(drawingId) : null
  if (libraryDrawing) return makePracticeSource(libraryDrawing, null)

  const customDrawing = createTextDrawing(drawingName)
  return {
    kind: 'custom',
    drawingId: `${legacyPracticeSessionId(storageKey)}-source`,
    drawingName,
    drawingTheme: isLegacyUploadAutosaveKey(storageKey) ? 'Legacy upload · image unavailable' : 'Saved practice',
    drawingSvg: customDrawing.svg,
  }
}

export function normalizeLegacyPracticeAutosave(value: unknown, storageKey: string, legacyCanvasSize: { width: number; height: number }): SavedPracticeSession | null {
  if (!value || typeof value !== 'object') return null
  const session = value as {
    drawingId?: unknown
    drawingName?: unknown
    updatedAt?: unknown
    strokes?: unknown
    guideOpacity?: unknown
    guideOnTop?: unknown
    markerColor?: unknown
    markerWidth?: unknown
    brushToolId?: unknown
  }
  if (typeof session.drawingId !== 'string' || typeof session.drawingName !== 'string') return null

  const scaleX = 1000 / Math.max(1, legacyCanvasSize.width)
  const scaleY = 1000 / Math.max(1, legacyCanvasSize.height)
  const strokes = Array.isArray(session.strokes)
    ? session.strokes
        .map(normalizeSavedPracticeStroke)
        .filter((stroke): stroke is PracticeStroke => Boolean(stroke))
        .map((stroke) => scaleLegacyPracticeStroke(stroke, scaleX, scaleY))
    : []
  if (!Array.isArray(session.strokes) || strokes.length === 0 || strokes.length !== session.strokes.length) return null

  const source = legacyPracticeSource(session.drawingId, session.drawingName, storageKey)
  const updatedAt = typeof session.updatedAt === 'string' && Number.isFinite(Date.parse(session.updatedAt))
    ? session.updatedAt
    : undatedDrawingTime

  return {
    version: 2,
    sessionId: legacyPracticeSessionId(storageKey),
    title: makePracticeSessionTitle(source),
    source,
    createdAt: updatedAt,
    updatedAt,
    strokes,
    stickers: [],
    canvasWidth: 1000,
    canvasHeight: 1000,
    guideOpacity: typeof session.guideOpacity === 'number' ? Math.min(0.66, Math.max(0.08, session.guideOpacity)) : 0.24,
    guideOnTop: typeof session.guideOnTop === 'boolean' ? session.guideOnTop : true,
    markerColor: typeof session.markerColor === 'string' ? session.markerColor : defaultMarkerColor,
    markerWidth: typeof session.markerWidth === 'number' ? session.markerWidth : 9,
    brushToolId: typeof session.brushToolId === 'string' && brushTools.some((tool) => tool.id === session.brushToolId) ? session.brushToolId as BrushToolId : 'marker',
  }
}
