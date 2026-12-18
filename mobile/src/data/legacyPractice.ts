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
  const letters: string[] = []
  const values: Array<{ axis: 'x' | 'y' | 'none'; value: number }> = []
  for (const token of tokens) {
    if (/^[a-zA-Z]$/.test(token)) {
      command = token
      index = 0
      letters.push(token)
    } else {
      values.push({ axis: legacyPathAxisForCommand(command, index), value: Number(token) })
      index += 1
    }
  }
  return { letters: letters.join(''), values }
}

/**
 * True when two drawings are the same legacy autosave upgraded at different screen sizes: every field matches except
 * stroke coordinates and widths, each axis scales by one factor, and every width scales by the one factor of an axis
 * (upgrades scale widths by the smaller axis scale). Needs several distinct coordinates per axis, so a different
 * drawing is never mistaken for the same one (a wrong match would drop real work; a missed one keeps both). A width
 * that differs at the same scale, scales unevenly or reached the width limit is a different version.
 */
export function sameLegacyUpgradeAtAnotherScale(a: SavedPracticeSession, b: SavedPracticeSession) {
  if (a.strokes.length === 0 || a.strokes.length !== b.strokes.length) return false
  const withoutGeometry = (session: SavedPracticeSession) =>
    JSON.stringify({ ...session, strokes: session.strokes.map((stroke) => ({ ...stroke, path: '', width: 0 })) })
  if (withoutGeometry(a) !== withoutGeometry(b)) return false
  const pairs = { x: [] as Array<[number, number]>, y: [] as Array<[number, number]> }
  for (let i = 0; i < a.strokes.length; i += 1) {
    const left = legacyPathParts(a.strokes[i].path)
    const right = legacyPathParts(b.strokes[i].path)
    if (left.letters !== right.letters || left.values.length !== right.values.length) return false
    for (let j = 0; j < left.values.length; j += 1) {
      const { axis, value } = left.values[j]
      const other = right.values[j].value
      if (!Number.isFinite(value) || !Number.isFinite(other)) return false
      if (axis === 'none') {
        if (value !== other) return false
      } else pairs[axis].push([value, other])
    }
  }
  const ratios: number[] = []
  const axesScale = (['x', 'y'] as const).every((axis) => {
    const list = pairs[axis]
    if (new Set(list.map(([, other]) => other)).size < 3) return false
    const [refValue, refOther] = list.reduce((best, pair) => Math.abs(pair[1]) > Math.abs(best[1]) ? pair : best)
    const ratio = refValue / refOther
    if (!Number.isFinite(ratio) || ratio <= 0) return false
    ratios.push(ratio)
    // Upgraded coordinates are rounded to hundredths.
    return list.every(([value, other]) => Math.abs(value - ratio * other) <= 0.02 * (1 + ratio))
  })
  if (!axesScale) return false
  const samePlace = pairs.x.every(([value, other]) => value === other) && pairs.y.every(([value, other]) => value === other)
  const widths = a.strokes.map((stroke, i) => [stroke.width, b.strokes[i].width] as const)
  if (widths.some(([left, right]) => !(left > 0) || !(right > 0) || left >= maxPracticeStrokeWidth || right >= maxPracticeStrokeWidth)) return false
  // At the same size nothing scaled, so widths must match exactly.
  if (samePlace) return widths.every(([left, right]) => left === right)
  const widthRatio = widths[0][0] / widths[0][1]
  const oneFactor = widths.every(([left, right]) => Math.abs(left / right - widthRatio) <= 1e-9 * widthRatio)
  return oneFactor && ratios.some((ratio) => Math.abs(widthRatio - ratio) <= 0.01 * ratio)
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
