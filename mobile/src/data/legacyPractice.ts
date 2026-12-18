import { createTextDrawing, drawingById } from '../../../shared'
import { brushTools, defaultMarkerColor, makePracticeSessionTitle, normalizeSavedPracticeStroke, practiceStrokeWidth, undatedDrawingTime } from '../../practiceStorageModel'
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

/**
 * Whether this key's drawing ID can't come from another legacy key. The short form replaces other characters with
 * `_` and keeps only 150, so another key can share it unless this key has fewer than 150 safe characters and no `_`.
 * Such an ID can belong to a different row, so a record there counts as this row's only when its content proves
 * it. The long form ends in a hash of the whole key, which the existing ID scheme already relies on being this key's.
 */
export function legacyIdBelongsToKeyAlone(storageKey: string) {
  if (!storageKey.startsWith(legacyPracticeAutosavePrefix)) return false
  const historicalId = historicalLegacyPracticeSessionId(storageKey)
  if (!historicalId) return false
  if (!canUseDrawingRecordFile(historicalId)) return true
  return /^[a-zA-Z0-9.-]{1,149}$/.test(storageKey.slice(legacyPracticeAutosavePrefix.length))
}

/**
 * The previous app (before the hashed canonical form) gave a custom or uploaded picture the source ID
 * `${historical ID}-source` and stored the record at the historical ID. That record is this row's upgrade with that
 * one field changed. Null when the two forms are the same or the upgrade has no such source.
 */
export function previousAppLegacySource(upgraded: SavedPracticeSession, storageKey: string): SavedPracticeSession | null {
  const historicalId = historicalLegacyPracticeSessionId(storageKey)
  const canonicalId = legacyPracticeSessionId(storageKey)
  if (!historicalId || historicalId === canonicalId) return null
  if (upgraded.source.kind !== 'custom' || upgraded.source.drawingId !== `${canonicalId}-source`) return null
  return { ...upgraded, sessionId: historicalId, source: { ...upgraded.source, drawingId: `${historicalId}-source` } }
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

/** Every whole-point canvas side whose scale (1000 / side) lies in `[low, high]`, or null when unbounded or too many. */
function canvasSides([low, high]: number[]) {
  if (!(low > 0) || !Number.isFinite(high)) return null
  const from = Math.max(1, Math.ceil(1000 / high - 1e-9))
  const to = Math.floor(1000 / low + 1e-9)
  if (to < from || to - from > 50) return null
  return Array.from({ length: to - from + 1 }, (_, index) => from + index)
}

/**
 * True when `existing` is the legacy row `legacyRaw` upgraded at some other screen size: every field matches the
 * upgrade `upgraded` except stroke coordinates and widths, and those are exactly what the upgrade rule gives from
 * the raw row at one canvas size. The upgrade divides 1000 by a whole number of points per axis (the window less
 * fixed margins), so the raw coordinates narrow each axis to a few whole sizes. Each size that reproduces every
 * path must also reproduce every width: unchanged or ambiguous geometry never explains a width away. Needs several
 * distinct raw coordinates per axis, so a different drawing is never mistaken for the same one (a wrong match
 * would drop real work; a missed one keeps both). Anything ambiguous is a different version.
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
  const sameWidth = (left: number, right: number) => Math.abs(left - right) <= right * Number.EPSILON * 4
  // The same paths as this upgrade: the same size, so any other width is an edit.
  if (existing.strokes.every((stroke, i) => stroke.path === upgraded.strokes[i].path)) {
    return existing.strokes.every((stroke, i) => sameWidth(stroke.width, upgraded.strokes[i].width))
  }
  const range = { x: [0, Number.POSITIVE_INFINITY], y: [0, Number.POSITIVE_INFINITY] }
  const distinct = { x: new Set<number>(), y: new Set<number>() }
  for (let i = 0; i < rawStrokes.length; i += 1) {
    const rawStroke = rawStrokes[i]
    if (!rawStroke) return false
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
  const widths = canvasSides(range.x)
  const heights = canvasSides(range.y)
  if (!widths || !heights) return false
  let explained = false
  for (const width of widths) {
    for (const height of heights) {
      const scaled = rawStrokes.map((stroke) => scaleLegacyPracticeStroke(stroke!, 1000 / width, 1000 / height))
      // Complete paths, including where each pen lift falls. Independent per-stroke bounds could hide an edit.
      if (!scaled.every((stroke, i) => stroke.path === existing.strokes[i].path)) continue
      if (!scaled.every((stroke, i) => sameWidth(stroke.width, existing.strokes[i].width))) return false
      explained = true
    }
  }
  return explained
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
