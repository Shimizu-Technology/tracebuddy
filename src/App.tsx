import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent, WheelEvent } from 'react'
import {
  addRecentDrawing,
  completeGuidedLesson,
  createTextDrawing,
  drawingById,
  drawingByNameAndTheme,
  drawingCategories,
  drawingDifficultyFilters,
  drawingForFamilyActivity,
  drawings,
  drawingsFromIds,
  emptyDrawingPreferences,
  emptyLearningProgress,
  familyActivities,
  filterDrawings,
  guidedLessonPreviewDrawing,
  guidedLessons,
  guidedLessonStepDrawing,
  normalizeDrawingPreferences,
  normalizeLearningProgress,
  normalizeTraceAlignment,
  sanitizeTraceText,
  toggleFavoriteDrawing,
  updateLearningStep,
} from './drawings'
import type { Drawing, DrawingDifficultyFilter, DrawingFilterId, DrawingPreferences, FamilyActivity, GuidedLesson, LearningProgress, TraceAlignment, WorksheetOptions } from './drawings'
import { PracticeDocument } from './practice/PracticeDocument'
import { defaultDocument, normalizeDocument, normalizePracticeStrokeWidth, recoverLegacyDocument } from './practice/document'
import type { PracticeDocumentSize } from './practice/document'
import { continueTarget, newestDrawings, modePreferenceKey, makeModePreference, normalizeModePreference, normalizeStamp, toggleStamp } from '../shared/finishFind'
import type { KeepsakeStamp } from '../shared/finishFind'
import { settleCurrentSave, type SaveOutcome } from './practice/saveCompletion'
import { SurfaceChoice } from './finishFind/SurfaceChoice'
import { StampIcon } from './finishFind/StampIcon'
import { KeepsakeDialog } from './finishFind/KeepsakeDialog'
import { FenceRejectedError, FenceUnavailableError, beginWrite, claimPendingPreferences, fenceAllows, fenceDiffers, finishClear, finishWrite, markDeleted, readFence, readLiveEntries, retireGeneration, retireOlderGenerations, reviveDeleted, tombstoneCovers, undoWrite, type FenceSnapshot } from './workFence'
import { transferItem } from '../shared/transferApproval'
import { useWebTransfer } from './transfers/useWebTransfer'
import { downloadTransferFile, worksheetTransfer } from './transfers/worksheetTransfer'
import './App.css'

type AppMode = 'welcome' | 'picker' | 'drawings' | 'together' | 'learn' | 'trace' | 'practice'
type TraceSurface = 'camera' | 'screen'

const routeByMode: Record<AppMode, string> = {
  welcome: '#home',
  picker: '#pictures',
  drawings: '#drawings',
  together: '#together',
  learn: '#learn',
  trace: '#camera',
  practice: '#practice',
}

const modeByRoute = Object.fromEntries(Object.entries(routeByMode).map(([mode, route]) => [route, mode])) as Record<string, AppMode>

function modeFromLocation(): AppMode {
  return modeByRoute[window.location.hash.toLowerCase()] ?? 'welcome'
}

const modeLabels: Record<AppMode, string> = {
  welcome: 'Home',
  picker: 'Pictures',
  drawings: 'My drawings',
  together: 'Together activities',
  learn: 'Guided learning',
  trace: 'Camera tracing',
  practice: 'On-screen practice',
}
type CameraStatus = 'idle' | 'starting' | 'ready' | 'blocked' | 'unsupported'
type Direction = 'up' | 'right' | 'down' | 'left'
type LocalSaveStatus = 'saved' | 'saving' | 'error' | 'conflict'

type PickerCategoryId = DrawingFilterId

type PracticePoint = {
  x: number
  y: number
}

type BrushToolId = 'pencil' | 'marker' | 'crayon' | 'paint' | 'eraser'
type PracticeStrokeMode = 'draw' | 'erase'

type BrushTool = {
  id: BrushToolId
  label: string
  widthMultiplier: number
  opacity: number
  mode: PracticeStrokeMode
  dasharray?: string
}

type PracticeStroke = {
  path: string
  color: string
  width: number
  opacity: number
  mode: PracticeStrokeMode
  dasharray?: string
  transform?: string
}

type UploadCleanupSettings = { mode: UploadCleanupMode; backgroundTolerance: number; outlineDetail: number }

type UploadedImageReference = {
  cleanup?: UploadCleanupSettings
  imageId: string
  fileName: string
  originalSrc?: string
  processedSrc?: string
}

type PracticeSource = {
  kind: 'drawing' | 'custom' | 'upload'
  drawingId: string
  drawingName: string
  drawingTheme: string
  drawingSvg?: string
  uploadedImage?: UploadedImageReference
}

type SavedPracticeSession = {
  stamp?: KeepsakeStamp
  revision?: number
  // Random id of the save that produced this record (#143). Two saves can carry the
  // same revision when a tab read an old copy; their writeIds still differ, so the
  // overwritten tab notices. Older builds ignore the field and drop it on save.
  writeId?: string
  clearGeneration?: string
  activityId?: string
  document?: PracticeDocumentSize
  version: 2
  sessionId: string
  title: string
  source: PracticeSource
  createdAt: string
  updatedAt: string
  strokes: PracticeStroke[]
  guideOpacity: number
  guideOnTop: boolean
  markerColor: string
  markerWidth: number
  brushToolId: BrushToolId
}

type PracticeViewport = {
  x: number
  y: number
  scale: number
}

type Transform = {
  x: number
  y: number
  scale: number
  rotation: number
  opacity: number
  locked: boolean
  outline: boolean
}

type TransformUpdate = Partial<Transform> | ((current: Transform) => Partial<Transform>)

type UploadedImageState = {
  cleanup?: UploadCleanupSettings
  imageId: string
  originalSrc: string
  processedSrc: string
  fileName: string
}

type UploadCleanupMode = 'original' | 'background' | 'outline'
type UploadCleanupStatus = 'idle' | 'processing' | 'ready' | 'error'

type UploadCleanupOptions = {
  mode: Exclude<UploadCleanupMode, 'original'>
  backgroundTolerance: number
  outlineDetail: number
}

type PaperDetectionStatus = 'lost' | 'idle' | 'scanning' | 'found' | 'not-found' | 'too-dark' | 'too-close' | 'unavailable'

type PaperDetection = {
  centerX: number
  centerY: number
  width: number
  height: number
  rotation: number
  confidence: number
  stageWidth: number
  stageHeight: number
}

type PaperDetectionOptions = {
  smooth?: boolean
}

type IconProps = {
  className?: string
}

type WakeLockSentinelLike = {
  release: () => Promise<void>
  addEventListener?: (type: 'release', listener: () => void) => void
}

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>
  }
}

const markerColorNames = ['Ink', 'Grey', 'Coral', 'Pink', 'Light pink', 'Purple pink', 'Orange red', 'Orange', 'Yellow', 'Dark green', 'Green', 'Blue', 'Sky blue', 'Purple', 'Red', 'Brown']
const markerColors = ['#18243A', '#4A5568', '#FF795D', '#FF4FA3', '#F7A8C8', '#D946EF', '#E45336', '#F2994A', '#F2C94C', '#219653', '#27AE60', '#2F80ED', '#56CCF2', '#9B51E0', '#EB5757', '#8B5E3C'] as const

const brushTools: BrushTool[] = [
  { id: 'pencil', label: 'Pencil', widthMultiplier: 0.62, opacity: 0.72, mode: 'draw' },
  { id: 'marker', label: 'Marker', widthMultiplier: 1, opacity: 0.9, mode: 'draw' },
  { id: 'crayon', label: 'Crayon', widthMultiplier: 1.35, opacity: 0.62, mode: 'draw', dasharray: '1 5' },
  { id: 'paint', label: 'Paint', widthMultiplier: 2.05, opacity: 0.42, mode: 'draw' },
  { id: 'eraser', label: 'Eraser', widthMultiplier: 2.2, opacity: 1, mode: 'erase' },
]

const brushSizes = [
  { label: 'Fine', value: 8 },
  { label: 'Round', value: 12 },
  { label: 'Fill', value: 22 },
] as const

const defaultPracticeViewport: PracticeViewport = { x: 0, y: 0, scale: 1 }
const previousWorkIndexKey = 'tracebuddy.previousWork.v1.index'
const previousWorkSessionPrefix = 'tracebuddy.previousWork.v1.session.'
const legacyPracticeAutosavePrefix = 'tracebuddy.practice.v1.'
const drawingPreferencesKey = 'tracebuddy.drawingPreferences.v1'
const learningProgressKey = 'tracebuddy.learningProgress.v1'
const parentSetupSeenKey = 'tracebuddy.parentSetupSeen.v1'
const savedAlignmentKey = 'tracebuddy.savedAlignment.v1'
const uploadedImageDbName = 'tracebuddy-uploaded-images'
const uploadedImageStoreName = 'uploaded-images'
const activeUploadedImageIds = new Set<string>()
const activePracticeKey = 'tracebuddy.practice.active.v1'
const pendingPracticePrefix = 'tracebuddy.work.pending.v1.'
const clearGenerationKey = 'tracebuddy.work.clearGeneration.v1'
class StaleDrawingError extends Error {}
// Invariant (#143): two tabs editing the same drawing never silently lose strokes.
// Every save either lands and every other tab with that drawing open learns of it,
// or fails visibly (conflict notice, or Not saved with Retry; work still on screen,
// Save a copy), in WebKit as well as Chromium. When unsure, show the conflict.
//
// Web Locks serializes the revision check AND write across tabs, including Clear.
// In WebKit the lock alone is not enough: a tab's localStorage copy can still be a
// few milliseconds old when it takes the lock, so every change is first recorded in
// the IndexedDB fence (workFence.ts), which cannot be stale, and only then made in
// localStorage. Fail closed where either is unavailable; never silently use an
// unsafe read/write pair.
function withWorkLock<T>(action: () => T | Promise<T>): Promise<T> {
  if (!navigator.locks) return Promise.reject(new Error('Safe local saving is unavailable in this browser.'))
  return navigator.locks.request('tracebuddy.local-work', action)
}
function workGeneration() { return readLocalValue(clearGenerationKey) ?? '0' }
function createWriteId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}
type StoredVersion = { revision: number; writeId?: string } | null
function storedVersion(sessionId: string): StoredVersion {
  const raw = window.localStorage.getItem(previousWorkSessionKey(sessionId))
  const session = raw ? normalizeSavedPracticeSession(JSON.parse(raw)) : null
  return raw ? { revision: session?.revision ?? 0, writeId: session?.writeId } : null
}
// What an editor builds on: the record it loaded or last saved (revision and
// writeId), plus the writeIds of its own saves, which may already be in
// localStorage before the save returns. A writeId is random, so a stored record
// carrying one of them was written by this editor and is never someone else's.
type SaveBase = { revision: number | null; writeId?: string; own?: ReadonlySet<string> | readonly string[] }
// The stored record when it is the editor's own base; undefined when another tab,
// a Delete or a Clear changed it.
function editorBase(sessionId: string, base: SaveBase): StoredVersion | undefined {
  const stored = storedVersion(sessionId)
  if (stored === null) return base.revision === null ? null : undefined
  if (stored.revision === base.revision && stored.writeId === base.writeId) return stored
  const own = base.own && stored.writeId !== undefined && ('has' in base.own ? base.own.has(stored.writeId) : base.own.includes(stored.writeId))
  return own && stored.revision >= (base.revision ?? 0) ? stored : undefined
}
// Deterministic id for the drawing a journal is recovered into (#143), so a
// recovery interrupted after writing the copy finishes the same copy next time.
function journalCopyId(key: string, raw: string) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (const char of `${key}\n${raw}`) {
    const code = char.codePointAt(0)!
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `work-recovered-${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`
}
// Fired in this tab when it finished a Clear all whose generation key it could not
// see (see reconcileWithFence), so a fresh editor can adopt the new generation.
const generationAdoptedEvent = 'tracebuddy:generation-adopted'
// Fired in this tab when reconcileWithFence() wrote or removed a drawing record here.
// The tab's own localStorage writes raise no storage event, so an editor with that
// drawing open would not otherwise check it (#144, C2-5).
const recordReplayedEvent = 'tracebuddy:record-replayed'

const activeLessonKey = 'tracebuddy.learning.active.v1'
const practiceAutosaveDelayMs = 450

function readLocalValue(key: string) {
  try { return window.localStorage.getItem(key) } catch { return null }
}

function rememberLocalValue(key: string, value: string) {
  try { window.localStorage.setItem(key, value) } catch { /* Existing save status reports unavailable storage. */ }
}

const defaultTransform: Transform = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 0.62,
  locked: false,
  outline: false,
}

const PAPER_SCAN_WIDTH = 180
const PAPER_MIN_AREA_RATIO = 0.04
const PAPER_IDLE_MESSAGE = 'Find the paper to align the drawing automatically.'
const PAPER_SCANNING_MESSAGE = 'Scanning for paper.'
const PAPER_NOT_FOUND_MESSAGE = 'No clear sheet found. Use bright paper on a darker, non-glossy surface.'
const PAPER_TOO_DARK_MESSAGE = 'The view is too dark. Add soft light, then try again.'
const PAPER_TOO_CLOSE_MESSAGE = 'Move the device higher until the whole sheet and its edges are visible.'
const PAPER_UNAVAILABLE_MESSAGE = 'Start the camera first, then try finding the paper again.'
const PAPER_FOUND_MESSAGE = 'Paper found. Tap Track paper to follow small camera shifts.'
const PAPER_TRACKING_MESSAGE = 'Tracking paper. Keep the sheet in view.'
const PAPER_TRACKING_PAUSED_MESSAGE = 'Camera paused. Retry camera to resume paper tracking.'
const UPLOAD_CLEANUP_MAX_DIMENSION = 1024
const UPLOAD_CLEANUP_CHUNK_PIXELS = 120_000
const UPLOAD_CLEANUP_IDLE_MESSAGE = 'Use the original upload, or clean it when the background gets in the way.'
const UPLOAD_CLEANUP_BACKGROUND_PROCESSING_MESSAGE = 'Removing the simple background locally.'
const UPLOAD_CLEANUP_OUTLINE_PROCESSING_MESSAGE = 'Building a transparent line-art version locally.'
const UPLOAD_CLEANUP_BACKGROUND_READY_MESSAGE = 'Background cleanup applied. Adjust sensitivity if too much disappears.'
const UPLOAD_CLEANUP_OUTLINE_READY_MESSAGE = 'Line-art cleanup applied. Adjust detail if lines are missing or noisy.'
const UPLOAD_CLEANUP_ERROR_MESSAGE = 'Could not clean this image. Try the original or upload a different picture.'

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function pointsToSvgPath(points: PracticePoint[]) {
  if (points.length === 0) return ''
  const [first, ...rest] = points
  return rest.reduce((path, point) => `${path} L ${point.x} ${point.y}`, `M ${first.x} ${first.y}`)
}

function simplifyPracticePoints(points: PracticePoint[], minDistance: number) {
  if (points.length <= 2) return points

  const simplified: PracticePoint[] = [points[0]]
  for (const point of points.slice(1, -1)) {
    const previous = simplified[simplified.length - 1]
    if (Math.hypot(point.x - previous.x, point.y - previous.y) >= minDistance) simplified.push(point)
  }

  const last = points[points.length - 1]
  const previous = simplified[simplified.length - 1]
  if (last !== previous) simplified.push(last)
  return simplified
}

function normalizeSavedPracticeStroke(value: unknown): PracticeStroke | null {
  if (!value || typeof value !== 'object') return null
  const stroke = value as Partial<PracticeStroke>
  if (typeof stroke.path !== 'string' || !stroke.path.startsWith('M ')) return null
  if (typeof stroke.width !== 'number' || !Number.isFinite(stroke.width)) return null

  return {
    path: stroke.path,
    transform: typeof stroke.transform === 'string' && /^scale\(1 [0-9.]+\)$/.test(stroke.transform) ? stroke.transform : undefined,
    color: typeof stroke.color === 'string' ? stroke.color : markerColors[0],
    width: normalizePracticeStrokeWidth(stroke.width),
    opacity: typeof stroke.opacity === 'number' ? clamp(stroke.opacity, 0.05, 1) : 0.9,
    mode: stroke.mode === 'erase' ? 'erase' : 'draw',
    dasharray: typeof stroke.dasharray === 'string' ? stroke.dasharray : undefined,
  }
}

function createPracticeSessionId() {
  return `work-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

let uploadedImageDbPromise: Promise<IDBDatabase> | null = null
let uploadedImageWriteQueue = Promise.resolve()

function queueUploadedImageWrite<T>(operation: () => Promise<T>) {
  const result = uploadedImageWriteQueue.then(operation, operation)
  uploadedImageWriteQueue = result.then(() => undefined, () => undefined)
  return result
}

function openUploadedImageDb() {
  if (!('indexedDB' in window)) return Promise.reject(new Error('IndexedDB unavailable'))
  if (uploadedImageDbPromise) return uploadedImageDbPromise

  uploadedImageDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(uploadedImageDbName, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(uploadedImageStoreName)) db.createObjectStore(uploadedImageStoreName, { keyPath: 'imageId' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      uploadedImageDbPromise = null
      reject(request.error ?? new Error('Could not open image storage'))
    }
    request.onblocked = () => {
      uploadedImageDbPromise = null
      reject(new Error('Image storage upgrade was blocked'))
    }
  })

  return uploadedImageDbPromise
}

// Settles once `tx` commits; rejects on a request error or an abort. A commit can
// fail with no request error (quota, I/O): then only `abort` fires. A wrapper that
// listened for `error` alone would wait forever, and with it the work lock every
// tab needs (#144, C4-1).
function imageTransactionDone(tx: IDBTransaction, message: string) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error(message))
    tx.onabort = () => reject(tx.error ?? new Error(message))
  })
}

// The result of one read in `tx`; rejects if the read fails or the transaction aborts.
function imageRequestResult<T>(tx: IDBTransaction, request: IDBRequest<T>, message: string) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error(message))
    tx.onabort = () => reject(tx.error ?? new Error(message))
  })
}

function uploadedImageRecordSignature(image: UploadedImageState) {
  return JSON.stringify([image.imageId, image.fileName, image.originalSrc, image.processedSrc, image.cleanup])
}

async function saveUploadedImageRecord(image: UploadedImageState, shouldSave: () => boolean = () => true, discardIfSuperseded = false) {
  return queueUploadedImageWrite(async () => {
    if (!shouldSave()) return false
    const db = await openUploadedImageDb()
    const tx = db.transaction(uploadedImageStoreName, 'readwrite')
    tx.objectStore(uploadedImageStoreName).put({ ...image, updatedAt: new Date().toISOString() })
    await imageTransactionDone(tx, 'Could not save uploaded image')
    if (!shouldSave()) {
      activeUploadedImageIds.delete(image.imageId)
      if (discardIfSuperseded) {
        try {
          const discard = db.transaction(uploadedImageStoreName, 'readwrite')
          discard.objectStore(uploadedImageStoreName).delete(image.imageId)
          await imageTransactionDone(discard, 'Could not discard superseded uploaded image')
        } catch {
          // A later orphan cleanup can retry a failed best-effort discard.
        }
      }
      return false
    }
    activeUploadedImageIds.add(image.imageId)
    return true
  })
}

async function loadUploadedImageRecord(imageId: string) {
  const db = await openUploadedImageDb()
  const tx = db.transaction(uploadedImageStoreName, 'readonly')
  const result = await imageRequestResult(tx, tx.objectStore(uploadedImageStoreName).get(imageId), 'Could not load uploaded image') as Partial<UploadedImageState> | undefined
  return result && typeof result.imageId === 'string' && typeof result.originalSrc === 'string' && typeof result.processedSrc === 'string' && typeof result.fileName === 'string'
    ? { imageId: result.imageId, originalSrc: result.originalSrc, processedSrc: result.processedSrc, fileName: result.fileName, cleanup: normalizeCleanupSettings(result.cleanup) }
    : null
}

function readAllStoredPracticeSessionsForCleanup() {
  const sessionKeys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
    .filter((key): key is string => Boolean(key?.startsWith(previousWorkSessionPrefix)))
  const sessions: SavedPracticeSession[] = []
  let inspectionFailed = false

  sessionKeys.forEach((key) => {
    try {
      const rawSession = window.localStorage.getItem(key)
      const session = rawSession ? normalizeSavedPracticeSession(JSON.parse(rawSession)) : null
      if (!session) {
        inspectionFailed = true
        return
      }
      sessions.push(session)
    } catch {
      inspectionFailed = true
    }
  })

  return { sessions, inspectionFailed }
}

// An unreadable record or journal can never be restored, so it owns no image.
function uploadedImageIdOf(value: unknown) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value
    return normalizeSavedPracticeSession(parsed)?.source.uploadedImage?.imageId ?? null
  } catch {
    return null
  }
}

// Every uploaded image a drawing may still need: saved drawings, pagehide journals
// (recovered on a later load, possibly into a drawing no record names yet), saves
// whose fence step committed but whose record this tab has not seen written (#144,
// C2-1), and every drawing the fence knows, whether or not this tab's localStorage
// view shows its record yet (C3-1). null when any of these cannot be read; the caller
// then deletes nothing. Call while holding the work lock, after reconcileWithFence():
// then no save is between its photo write and its fence step (see
// ensureUploadedImageStored), and no tab can drop a payload meanwhile.
async function readUploadedImageOwners() {
  const owners = new Set<string>()
  try {
    const { sessions, inspectionFailed } = readAllStoredPracticeSessionsForCleanup()
    if (inspectionFailed) return null
    sessions.forEach((session) => { if (session.source.uploadedImage?.imageId) owners.add(session.source.uploadedImage.imageId) })
    const visible = new Set(sessions.map((session) => session.sessionId))
    const journalKeys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
      .filter((key): key is string => Boolean(key?.startsWith(pendingPracticePrefix)))
    for (const key of journalKeys) {
      const raw = window.localStorage.getItem(key)
      let journal: { session?: unknown } | null = null
      try { journal = raw ? JSON.parse(raw) as { session?: unknown } | null : null } catch { continue }
      const imageId = uploadedImageIdOf(journal?.session)
      if (imageId) owners.add(imageId)
    }
    for (const { sessionId, entry } of await readLiveEntries()) {
      const pendingImage = entry.pending === undefined ? null : uploadedImageIdOf(entry.pending)
      if (pendingImage) owners.add(pendingImage)
      // An `image` key holding undefined (74d4663 settled such entries that way) is
      // as unknown as a missing one (#144, R5-2).
      if (entry.image !== undefined) { if (entry.image) owners.add(entry.image) }
      // An entry from before entries kept their image, whose record this view lacks:
      // its owner is unknown, so delete nothing.
      else if (entry.pending === undefined && !visible.has(sessionId)) return null
    }
    return owners
  } catch {
    return null
  }
}

// Call while holding the work lock, before the fence step of a save whose record names
// `image`. Orphan cleanup runs under the same lock, so it either ran before this (and
// a photo it removed is written again here) or runs after the fence entry names the
// photo (#144, C3-1). The photo is normally there already: one read, no write.
async function ensureUploadedImageStored(image: UploadedImageState) {
  await queueUploadedImageWrite(async () => {
    const db = await openUploadedImageDb()
    const read = db.transaction(uploadedImageStoreName, 'readonly')
    const present = await imageRequestResult(read, read.objectStore(uploadedImageStoreName).count(image.imageId), 'Could not inspect image storage') > 0
    if (!present) {
      const tx = db.transaction(uploadedImageStoreName, 'readwrite')
      tx.objectStore(uploadedImageStoreName).put({ ...image, updatedAt: new Date().toISOString() })
      await imageTransactionDone(tx, 'Could not save uploaded image')
    }
    activeUploadedImageIds.add(image.imageId)
  })
}

// Both deletions below take the work lock first, then the image queue, as saves do,
// and settle this tab's view with the fence before counting owners (#144, C3-1).
async function deleteUploadedImageRecordIfUnused(imageId: string, preserve = false) {
  if (preserve) {
    return queueUploadedImageWrite(async () => {
      activeUploadedImageIds.add(imageId)
      return true
    })
  }
  try {
    return await withWorkLock(async () => {
      await reconcileWithFence()
      return queueUploadedImageWrite(async () => {
        activeUploadedImageIds.delete(imageId)
        const owners = await readUploadedImageOwners()
        if (!owners) return false
        if (owners.has(imageId)) return true

        const db = await openUploadedImageDb()
        const tx = db.transaction(uploadedImageStoreName, 'readwrite')
        tx.objectStore(uploadedImageStoreName).delete(imageId)
        await imageTransactionDone(tx, 'Could not delete uploaded image')
        return true
      })
    })
  } catch {
    return false
  }
}

async function cleanupOrphanedUploadedImageRecords() {
  try {
    await withWorkLock(async () => {
      await reconcileWithFence()
      await queueUploadedImageWrite(async () => {
        const owners = await readUploadedImageOwners()
        if (!owners) return
        const referencedImageIds = new Set([...activeUploadedImageIds, ...owners])
        const db = await openUploadedImageDb()
        const read = db.transaction(uploadedImageStoreName, 'readonly')
        const imageIds = (await imageRequestResult(read, read.objectStore(uploadedImageStoreName).getAllKeys(), 'Could not inspect image storage'))
          .filter((key): key is string => typeof key === 'string')
        const orphanedIds = imageIds.filter((imageId) => !referencedImageIds.has(imageId))
        if (orphanedIds.length === 0) return

        const tx = db.transaction(uploadedImageStoreName, 'readwrite')
        const store = tx.objectStore(uploadedImageStoreName)
        orphanedIds.forEach((imageId) => store.delete(imageId))
        await imageTransactionDone(tx, 'Could not clean image storage')
      })
    })
  } catch {
    // Cleanup is best-effort and must not block drawing.
  }
}

function normalizeCleanupSettings(value: unknown): UploadCleanupSettings | undefined {
  if (!value || typeof value !== 'object') return undefined
  const settings = value as Partial<UploadCleanupSettings>
  if (!['original', 'background', 'outline'].includes(settings.mode ?? '')) return undefined
  return { mode: settings.mode!, backgroundTolerance: typeof settings.backgroundTolerance === 'number' && Number.isFinite(settings.backgroundTolerance) ? clamp(settings.backgroundTolerance, 0, 100) : 48, outlineDetail: typeof settings.outlineDetail === 'number' && Number.isFinite(settings.outlineDetail) ? clamp(settings.outlineDetail, 0, 100) : 62 }
}

function serializePracticeSource(source: PracticeSource): PracticeSource {
  if (source.kind !== 'upload') return source
  const image = source.uploadedImage
  return {
    ...source,
    uploadedImage: image?.imageId ? { imageId: image.imageId, fileName: image.fileName, cleanup: image.cleanup } : undefined,
  }
}

function makePracticeSaveSignature(session: Pick<SavedPracticeSession, 'source' | 'strokes' | 'guideOpacity' | 'guideOnTop' | 'markerColor' | 'markerWidth' | 'brushToolId' | 'stamp'>) {
  return JSON.stringify({ source: serializePracticeSource(session.source), strokes: session.strokes, guideOpacity: session.guideOpacity, guideOnTop: session.guideOnTop, markerColor: session.markerColor, markerWidth: session.markerWidth, brushToolId: session.brushToolId, stamp: session.stamp })
}

function makePracticeSource(drawing: Drawing, uploadedImage: UploadedImageState | null): PracticeSource {
  if (uploadedImage) {
    return {
      kind: 'upload',
      drawingId: drawing.id,
      drawingName: uploadedImage.fileName,
      drawingTheme: 'Local upload',
      drawingSvg: drawing.svg,
      uploadedImage,
    }
  }

  const isCustom = drawing.id.startsWith('custom-text-')
  return {
    kind: isCustom ? 'custom' : 'drawing',
    drawingId: drawing.id,
    drawingName: drawing.name,
    drawingTheme: drawing.theme,
    drawingSvg: drawing.svg,
  }
}

function drawingFromPracticeSource(source: PracticeSource) {
  const libraryDrawing = drawingById(source.drawingId)
  return libraryDrawing ?? {
    id: source.drawingId,
    name: source.drawingName,
    theme: source.drawingTheme,
    category: 'letters' as const,
    difficulty: 'Starter' as const,
    svg: source.drawingSvg ?? drawings[0].svg,
  }
}

function makePracticeSessionTitle(source: PracticeSource) {
  return source.kind === 'custom' ? `${source.drawingName} practice` : source.drawingName
}

function previousWorkSessionKey(sessionId: string) {
  return `${previousWorkSessionPrefix}${sessionId}`
}

function legacyPracticeSessionId(storageKey: string) {
  const suffix = storageKey.slice(legacyPracticeAutosavePrefix.length).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150) || createPracticeSessionId()
  return `legacy-${suffix}`
}

function legacyPracticeSource(pictureName: string, pictureTheme: string, storageKey: string): PracticeSource {
  const libraryDrawing = drawingByNameAndTheme(pictureName, pictureTheme)
  if (libraryDrawing) return makePracticeSource(libraryDrawing, null)

  const customDrawing = createTextDrawing(pictureName)
  return {
    kind: 'custom',
    drawingId: `${legacyPracticeSessionId(storageKey)}-source`,
    drawingName: pictureName,
    drawingTheme: pictureTheme.startsWith('Local upload') ? 'Legacy upload · image unavailable' : pictureTheme,
    drawingSvg: customDrawing.svg,
  }
}

function normalizeLegacyPracticeAutosave(value: unknown, storageKey: string): SavedPracticeSession | null {
  if (!value || typeof value !== 'object') return null
  const session = value as {
    pictureName?: unknown
    pictureTheme?: unknown
    updatedAt?: unknown
    strokes?: unknown
    guideOpacity?: unknown
    guideOnTop?: unknown
    markerColor?: unknown
    markerWidth?: unknown
    brushToolId?: unknown
  }
  if (typeof session.pictureName !== 'string' || typeof session.pictureTheme !== 'string') return null

  const strokes = Array.isArray(session.strokes)
    ? session.strokes.map(normalizeSavedPracticeStroke).filter((stroke): stroke is PracticeStroke => Boolean(stroke))
    : []
  if (strokes.length === 0) return null

  const source = legacyPracticeSource(session.pictureName, session.pictureTheme, storageKey)
  const updatedAt = typeof session.updatedAt === 'string' ? session.updatedAt : new Date().toISOString()

  return {
    version: 2,
    sessionId: legacyPracticeSessionId(storageKey),
    title: makePracticeSessionTitle(source),
    source,
    createdAt: updatedAt,
    updatedAt,
    strokes,
    guideOpacity: typeof session.guideOpacity === 'number' ? clamp(session.guideOpacity, 0.08, 0.72) : 0.26,
    guideOnTop: typeof session.guideOnTop === 'boolean' ? session.guideOnTop : true,
    markerColor: typeof session.markerColor === 'string' ? session.markerColor : markerColors[0],
    markerWidth: typeof session.markerWidth === 'number' ? session.markerWidth : 12,
    brushToolId: typeof session.brushToolId === 'string' && brushTools.some((tool) => tool.id === session.brushToolId) ? session.brushToolId as BrushToolId : 'marker',
  }
}

// Call while holding the work lock. Moves autosaves from the oldest builds into
// Previous Work. Goes through the fence like any save: a tab whose localStorage view
// still shows the legacy key after another tab migrated and edited the drawing must
// not write the old autosave over it.
async function migrateLegacyPracticeAutosaves() {
  const legacyKeys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
    .filter((key): key is string => Boolean(key?.startsWith(legacyPracticeAutosavePrefix)))

  for (const key of legacyKeys) {
    try {
      const rawSession = window.localStorage.getItem(key)
      const migratedSession = rawSession ? normalizeLegacyPracticeAutosave(JSON.parse(rawSession), key) : null
      if (!migratedSession) continue

      if (!window.localStorage.getItem(previousWorkSessionKey(migratedSession.sessionId))) {
        const generation = workGeneration()
        const saved = { ...migratedSession, clearGeneration: generation, revision: 1, writeId: createWriteId() }
        try {
          await commitSessionRecord(generation, saved, null)
        } catch (error) {
          // No IndexedDB in this browser: no fenced writer exists here either.
          if (error instanceof FenceUnavailableError) writePreviousWorkSession(saved)
          else throw error
        }
      }
      window.localStorage.removeItem(key)
    } catch {
      // Leave the legacy autosave in place if migration cannot complete (or another
      // tab already migrated it and this tab cannot see that yet).
    }
  }
}

function normalizePracticeSource(value: unknown): PracticeSource | null {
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
    uploadedImage: source.kind === 'upload' && source.uploadedImage && typeof source.uploadedImage === 'object' && typeof source.uploadedImage.imageId === 'string'
      ? {
          imageId: source.uploadedImage.imageId,
          cleanup: normalizeCleanupSettings(source.uploadedImage.cleanup),
          fileName: typeof source.uploadedImage.fileName === 'string' ? source.uploadedImage.fileName : source.drawingName,
          originalSrc: typeof source.uploadedImage.originalSrc === 'string' ? source.uploadedImage.originalSrc : undefined,
          processedSrc: typeof source.uploadedImage.processedSrc === 'string' ? source.uploadedImage.processedSrc : undefined,
        }
      : undefined,
  }
}

function normalizeSavedPracticeSession(value: unknown): SavedPracticeSession | null {
  if (!value || typeof value !== 'object') return null
  const session = value as Partial<SavedPracticeSession>
  const source = normalizePracticeSource(session.source)
  if (!source || typeof session.sessionId !== 'string') return null

  const strokes = Array.isArray(session.strokes)
    ? session.strokes.map(normalizeSavedPracticeStroke).filter((stroke): stroke is PracticeStroke => Boolean(stroke))
    : []

  const storedDocument = normalizeDocument(session.document)
  const oldWidth = window.innerWidth <= 720 ? window.innerWidth - 41.04 : Math.min(1360, window.innerWidth - 32) - 25.04
  const oldHeight = window.innerWidth <= 720 ? Math.min(window.innerHeight * 0.74, 720) : Math.max(620, Math.min(window.innerHeight - 290, 900))
  const recovered = storedDocument ? null : recoverLegacyDocument(strokes, oldWidth, oldHeight)
  return {
    version: 2,
    document: storedDocument ?? recovered!.document,
    stamp: normalizeStamp(session.stamp),
    sessionId: session.sessionId,
    revision: Number.isSafeInteger(session.revision) && session.revision! >= 0 ? session.revision : 0,
    writeId: typeof session.writeId === 'string' ? session.writeId : undefined,
    clearGeneration: typeof session.clearGeneration === 'string' ? session.clearGeneration : '0',
    activityId: familyActivities.some((activity) => activity.id === session.activityId) ? session.activityId : undefined,
    title: typeof session.title === 'string' ? session.title : makePracticeSessionTitle(source),
    source,
    createdAt: typeof session.createdAt === 'string' ? session.createdAt : new Date().toISOString(),
    updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : new Date().toISOString(),
    strokes: recovered?.strokes ?? strokes,
    guideOpacity: typeof session.guideOpacity === 'number' ? clamp(session.guideOpacity, 0.08, 0.72) : 0.26,
    guideOnTop: typeof session.guideOnTop === 'boolean' ? session.guideOnTop : true,
    markerColor: typeof session.markerColor === 'string' ? session.markerColor : markerColors[0],
    markerWidth: typeof session.markerWidth === 'number' ? session.markerWidth : 12,
    brushToolId: session.brushToolId && brushTools.some((tool) => tool.id === session.brushToolId) ? session.brushToolId : 'marker',
  }
}

function readPreviousWorkIds() {
  const rawIndex = window.localStorage.getItem(previousWorkIndexKey)
  if (!rawIndex) return []
  const parsed = JSON.parse(rawIndex) as { ids?: unknown }
  if (!Array.isArray(parsed.ids) || parsed.ids.some((id) => typeof id !== 'string')) {
    throw new Error('Previous Work index is invalid')
  }
  return parsed.ids
}

// A record that names another Clear generation is left over from
// before Clear all (a tab that cleared could not see it), not saved work (#144, CR6,
// GR-8). Every build that knows the generation writes it, so a record without one
// comes from a build older than Clear generations and is kept.
function inCurrentGeneration(raw: string | null) {
  try {
    const generation = raw ? (JSON.parse(raw) as { clearGeneration?: unknown } | null)?.clearGeneration : undefined
    return typeof generation !== 'string' || generation === workGeneration()
  } catch {
    return false
  }
}

function recoverPreviousWorkIdsFromSessions() {
  return Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
    .filter((key): key is string => Boolean(key?.startsWith(previousWorkSessionPrefix)))
    .map((key) => {
      try {
        const rawSession = window.localStorage.getItem(key)
        return rawSession && inCurrentGeneration(rawSession) ? normalizeSavedPracticeSession(JSON.parse(rawSession)) : null
      } catch {
        return null
      }
    })
    .filter((session): session is SavedPracticeSession => Boolean(session))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .map((session) => session.sessionId)
}

async function hydrateUploadedImageSession(session: SavedPracticeSession) {
  const imageRef = session.source.uploadedImage
  if (session.source.kind !== 'upload' || !imageRef?.imageId || imageRef.originalSrc) return session

  try {
    const uploadedImage = await loadUploadedImageRecord(imageRef.imageId)
    if (!uploadedImage) return session
    return { ...session, source: { ...session.source, uploadedImage } }
  } catch {
    return session
  }
}

function readStoredSession(sessionId: string) {
  const raw = window.localStorage.getItem(previousWorkSessionKey(sessionId))
  return raw ? normalizeSavedPracticeSession(JSON.parse(raw)) : null
}

function removeSessionRecord(sessionId: string) {
  let ids: string[] | null = null
  try { ids = readPreviousWorkIds() } catch { /* A corrupt index is rebuilt by the next gallery load. */ }
  window.localStorage.removeItem(previousWorkSessionKey(sessionId))
  if (readLocalValue(activePracticeKey) === sessionId) window.localStorage.removeItem(activePracticeKey)
  if (ids?.includes(sessionId)) window.localStorage.setItem(previousWorkIndexKey, JSON.stringify({ version: 1, ids: ids.filter((id) => id !== sessionId) }))
}

// What Clear all removes besides drawings, journals and photos.
const clearedPreferenceKeys = [drawingPreferencesKey, learningProgressKey, activeLessonKey, activePracticeKey, parentSetupSeenKey, savedAlignmentKey, modePreferenceKey]

// Finish, in this tab's localStorage, a Clear all the fence says happened: switch to
// the generation it set and remove drawings and journals of retired generations. This
// tab's view either is behind (then the removals already happened and repeating them
// is harmless) or the clearing tab stopped after the fence step. Autosaves from the
// oldest builds go too, as in Clear all itself: they carry no generation, and the
// migration that follows would bring them back as drawings (#144, C2-4). No build
// that knows the Clear generation writes them, so none is newer than the Clear.
// `startup`: this is the load's first reconcile, before the editor can have work.
function completeClear(current: string, retired: string[], startup: boolean) {
  const missingKey = readLocalValue(clearGenerationKey) === null
  const from = workGeneration()
  window.localStorage.setItem(clearGenerationKey, current)
  removeRetiredWork(retired)
  window.dispatchEvent(new CustomEvent(generationAdoptedEvent, { detail: { from, to: current, missingKey, startup } }))
}

// Removes drawings and journals of `retired` generations and legacy autosaves (see
// completeClear). Records and journals of any other generation stay. Returns the ids of
// the drawings removed.
function removeRetiredWork(retired: string[]) {
  const removed: string[] = []
  const keys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index)).filter((key): key is string => Boolean(key))
  for (const key of keys) {
    try {
      if (key.startsWith(previousWorkSessionPrefix)) {
        const raw = JSON.parse(window.localStorage.getItem(key) ?? 'null') as { clearGeneration?: unknown } | null
        if (retired.includes(typeof raw?.clearGeneration === 'string' ? raw.clearGeneration : '0')) {
          const sessionId = key.slice(previousWorkSessionPrefix.length)
          removeSessionRecord(sessionId)
          removed.push(sessionId)
        }
      } else if (key.startsWith(pendingPracticePrefix)) {
        const journal = JSON.parse(window.localStorage.getItem(key) ?? 'null') as { generation?: unknown } | null
        if (typeof journal?.generation !== 'string' || retired.includes(journal.generation)) window.localStorage.removeItem(key)
      } else if (key.startsWith(legacyPracticeAutosavePrefix)) {
        window.localStorage.removeItem(key)
      }
    } catch { /* Unreadable entries are left for the gallery's own repair. */ }
  }
  return removed
}

// Fired in this tab when finishing a stopped Clear all removed preferences here, with
// the keys removed, so live state that still holds them is reset and not written
// back (#144, C4-4).
const preferencesClearedEvent = 'tracebuddy:preferences-cleared'
// Left in localStorage by 9e4521c (never released). Nothing reads it: what a Clear
// removed is recorded in the fence, which no tab sees late (#144, R7-1, R7-2).
const unusedPreferencesClearedKey = 'tracebuddy.work.preferencesCleared.v1'
// Removes the Clear-all preferences. With `snapshot` (the values an earlier build's
// Clear found), only those still holding that value. Returns the keys removed.
function removeClearedPreferences(snapshot?: Record<string, string | null>) {
  const removed: string[] = []
  for (const key of clearedPreferenceKeys) {
    const value = readLocalValue(key)
    if (value === null || (snapshot && snapshot[key] !== value)) continue
    window.localStorage.removeItem(key)
    removed.push(key)
  }
  return removed
}

// Call while holding the work lock, before any check or write. Brings this tab's
// localStorage view in line with what the fence proves happened: finishes a Clear all
// (see completeClear), removes drawings whose Delete committed its tombstone, and
// writes the record of a save whose tab stopped after its fence step. With
// `sessionIds`, only those drawings are settled. Throws when the fence cannot be read.
// `startup`: see completeClear.
async function reconcileWithFence(sessionIds?: string[], startup = false): Promise<FenceSnapshot & { generation: string }> {
  const replayed = (sessionId: string) => window.dispatchEvent(new CustomEvent(recordReplayedEvent, { detail: { sessionId } }))
  let generation = workGeneration()
  let fence = await readFence(generation, sessionIds)
  if (fence.retired.includes(generation) && fence.current && !fence.retired.includes(fence.current)) {
    completeClear(fence.current, fence.retired, startup)
    generation = fence.current
    fence = await readFence(generation, sessionIds)
  }
  // An older build cleared all (see retireOlderGenerations). Checked on full reconciles
  // only: every page load, gallery load and photo cleanup (#144, C5-5).
  if (!sessionIds && generation !== '0' && fence.current !== generation && !fence.retired.includes(generation) && await retireOlderGenerations(generation)) fence = await readFence(generation)
  // A Clear all that stopped before it finished: finish it now. Only that Clear's own
  // generation qualifies, and a Clear that finished removed the marker, so work and
  // preferences saved after a completed Clear stay (#144, C3-4). Its generation key
  // may already be published while drawings, journals or legacy autosaves of the
  // retired generations remain (C4-3): remove those, never this generation's. Remove
  // the preferences only if the fence says they still are to be removed (see
  // claimPendingPreferences), and reset this tab's live copy of them (C4-4).
  if (fence.clearPending !== undefined && fence.clearPending.generation === fence.current && fence.current === generation) {
    // This tab's gallery or editor may still show them (R6-4).
    removeRetiredWork(fence.retired).forEach(replayed)
    const unfinished = await claimPendingPreferences(fence.current)
    const removed = unfinished ? removeClearedPreferences(unfinished.preferences) : []
    if (removed.length) window.dispatchEvent(new CustomEvent(preferencesClearedEvent, { detail: { keys: removed } }))
    await finishClear(fence.current)
  }
  for (const [sessionId, entry] of fence.entries) {
    if ('deleted' in entry) {
      const stored = storedVersion(sessionId)
      if (stored === null) continue
      if (tombstoneCovers(entry, stored)) { removeSessionRecord(sessionId); replayed(sessionId); continue }
      // A version the Delete never saw: an older build saved it after the tombstone
      // (#144, A1). It stays, and the fence describes it so this build can save it.
      const settled = { revision: stored.revision, writeId: stored.writeId, image: readStoredSession(sessionId)?.source.uploadedImage?.imageId ?? null }
      await reviveDeleted(generation, sessionId, settled)
      fence.entries.set(sessionId, settled)
      continue
    }
    if (entry.pending === undefined) continue
    const stored = storedVersion(sessionId)
    // Not yet in this view (stale, or the saving tab stopped): it is the newest
    // record, so write it. A newer record means the intent was superseded.
    if (stored === null || (stored.revision < entry.revision)) { writeSessionRecord(sessionId, entry.pending); replayed(sessionId) }
    else if (stored.revision === entry.revision && stored.writeId !== entry.writeId) {
      // Another write holds this revision: one that bypassed the fence (an older
      // build, or a lost fence database). Which of the two is newer cannot be told,
      // so neither overwrites the other: the pending strokes become their own
      // drawing, and the entry then describes the stored record, so saves building
      // on it are not refused forever (#144, GR3-2, C3-2).
      const record = readStoredSession(sessionId)
      await preservePendingAsCopy(generation, sessionId, entry.pending)
      const settled = { revision: stored.revision, writeId: stored.writeId, image: record?.source.uploadedImage?.imageId ?? null }
      await finishWrite(generation, sessionId, entry.writeId, settled)
      fence.entries.set(sessionId, settled)
      continue
    }
    await finishWrite(generation, sessionId, entry.writeId)
    fence.entries.set(sessionId, { revision: entry.revision, writeId: entry.writeId, ...(entry.image !== undefined ? { image: entry.image } : {}) })
  }
  return { ...fence, generation }
}

// Call while holding the work lock. Keeps the record of a pending fence entry for
// `sessionId` as a separate drawing, whose id comes from the entry itself: a repeat
// after an interruption finds the same copy instead of making another.
async function preservePendingAsCopy(generation: string, sessionId: string, pending: string) {
  let session: SavedPracticeSession | null = null
  try { session = normalizeSavedPracticeSession(JSON.parse(pending)) } catch { /* Unreadable: nothing to keep. */ }
  if (!session) return
  const copyId = journalCopyId(`fence:${generation}:${sessionId}`, pending)
  if ((await readFence(generation, [copyId])).entries.has(copyId) || readStoredSession(copyId)) return
  const now = new Date().toISOString()
  const copy: SavedPracticeSession = { ...session, sessionId: copyId, title: `${session.title} copy`, createdAt: now, updatedAt: now, revision: 1, writeId: createWriteId(), clearGeneration: generation }
  try {
    await commitSessionRecord(generation, copy, null)
  } catch (error) {
    if (!(error instanceof StaleDrawingError)) throw error // StaleDrawingError: the copy exists already
  }
}

// Call while holding the work lock, after reconcileWithFence(). A journal is the last
// unsaved state of a tab that closed before its save could finish. Apply it only onto
// the record it was based on: the one the editor loaded or saved, or one of the
// editor's own in-flight writes. If another tab saved since, keep the strokes as a
// separate drawing instead of discarding them or merging stale ink. Journals from
// before Clear all, for a drawing deleted since, or whose strokes are already saved
// are dropped. Returns, for each drawing a journal was recovered from, the drawing it
// went into (itself, or a copy), and the drawing that was active before recovery.
type JournalRecovery = { byDrawing: Map<string, string>; activeBefore: string | null }
async function recoverPendingPracticeSaves(): Promise<JournalRecovery> {
  const byDrawing = new Map<string, string>()
  const activeBefore = readLocalValue(activePracticeKey)
  const keys = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)).filter((key): key is string => Boolean(key?.startsWith(pendingPracticePrefix)))
  for (const key of keys) {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw === null) continue
      const journal = JSON.parse(raw) as { session?: unknown; revision?: unknown; writeId?: unknown; ownWriteIds?: unknown; generation?: unknown } | null
      const session = normalizeSavedPracticeSession(journal?.session)
      const generation = journal?.generation
      const base = journal?.revision
      if (!session || typeof generation !== 'string' || generation !== workGeneration() || !(base === null || Number.isSafeInteger(base))) {
        window.localStorage.removeItem(key)
        continue
      }
      const baseRevision = base as number | null
      const entry = (await reconcileWithFence([session.sessionId])).entries.get(session.sessionId)
      if (workGeneration() !== generation || (entry && 'deleted' in entry)) {
        window.localStorage.removeItem(key)
        continue
      }
      const stored = readStoredSession(session.sessionId)
      const storedRevision = stored ? stored.revision ?? 0 : null
      // This tab's localStorage copy is behind the fence (WebKit): judging the journal
      // against it could drop strokes as "already saved". Retry on a later load. The
      // same revision from another save counts as behind too (#144, GR-4).
      if (fenceDiffers(entry, stored ? { revision: storedRevision!, writeId: stored.writeId } : null)) continue
      const own = Array.isArray(journal?.ownWriteIds) ? journal.ownWriteIds.filter((id): id is string => typeof id === 'string') : []
      // A journal without a writeId (older build) matches only a record without one:
      // a same-revision record from another save must not be overwritten.
      const base_: SaveBase = { revision: baseRevision, writeId: typeof journal?.writeId === 'string' ? journal.writeId : undefined, own }
      let recovered: SavedPracticeSession | null = null
      if (editorBase(session.sessionId, base_) !== undefined) {
        const next = { ...session, revision: (storedRevision ?? 0) + 1, writeId: createWriteId(), clearGeneration: generation }
        try {
          await commitSessionRecord(generation, next, stored ? { revision: storedRevision!, writeId: stored.writeId } : null)
          recovered = next
        } catch (error) {
          if (!(error instanceof StaleDrawingError)) throw error
        }
      }
      if (!recovered && !(stored !== null && makePracticeSaveSignature(stored) === makePracticeSaveSignature(session))) {
        // Recover into a drawing whose id comes from the journal itself, so an
        // interrupted recovery finishes the same copy instead of making another.
        const copyId = journalCopyId(key, raw)
        const copyEntry = (await reconcileWithFence([copyId])).entries.get(copyId)
        const existing = readStoredSession(copyId)
        if (existing) recovered = existing
        else if (copyEntry && 'deleted' in copyEntry) { /* The recovered copy was deleted since. */ }
        else if (copyEntry) continue // The copy exists but this tab cannot see it yet.
        else {
          const now = new Date().toISOString()
          const copy: SavedPracticeSession = { ...session, sessionId: copyId, title: `${session.title} copy`, createdAt: now, updatedAt: now, revision: 1, writeId: createWriteId(), clearGeneration: generation }
          await commitSessionRecord(generation, copy, null)
          recovered = copy
        }
      }
      if (recovered) {
        window.localStorage.setItem(activePracticeKey, recovered.sessionId)
        byDrawing.set(session.sessionId, recovered.sessionId)
      }
      window.localStorage.removeItem(key)
    } catch { /* Retain a valid journal if quota/storage prevents recovery. */ }
  }
  return { byDrawing, activeBefore }
}

// The drawing a Practice reload should open after journal recovery (#144, C2-8): the
// recovery of the drawing it asked for, else that drawing itself. A recovered journal
// of another drawing never takes its place (A6). Only a reload that asked for none
// opens the one journal it recovered (the closed tab was working on it).
function drawingToRestore(requested: string | null, recovery: JournalRecovery | null) {
  if (requested !== null) return recovery?.byDrawing.get(requested) ?? requested
  const asked = recovery?.activeBefore ?? null
  if (!recovery || recovery.byDrawing.size === 0) return asked
  if (asked && recovery.byDrawing.has(asked)) return recovery.byDrawing.get(asked)!
  return recovery.byDrawing.size === 1 ? [...recovery.byDrawing.values()][0] : asked
}

// onRecovered receives what journal recovery did (see drawingToRestore). `startup`:
// the page's first load, whose reconcile may move a fresh editor to a new generation.
async function loadPreviousWorkSessions(isCurrentRequest: () => boolean, onRecovered?: (recovery: JournalRecovery) => void, startup = false) {
  const recovery = await withWorkLock(async () => {
    if (startup) try { window.localStorage.removeItem(unusedPreferencesClearedKey) } catch { /* Storage unavailable: nothing to remove. */ }
    try {
      await reconcileWithFence(undefined, startup)
    } catch {
      // No fence now: list what localStorage holds; keep journals for a later load.
      await migrateLegacyPracticeAutosaves()
      return null
    }
    await migrateLegacyPracticeAutosaves()
    return recoverPendingPracticeSaves()
  })
  if (recovery) onRecovered?.(recovery)
  const ids = await withWorkLock(() => {
    try {
      // A tab with an old copy of the index can write it back without a drawing
      // another tab just added; list every saved record, not only indexed ones,
      // except leftovers from before Clear all, indexed or not (see
      // inCurrentGeneration; #144, R6-4).
      const indexed = readPreviousWorkIds()
      const unindexed = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
        .filter((key): key is string => Boolean(key?.startsWith(previousWorkSessionPrefix)))
        .map((key) => key.slice(previousWorkSessionPrefix.length))
        .filter((id) => !indexed.includes(id))
      return [...indexed, ...unindexed].filter((id) => inCurrentGeneration(window.localStorage.getItem(previousWorkSessionKey(id))))
    } catch {
      const recoveredIds = recoverPreviousWorkIdsFromSessions()
      try {
        window.localStorage.setItem(previousWorkIndexKey, JSON.stringify({ version: 1, ids: recoveredIds }))
      } catch {
        // Valid sessions can still be shown even if the repaired index cannot be written yet.
      }
      return recoveredIds
    }
  })
  const entries = ids.map((id) => {
    try {
      const rawSession = window.localStorage.getItem(previousWorkSessionKey(id))
      return { id, session: rawSession ? normalizeSavedPracticeSession(JSON.parse(rawSession)) : null }
    } catch {
      return { id, session: null }
    }
  })
  const sessions = entries
    .map(({ session }) => session)
    .filter((session): session is SavedPracticeSession => Boolean(session))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))

  const hydratedSessions = await Promise.all(sessions.map(hydrateUploadedImageSession))
  // A newer save/navigation/clear can change the index while image reads wait.
  // Return the hydrated gallery entries without rewriting newer local records.
  if (!isCurrentRequest()) return hydratedSessions
  // Repair under the same lock, and only if the exact pre-hydration record
  // still exists. Never rewrite an index or a drawing from a stale snapshot.
  await withWorkLock(async () => {
    if (!isCurrentRequest()) return
    for (const session of hydratedSessions) {
      const raw = window.localStorage.getItem(previousWorkSessionKey(session.sessionId))
      const generation = session.clearGeneration ?? '0'
      if (raw && !JSON.parse(raw).document && generation === workGeneration() && editorBase(session.sessionId, { revision: session.revision ?? 0, writeId: session.writeId }) !== undefined) {
        try {
          if (!await fenceAllows(generation, session.sessionId, { revision: session.revision ?? 0, writeId: session.writeId })) continue
          window.localStorage.setItem(previousWorkSessionKey(session.sessionId), serializeSessionRecord(session))
        } catch { /* The legacy record still loads; repair again next time. */ }
      }
    }
  })

  return hydratedSessions
}

function serializeSessionRecord(session: SavedPracticeSession) {
  return JSON.stringify({ ...session, source: serializePracticeSource(session.source) })
}

function writeSessionRecord(sessionId: string, record: string) {
  const currentIds = readPreviousWorkIds()
  const ids = [sessionId, ...currentIds.filter((id) => id !== sessionId)]
  // A failed payload write may leave a harmless missing index entry. Never
  // replace the drawing first and then report failure with an old revision.
  window.localStorage.setItem(previousWorkIndexKey, JSON.stringify({ version: 1, ids }))
  window.localStorage.setItem(previousWorkSessionKey(sessionId), record)
}

function writePreviousWorkSession(session: SavedPracticeSession) {
  writeSessionRecord(session.sessionId, serializeSessionRecord(session))
}

// Call while holding the work lock. Writes `saved` (revision and writeId already
// set) over the record `base` (null: none): first the fence intent, then localStorage.
// StaleDrawingError when the fence shows another tab got there first. Any other
// failure leaves localStorage unchanged and the fence as it was (or, if even the
// undo fails, holding this record as pending, which a later tab writes out).
async function commitSessionRecord(generation: string, saved: SavedPracticeSession, base: StoredVersion) {
  const record = serializeSessionRecord(saved)
  const writeId = saved.writeId!
  let previous
  try {
    previous = await beginWrite(generation, saved.sessionId, base, { revision: saved.revision!, writeId, record, image: saved.source.uploadedImage?.imageId ?? null })
  } catch (error) {
    throw error instanceof FenceRejectedError ? new StaleDrawingError() : error
  }
  try {
    writeSessionRecord(saved.sessionId, record)
  } catch (error) {
    await undoWrite(generation, saved.sessionId, writeId, previous).catch(() => undefined)
    throw error
  }
  // The pending entry already protects this revision; dropping the payload is tidying.
  await finishWrite(generation, saved.sessionId, writeId).catch(() => undefined)
}

// `base` describes the record the editor builds on (see SaveBase). The write happens
// only if both localStorage and the fence still agree; otherwise StaleDrawingError,
// and the caller shows the conflict. Pass `writeId` to know it before the write lands.
// The editor's generation changes only by adoption at startup (see generationAdoptedEvent).
// `photo`: the uploaded image the record names, written again here if orphan cleanup
// removed it before this save's fence step (see ensureUploadedImageStored).
async function savePreviousWorkSession(session: SavedPracticeSession, base: SaveBase, generation: string, isCurrent: () => boolean = () => true, writeId = createWriteId(), photo: UploadedImageState | null = null) {
  return withWorkLock(async () => {
    if (!isCurrent()) return null
    const fence = await reconcileWithFence([session.sessionId])
    if (workGeneration() !== generation) throw new StaleDrawingError()
    const stored = editorBase(session.sessionId, base)
    if (stored === undefined) throw new StaleDrawingError()
    // beginWrite would refuse this save (another tab deleted the drawing or saved past
    // its base): refuse it before writing its photo back, which would leave an
    // orphan (#144, R5-3).
    if (fenceDiffers(fence.entries.get(session.sessionId), stored)) throw new StaleDrawingError()
    if (photo) await ensureUploadedImageStored(photo)
    const saved = { ...session, clearGeneration: generation, revision: (stored?.revision ?? 0) + 1, writeId }
    await commitSessionRecord(generation, saved, stored)
    return saved
  })
}

async function deletePreviousWorkSession(sessionId: string, preserveImageId?: string) {
  const deletedSession = await withWorkLock(async () => {
    // Settle this tab's view first, so the record read below (and its image) is the
    // newest, not a stale copy (#144, GR-8). A failure fails the Delete, retryably.
    try {
      await reconcileWithFence([sessionId])
    } catch (error) {
      if (!(error instanceof FenceUnavailableError)) throw error
    }
    const rawSession = window.localStorage.getItem(previousWorkSessionKey(sessionId))
    const deletedSession = (() => {
      try {
        return rawSession ? normalizeSavedPracticeSession(JSON.parse(rawSession)) : null
      } catch {
        return null
      }
    })()
    const ids = readPreviousWorkIds().filter((id) => id !== sessionId)
    // Tombstone first: once it commits no tab can save this drawing back, however
    // old its localStorage copy. If it cannot commit, nothing is deleted and the
    // caller reports it. Without IndexedDB no tab of this build can save here at all.
    try {
      await markDeleted(workGeneration(), sessionId, storedVersion(sessionId))
    } catch (error) {
      if (!(error instanceof FenceUnavailableError)) throw error
    }
    window.localStorage.removeItem(previousWorkSessionKey(sessionId))
    if (readLocalValue(activePracticeKey) === sessionId) window.localStorage.removeItem(activePracticeKey)
    window.localStorage.setItem(previousWorkIndexKey, JSON.stringify({ version: 1, ids }))
    return deletedSession
  })
  const imageId = deletedSession?.source.uploadedImage?.imageId
  const imageCleanupPending = imageId ? !(await deleteUploadedImageRecordIfUnused(imageId, imageId === preserveImageId)) : false
  return { imageCleanupPending }
}

async function deleteAllPreviousWorkSessions() {
  return withWorkLock(async () => {
    const nextGeneration = createPracticeSessionId()
    // Retire first: once it commits no tab can save into the old generation, however
    // old its localStorage copy, and a tab that sees the old generation finishes this
    // Clear itself. Preferences go in that same step, once, so one another tab sets
    // while the photos are wiped is newer than this Clear and stays (C4-5, R7-1). If it
    // fails, nothing else is cleared and the caller reports it.
    let removed: string[] | undefined
    const removePreferences = () => { removed ??= removeClearedPreferences() }
    try {
      await retireGeneration(workGeneration(), nextGeneration, removePreferences)
    } catch (error) {
      if (!(error instanceof FenceUnavailableError)) {
        // The commit itself failed: the preferences are gone, the drawings stay. Drop
        // the live copy too. No marker exists, so nothing saved from now on is removed.
        if (removed?.length) window.dispatchEvent(new CustomEvent(preferencesClearedEvent, { detail: { keys: removed } }))
        throw error
      }
      removePreferences()
    }
    // Then the photos, still before any tab can see the new generation (#144, GR-2,
    // C2-6). Save a copy writes its photo only once it reads the new generation, so
    // no photo written for the new generation can be wiped here. A failed wipe does
    // not stop the Clear; it is reported, and orphan cleanup retries it.
    let imageCleanupPending = false
    try {
      await queueUploadedImageWrite(async () => {
        activeUploadedImageIds.clear()
        const db = await openUploadedImageDb()
        const tx = db.transaction(uploadedImageStoreName, 'readwrite')
        tx.objectStore(uploadedImageStoreName).clear()
        await imageTransactionDone(tx, 'Could not clear image storage')
      })
    } catch {
      imageCleanupPending = true
    }
    const ownedSessionKeys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
      .filter((key): key is string => Boolean(key?.startsWith(previousWorkSessionPrefix)))
    ownedSessionKeys.forEach((key) => window.localStorage.removeItem(key))
    window.localStorage.removeItem(previousWorkIndexKey)
    Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)).filter((key): key is string => Boolean(key?.startsWith(pendingPracticePrefix))).forEach((key) => window.localStorage.removeItem(key))

    const legacyKeys = Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index))
      .filter((key): key is string => Boolean(key?.startsWith(legacyPracticeAutosavePrefix)))
    legacyKeys.forEach((key) => window.localStorage.removeItem(key))
    // The new generation last: a Clear that stops before this leaves this tab's view
    // on a retired generation, and the next lock holder finishes it (completeClear).
    // One that stops after it is finished from the marker (#144, C4-3, R5-5).
    window.localStorage.setItem(clearGenerationKey, nextGeneration)
    // If the marker cannot be removed, the next lock holder finishes this Clear again:
    // it removes only leftovers of the retired generations, and no preference (R7-1),
    // so nothing saved since is lost. Report it anyway rather than claim the Clear is
    // done (C4-5).
    let finishPending = false
    try { await finishClear(nextGeneration) } catch (error) { finishPending = !(error instanceof FenceUnavailableError) }
    return { imageCleanupPending, finishPending }
  })
}

function formatPreviousWorkDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Saved work'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function loadDrawingPreferences() {
  try {
    const rawPreferences = window.localStorage.getItem(drawingPreferencesKey)
    return {
      preferences: normalizeDrawingPreferences(rawPreferences ? JSON.parse(rawPreferences) : null),
      message: '',
    }
  } catch {
    return {
      preferences: { ...emptyDrawingPreferences },
      message: 'Favorites and recent picks will last for this visit only.',
    }
  }
}

function loadLearningProgress() {
  try {
    const rawProgress = window.localStorage.getItem(learningProgressKey)
    return { progress: normalizeLearningProgress(rawProgress ? JSON.parse(rawProgress) : null), message: '' }
  } catch {
    return { progress: { ...emptyLearningProgress, stepByLessonId: {} }, message: 'Lesson progress will last for this visit only.' }
  }
}

function loadSavedAlignment() {
  try {
    const rawAlignment = window.localStorage.getItem(savedAlignmentKey)
    return normalizeTraceAlignment(rawAlignment ? JSON.parse(rawAlignment) : null)
  } catch {
    return null
  }
}

function lerp(start: number, end: number, amount: number) {
  return start + (end - start) * amount
}

function normalizeRotation(degrees: number) {
  return ((((degrees + 180) % 360) + 360) % 360) - 180
}

function lerpRotation(start: number, end: number, amount: number) {
  return normalizeRotation(start + normalizeRotation(end - start) * amount)
}

function normalizeAngle(degrees: number) {
  let angle = degrees
  while (angle > 90) angle -= 180
  while (angle < -90) angle += 180
  return angle
}

function paperEdgeRotation(majorAxisDegrees: number) {
  const angle = normalizeAngle(majorAxisDegrees)
  if (Math.abs(angle) > 45) return angle + (angle < 0 ? 90 : -90)
  return angle
}

function svgToDataUrl(svg: string) {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const drawingImageSrcById = new Map(drawings.map((drawing) => [drawing.id, svgToDataUrl(drawing.svg)]))

function drawingImageSrc(drawing: Drawing) {
  return drawingImageSrcById.get(drawing.id) ?? svgToDataUrl(drawing.svg)
}

function familyWorksheetOptions(activity: FamilyActivity): WorksheetOptions {
  return { title: activity.title, subtitle: activity.description, steps: activity.steps }
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('Image could not be loaded.'))
    image.src = src
  })
}

function getScaledImageSize(width: number, height: number, maxDimension: number) {
  const scale = Math.min(1, maxDimension / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function yieldToBrowser() {
  return new Promise<void>((resolve) => window.setTimeout(resolve, 0))
}

function canvasToPngDataUrl(canvas: HTMLCanvasElement) {
  return new Promise<string>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Could not encode cleaned image.'))
        return
      }

      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(new Error('Could not read cleaned image.'))
      reader.readAsDataURL(blob)
    }, 'image/png')
  })
}

function sampleBackgroundColor(data: Uint8ClampedArray, width: number, height: number): [number, number, number] {
  if (width < 1 || height < 1) return [255, 255, 255]

  const desiredCornerSize = clamp(Math.round(Math.min(width, height) * 0.045), 4, 28)
  const cornerWidth = Math.max(1, Math.min(width, desiredCornerSize))
  const cornerHeight = Math.max(1, Math.min(height, desiredCornerSize))
  const corners = [
    [0, 0],
    [width - cornerWidth, 0],
    [0, height - cornerHeight],
    [width - cornerWidth, height - cornerHeight],
  ]
  let red = 0
  let green = 0
  let blue = 0
  let count = 0

  for (const [startX, startY] of corners) {
    for (let y = startY; y < startY + cornerHeight; y += 1) {
      for (let x = startX; x < startX + cornerWidth; x += 1) {
        const offset = (y * width + x) * 4
        if (data[offset + 3] < 12) continue
        red += data[offset]
        green += data[offset + 1]
        blue += data[offset + 2]
        count += 1
      }
    }
  }

  if (!count) return [255, 255, 255]

  const background: [number, number, number] = [red / count, green / count, blue / count]
  return background.every(Number.isFinite) ? background : [255, 255, 255]
}

async function removeBackgroundFromImageData(imageData: ImageData, tolerance: number) {
  const { data, width, height } = imageData
  const [backgroundRed, backgroundGreen, backgroundBlue] = sampleBackgroundColor(data, width, height)
  const cutDistance = 18 + tolerance * 1.42
  const featherDistance = 44
  const chunkBytes = UPLOAD_CLEANUP_CHUNK_PIXELS * 4

  for (let chunkStart = 0; chunkStart < data.length; chunkStart += chunkBytes) {
    const chunkEnd = Math.min(data.length, chunkStart + chunkBytes)

    for (let offset = chunkStart; offset < chunkEnd; offset += 4) {
      const redDistance = data[offset] - backgroundRed
      const greenDistance = data[offset + 1] - backgroundGreen
      const blueDistance = data[offset + 2] - backgroundBlue
      const colorDistance = Math.sqrt(redDistance * redDistance + greenDistance * greenDistance + blueDistance * blueDistance)

      if (colorDistance <= cutDistance) {
        data[offset + 3] = 0
        continue
      }

      if (colorDistance <= cutDistance + featherDistance) {
        const alphaScale = clamp((colorDistance - cutDistance) / featherDistance, 0, 1)
        data[offset + 3] = Math.round(data[offset + 3] * alphaScale)
      }
    }

    if (chunkEnd < data.length) await yieldToBrowser()
  }
}

async function convertTinyImageToOutline(imageData: ImageData, detail: number) {
  const { data } = imageData
  const toneCutoff = 210 - detail * 1.35
  const chunkBytes = UPLOAD_CLEANUP_CHUNK_PIXELS * 4

  for (let chunkStart = 0; chunkStart < data.length; chunkStart += chunkBytes) {
    const chunkEnd = Math.min(data.length, chunkStart + chunkBytes)

    for (let offset = chunkStart; offset < chunkEnd; offset += 4) {
      const grayscale = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]
      const darkness = 255 - grayscale
      const alpha = clamp((darkness - toneCutoff) * 2.2, 0, 210) * (data[offset + 3] / 255)
      data[offset] = 20
      data[offset + 1] = 32
      data[offset + 2] = 51
      data[offset + 3] = Math.round(alpha)
    }

    if (chunkEnd < data.length) await yieldToBrowser()
  }
}

async function convertImageDataToOutline(imageData: ImageData, detail: number) {
  const { data, width, height } = imageData

  if (width < 3 || height < 3) {
    await convertTinyImageToOutline(imageData, detail)
    return
  }

  const grayscale = new Float32Array(width * height)
  const output = new Uint8ClampedArray(data.length)
  const edgeCutoff = 182 - detail * 1.42
  const toneCutoff = 210 - detail * 1.35

  for (let indexStart = 0; indexStart < width * height; indexStart += UPLOAD_CLEANUP_CHUNK_PIXELS) {
    const indexEnd = Math.min(width * height, indexStart + UPLOAD_CLEANUP_CHUNK_PIXELS)

    for (let index = indexStart; index < indexEnd; index += 1) {
      const offset = index * 4
      const grayscaleValue = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]
      const darkness = 255 - grayscaleValue
      const toneAlpha = clamp((darkness - toneCutoff) * 2.2, 0, 170)
      const sourceAlpha = data[offset + 3] / 255
      grayscale[index] = grayscaleValue
      output[offset] = 20
      output[offset + 1] = 32
      output[offset + 2] = 51
      output[offset + 3] = Math.round(toneAlpha * sourceAlpha)
    }

    if (indexEnd < width * height) await yieldToBrowser()
  }

  for (let yStart = 1; yStart < height - 1; yStart += 72) {
    const yEnd = Math.min(height - 1, yStart + 72)

    for (let y = yStart; y < yEnd; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const index = y * width + x
        const topLeft = grayscale[index - width - 1]
        const top = grayscale[index - width]
        const topRight = grayscale[index - width + 1]
        const left = grayscale[index - 1]
        const right = grayscale[index + 1]
        const bottomLeft = grayscale[index + width - 1]
        const bottom = grayscale[index + width]
        const bottomRight = grayscale[index + width + 1]
        const gx = -topLeft + topRight - 2 * left + 2 * right - bottomLeft + bottomRight
        const gy = -topLeft - 2 * top - topRight + bottomLeft + 2 * bottom + bottomRight
        const edgeStrength = Math.sqrt(gx * gx + gy * gy)
        const darkness = 255 - grayscale[index]
        const edgeAlpha = clamp((edgeStrength - edgeCutoff) * 2.35, 0, 255)
        const toneAlpha = clamp((darkness - toneCutoff) * 2.2, 0, 170)
        const sourceAlpha = data[index * 4 + 3] / 255
        const alpha = Math.round(Math.max(edgeAlpha, toneAlpha) * sourceAlpha)
        const offset = index * 4

        output[offset] = 20
        output[offset + 1] = 32
        output[offset + 2] = 51
        output[offset + 3] = alpha
      }
    }

    if (yEnd < height - 1) await yieldToBrowser()
  }

  data.set(output)
}

async function processUploadedImage(src: string, options: UploadCleanupOptions) {
  const image = await loadImage(src)
  const canvas = document.createElement('canvas')
  const size = getScaledImageSize(image.naturalWidth || image.width, image.naturalHeight || image.height, UPLOAD_CLEANUP_MAX_DIMENSION)
  canvas.width = size.width
  canvas.height = size.height

  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas is unavailable.')

  await yieldToBrowser()
  context.drawImage(image, 0, 0, size.width, size.height)
  await yieldToBrowser()
  const imageData = context.getImageData(0, 0, size.width, size.height)
  await yieldToBrowser()

  if (options.mode === 'background') {
    await removeBackgroundFromImageData(imageData, options.backgroundTolerance)
  } else {
    await convertImageDataToOutline(imageData, options.outlineDetail)
  }

  context.putImageData(imageData, 0, 0)
  return canvasToPngDataUrl(canvas)
}

function isPaperPixel(r: number, g: number, b: number) {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  const saturation = max - min

  return luminance > 145 && saturation < 78 && r > 118 && g > 118 && b > 108
}

function mapVideoRectToStage(
  video: HTMLVideoElement,
  stage: HTMLDivElement,
  rect: { centerX: number; centerY: number; width: number; height: number; rotation: number; confidence: number },
  sampleWidth: number,
  sampleHeight: number,
): PaperDetection | null {
  const videoWidth = video.videoWidth
  const videoHeight = video.videoHeight
  const stageRect = stage.getBoundingClientRect()

  if (!videoWidth || !videoHeight || !stageRect.width || !stageRect.height) return null

  const scaleToVideoX = videoWidth / sampleWidth
  const scaleToVideoY = videoHeight / sampleHeight
  // Use the actual width-fitted video frame. Panel/fullscreen height changes
  // reveal more of the frame without rescaling the paper relative to the guide.
  const videoRect = video.getBoundingClientRect()
  const renderScale = videoRect.width / videoWidth
  const offsetX = videoRect.left - stageRect.left
  const offsetY = videoRect.top - stageRect.top

  const videoCenterX = rect.centerX * scaleToVideoX
  const videoCenterY = rect.centerY * scaleToVideoY
  const stageCenterX = offsetX + videoCenterX * renderScale
  const stageCenterY = offsetY + videoCenterY * renderScale
  const stageWidth = rect.width * scaleToVideoX * renderScale
  const stageHeight = rect.height * scaleToVideoY * renderScale

  return {
    centerX: stageCenterX,
    centerY: stageCenterY,
    width: stageWidth,
    height: stageHeight,
    rotation: rect.rotation,
    confidence: rect.confidence,
    stageWidth: stageRect.width,
    stageHeight: stageRect.height,
  }
}

function detectPaperRectangle(video: HTMLVideoElement, stage: HTMLDivElement, canvas: HTMLCanvasElement): PaperDetection | null {
  const videoWidth = video.videoWidth
  const videoHeight = video.videoHeight
  if (!videoWidth || !videoHeight) return null

  const sampleWidth = PAPER_SCAN_WIDTH
  const sampleHeight = Math.max(90, Math.round((videoHeight / videoWidth) * sampleWidth))
  canvas.width = sampleWidth
  canvas.height = sampleHeight

  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null

  context.drawImage(video, 0, 0, sampleWidth, sampleHeight)
  const { data } = context.getImageData(0, 0, sampleWidth, sampleHeight)
  const totalPixels = sampleWidth * sampleHeight
  const mask = new Uint8Array(totalPixels)

  for (let pixel = 0; pixel < totalPixels; pixel += 1) {
    const offset = pixel * 4
    if (isPaperPixel(data[offset], data[offset + 1], data[offset + 2])) {
      mask[pixel] = 1
    }
  }

  const visited = new Uint8Array(totalPixels)
  const stack: number[] = []
  let bestPoints: Array<[number, number]> = []

  for (let index = 0; index < totalPixels; index += 1) {
    if (!mask[index] || visited[index]) continue

    const points: Array<[number, number]> = []
    stack.push(index)
    visited[index] = 1

    while (stack.length) {
      const current = stack.pop()
      if (current === undefined) continue

      const x = current % sampleWidth
      const y = Math.floor(current / sampleWidth)
      points.push([x, y])

      const neighbors = [current - 1, current + 1, current - sampleWidth, current + sampleWidth]
      for (const neighbor of neighbors) {
        if (neighbor < 0 || neighbor >= totalPixels || visited[neighbor] || !mask[neighbor]) continue
        const neighborX = neighbor % sampleWidth
        if (Math.abs(neighborX - x) > 1) continue
        visited[neighbor] = 1
        stack.push(neighbor)
      }
    }

    if (points.length > bestPoints.length) {
      bestPoints = points
    }
  }

  if (bestPoints.length < totalPixels * PAPER_MIN_AREA_RATIO) return null

  const sum = bestPoints.reduce((acc, [x, y]) => ({ x: acc.x + x, y: acc.y + y }), { x: 0, y: 0 })
  const centerX = sum.x / bestPoints.length
  const centerY = sum.y / bestPoints.length

  let covarianceXX = 0
  let covarianceYY = 0
  let covarianceXY = 0

  for (const [x, y] of bestPoints) {
    const dx = x - centerX
    const dy = y - centerY
    covarianceXX += dx * dx
    covarianceYY += dy * dy
    covarianceXY += dx * dy
  }

  const theta = 0.5 * Math.atan2(2 * covarianceXY, covarianceXX - covarianceYY)
  const cos = Math.cos(theta)
  const sin = Math.sin(theta)
  let minA = Number.POSITIVE_INFINITY
  let maxA = Number.NEGATIVE_INFINITY
  let minB = Number.POSITIVE_INFINITY
  let maxB = Number.NEGATIVE_INFINITY

  for (const [x, y] of bestPoints) {
    const a = x * cos + y * sin
    const b = -x * sin + y * cos
    minA = Math.min(minA, a)
    maxA = Math.max(maxA, a)
    minB = Math.min(minB, b)
    maxB = Math.max(maxB, b)
  }

  const major = maxA - minA
  const minor = maxB - minB
  if (major < sampleWidth * 0.2 || minor < sampleHeight * 0.16) return null

  const majorAxisDegrees = normalizeAngle((theta * 180) / Math.PI)
  const rotation = paperEdgeRotation(majorAxisDegrees)
  const majorAxisIsVertical = Math.abs(majorAxisDegrees) > 45
  const paperWidth = majorAxisIsVertical ? minor : major
  const paperHeight = majorAxisIsVertical ? major : minor
  const centerA = (minA + maxA) / 2
  const centerB = (minB + maxB) / 2
  const boxCenterX = centerA * cos - centerB * sin
  const boxCenterY = centerA * sin + centerB * cos
  const fillRatio = clamp(bestPoints.length / Math.max(major * minor, 1), 0, 1)
  const areaRatio = clamp(bestPoints.length / totalPixels / 0.35, 0, 1)
  const confidence = clamp(fillRatio * 0.7 + areaRatio * 0.3, 0, 1)

  if (confidence < 0.35) return null

  return mapVideoRectToStage(video, stage, {
    centerX: boxCenterX,
    centerY: boxCenterY,
    width: paperWidth,
    height: paperHeight,
    rotation,
    confidence,
  }, sampleWidth, sampleHeight)
}

function assessPaperFrame(canvas: HTMLCanvasElement): { status: 'too-dark' | 'too-close'; message: string } | null {
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context || !canvas.width || !canvas.height) return null
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data
    let luminanceTotal = 0
    let brightNeutralPixels = 0
    let sampledPixels = 0
    for (let offset = 0; offset < data.length; offset += 16) {
      const red = data[offset]
      const green = data[offset + 1]
      const blue = data[offset + 2]
      luminanceTotal += 0.299 * red + 0.587 * green + 0.114 * blue
      if (isPaperPixel(red, green, blue)) brightNeutralPixels += 1
      sampledPixels += 1
    }
    const averageLuminance = luminanceTotal / Math.max(sampledPixels, 1)
    const brightNeutralRatio = brightNeutralPixels / Math.max(sampledPixels, 1)
    if (averageLuminance < 72) return { status: 'too-dark', message: PAPER_TOO_DARK_MESSAGE }
    if (brightNeutralRatio > 0.78) return { status: 'too-close', message: PAPER_TOO_CLOSE_MESSAGE }
    return null
  } catch {
    return null
  }
}

function App() {
  const [mode, setModeState] = useState<AppMode>(modeFromLocation)
  const [helpOpen, setHelpOpen] = useState(false)
  const [navOpen, setNavOpen] = useState(false)
  const [uploadMessage, setUploadMessage] = useState('')
  const [pickerState, setPickerState] = useState<PickerState>({ category: 'all', difficulty: 'all', query: '', favoritesOnly: false })
  const pickerScrollRef = useRef(0)
  const paperMissSinceRef = useRef<number | null>(null)
  const closeHelp = useCallback(() => setHelpOpen(false), [])
  const [selectedDrawing, setSelectedDrawing] = useState<Drawing>(drawings[0])
  const [uploadedImage, setUploadedImage] = useState<UploadedImageState | null>(null)
  const [uploadedImageGeneration, setUploadedImageGeneration] = useState(0)
  const [uploadedImageSaveErrorId, setUploadedImageSaveErrorId] = useState<string | null>(null)
  const [previousWorkSessions, setPreviousWorkSessions] = useState<SavedPracticeSession[]>([])
  const [initialPracticeRequest] = useState(() => modeFromLocation() === 'practice' ? readLocalValue(activePracticeKey) : null)
  const [practiceRestorePending, setPracticeRestorePending] = useState(Boolean(initialPracticeRequest))
  const [activePracticeSession, setActivePracticeSession] = useState<SavedPracticeSession | null>(null)
  const [initialDrawingPreferences] = useState(loadDrawingPreferences)
  const [drawingPreferences, setDrawingPreferences] = useState<DrawingPreferences>(initialDrawingPreferences.preferences)
  const [drawingPreferencesMessage, setDrawingPreferencesMessage] = useState(initialDrawingPreferences.message)
  const [drawingPreferencesClearInProgress, setDrawingPreferencesClearInProgress] = useState(false)
  const [initialLearningProgress] = useState(loadLearningProgress)
  const [learningProgress, setLearningProgress] = useState<LearningProgress>(initialLearningProgress.progress)
  const [learningProgressMessage, setLearningProgressMessage] = useState(initialLearningProgress.message)
  const [selectedLesson, setSelectedLesson] = useState<GuidedLesson>(() => guidedLessons.find((lesson) => lesson.id === readLocalValue(activeLessonKey)) ?? guidedLessons[0])
  const [savedAlignment, setSavedAlignment] = useState<TraceAlignment | null>(loadSavedAlignment)
  const [selectedActivityId, setSelectedActivityId] = useState(familyActivities[0].id)
  const worksheetApproval = useWebTransfer(mode === 'picker' && !drawingPreferencesClearInProgress
    ? JSON.stringify([mode, pickerState, pickerState.favoritesOnly ? drawingPreferences.favoriteIds : []])
    : mode === 'together' ? `activity:${selectedActivityId}` : null)
  const [practiceActivityId, setPracticeActivityId] = useState<string | undefined>()
  const [traceSurface, setTraceSurface] = useState<TraceSurface>(() => { try { return normalizeModePreference(JSON.parse(readLocalValue(modePreferenceKey) ?? 'null')).mode } catch { return 'camera' } })
  const [uploadCleanupMode, setUploadCleanupMode] = useState<UploadCleanupMode>('original')
  const [backgroundTolerance, setBackgroundTolerance] = useState(48)
  const [outlineDetail, setOutlineDetail] = useState(62)
  const [uploadCleanupStatus, setUploadCleanupStatus] = useState<UploadCleanupStatus>('idle')
  const [uploadCleanupMessage, setUploadCleanupMessage] = useState(UPLOAD_CLEANUP_IDLE_MESSAGE)
  const [transform, setTransform] = useState<Transform>(defaultTransform)
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>('idle')
  const [cameraError, setCameraError] = useState('')
  const [paperDetection, setPaperDetection] = useState<PaperDetection | null>(null)
  const [paperDetectionStatus, setPaperDetectionStatus] = useState<PaperDetectionStatus>('idle')
  const [paperDetectionMessage, setPaperDetectionMessage] = useState(PAPER_IDLE_MESSAGE)
  const [paperLockEnabled, setPaperLockEnabled] = useState(false)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const paperCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const dragRef = useRef({ active: false, startX: 0, startY: 0, baseX: 0, baseY: 0 })
  const cameraRequestRef = useRef(0)
  const cameraMayStartRef = useRef(false)
  const mountedRef = useRef(false)
  const modeRef = useRef<AppMode>(mode)
  const paperLockEnabledRef = useRef(false)
  const uploadCleanupRequestRef = useRef(0)
  const uploadOperationGenerationRef = useRef(0)
  const uploadedImageSaveSignatureRef = useRef('')
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null)
  const practiceSaveHandlerRef = useRef<(() => Promise<boolean>) | null>(null)
  const drawingPreferencesRef = useRef(drawingPreferences)
  const learningProgressRef = useRef(learningProgress)
  const drawingPreferencesClearInProgressRef = useRef(false)
  const previousWorkOperationGenerationRef = useRef(0)
  // Shared navigation/source generation. Preserve this in the navigation wrapper
  // when integrating picker scroll/menu state from the surfaces PR (#39).
  const practiceRequestGenerationRef = useRef(0)
  const cancelPracticeRequest = useCallback(() => {
    practiceRequestGenerationRef.current += 1
    setPracticeRestorePending(false)
    return practiceRequestGenerationRef.current
  }, [])
  const setMode = useCallback((nextMode: AppMode) => {
    cancelPracticeRequest()
    if (modeRef.current === 'picker' && nextMode !== 'picker') pickerScrollRef.current = window.scrollY
    modeRef.current = nextMode
    setNavOpen(false)
    setModeState(nextMode)
  }, [cancelPracticeRequest])
  const historyReadyRef = useRef(false)
  const historyNavigationRef = useRef(false)
  const historyEventHashRef = useRef('')
  const historyRouteRequestRef = useRef(0)

  const overlaySrc = uploadedImage?.processedSrc ?? drawingImageSrc(selectedDrawing)
  const pictureName = uploadedImage ? uploadedImage.fileName : selectedDrawing.name
  const pictureTheme = uploadedImage ? `Local upload · ${uploadCleanupMode === 'original' ? 'Original image' : uploadCleanupMode === 'background' ? 'Background cleanup' : 'Line-art cleanup'}` : selectedDrawing.theme

  const saveDrawingPreferences = useCallback((nextPreferences: DrawingPreferences) => {
    if (drawingPreferencesClearInProgressRef.current) return
    const normalizedPreferences = normalizeDrawingPreferences(nextPreferences)
    drawingPreferencesRef.current = normalizedPreferences
    setDrawingPreferences(normalizedPreferences)
    try {
      window.localStorage.setItem(drawingPreferencesKey, JSON.stringify(normalizedPreferences))
      setDrawingPreferencesMessage('')
    } catch {
      setDrawingPreferencesMessage('Favorites and recent picks will last for this visit only.')
    }
  }, [])

  const favoriteDrawing = useCallback((drawingId: string) => {
    saveDrawingPreferences(toggleFavoriteDrawing(drawingPreferencesRef.current, drawingId))
  }, [saveDrawingPreferences])

  const saveLearningProgress = useCallback((nextProgress: LearningProgress) => {
    if (drawingPreferencesClearInProgressRef.current) return
    const normalizedProgress = normalizeLearningProgress(nextProgress)
    learningProgressRef.current = normalizedProgress
    setLearningProgress(normalizedProgress)
    try {
      window.localStorage.setItem(learningProgressKey, JSON.stringify(normalizedProgress))
      setLearningProgressMessage('')
    } catch {
      setLearningProgressMessage('Lesson progress will last for this visit only.')
    }
  }, [])

  const restorePracticeOnLoad = useEffectEvent((session: SavedPracticeSession, current: () => boolean) => openPreviousWork(session, current))

  useEffect(() => {
    let cancelled = false
    const requestGeneration = practiceRequestGenerationRef.current
    const operationGeneration = previousWorkOperationGenerationRef.current
    const isCurrentRequest = () => !cancelled && requestGeneration === practiceRequestGenerationRef.current
      && operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current
    const task = window.setTimeout(() => {
      let recovery: JournalRecovery | null = null
      void loadPreviousWorkSessions(isCurrentRequest, (result) => { recovery = result }, true).then(async (sessions) => {
        if (!cancelled && operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current) {
          // Hydration may finish after a newer drawing has already autosaved.
          // Keep those newer in-memory records in the gallery as well.
          setPreviousWorkSessions((current) => [...current, ...sessions.filter((session) => !current.some((saved) => saved.sessionId === session.sessionId))])
          // A pending journal recovered on this load (in place or as a copy) is the
          // drawing the closed tab was working on: reopen it, not the one recorded before.
          const restoringPractice = Boolean(initialPracticeRequest) || modeRef.current === 'practice'
          const restoreId = restoringPractice ? drawingToRestore(initialPracticeRequest, recovery) ?? readLocalValue(activePracticeKey) : null
          if (restoreId && isCurrentRequest()) {
            const active = sessions.find((session) => session.sessionId === restoreId)
            if (active) await restorePracticeOnLoad(active, isCurrentRequest)
          }
          void cleanupOrphanedUploadedImageRecords()
        }
      }).catch(() => undefined).finally(() => { if (!cancelled) setPracticeRestorePending(false) })
    }, 0)

    return () => {
      cancelled = true
      window.clearTimeout(task)
    }
  }, [initialPracticeRequest])

  useEffect(() => {
    let timer: number | undefined
    let cancelled = false
    const refresh = (event: StorageEvent) => {
      if (event.key !== null && event.key !== clearGenerationKey && event.key !== previousWorkIndexKey && !event.key.startsWith(previousWorkSessionPrefix)) return
      if (event.key === clearGenerationKey || event.key === null) {
        previousWorkOperationGenerationRef.current += 1
        uploadOperationGenerationRef.current += 1
        uploadCleanupRequestRef.current += 1
      }
      reload()
    }
    const reload = () => {
      window.clearTimeout(timer)
      const generation = workGeneration()
      const current = () => !cancelled && generation === workGeneration()
      timer = window.setTimeout(() => { void loadPreviousWorkSessions(current).then((sessions) => { if (current()) setPreviousWorkSessions(sessions) }).catch(() => undefined) }, 50)
    }
    // This tab wrote or removed records while settling with the fence (orphan cleanup,
    // a photo's cleanup, another drawing's save) or finished a Clear: no storage event
    // reports that here, so list again (#144, C4-2). The reload's own reconcile finds
    // nothing left to settle, so this does not repeat.
    window.addEventListener('storage', refresh)
    window.addEventListener(recordReplayedEvent, reload)
    window.addEventListener(generationAdoptedEvent, reload)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.removeEventListener('storage', refresh)
      window.removeEventListener(recordReplayedEvent, reload)
      window.removeEventListener(generationAdoptedEvent, reload)
    }
  }, [])

  useEffect(() => {
    const syncSurface = (event: StorageEvent) => {
      if (event.key !== modePreferenceKey && event.key !== clearGenerationKey && event.key !== null) return
      if (drawingPreferencesClearInProgressRef.current) return
      try {
        const raw = event.key === modePreferenceKey ? event.newValue : readLocalValue(modePreferenceKey)
        setTraceSurface(normalizeModePreference(JSON.parse(raw ?? 'null')).mode)
      } catch { setTraceSurface('camera') }
    }
    window.addEventListener('storage', syncSurface)
    return () => window.removeEventListener('storage', syncSurface)
  }, [])

  // Clear all removed preferences this tab still holds in live state: finishing a
  // stopped Clear here (preferencesClearedEvent), or another tab's Clear (storage).
  // Drop the live copy too, or the next favorite or lesson step writes the cleared
  // values back (#144, C4-4).
  useEffect(() => {
    const reset = (keys: readonly string[]) => {
      if (keys.includes(drawingPreferencesKey)) {
        drawingPreferencesRef.current = { ...emptyDrawingPreferences }
        setDrawingPreferences({ ...emptyDrawingPreferences })
      }
      if (keys.includes(learningProgressKey)) {
        learningProgressRef.current = { ...emptyLearningProgress, stepByLessonId: {} }
        setLearningProgress({ ...emptyLearningProgress, stepByLessonId: {} })
      }
      if (keys.includes(activeLessonKey)) setSelectedLesson(guidedLessons[0])
      if (keys.includes(savedAlignmentKey)) setSavedAlignment(null)
      if (keys.includes(modePreferenceKey)) setTraceSurface('camera')
    }
    const onCleared = (event: Event) => reset((event as CustomEvent<{ keys: string[] }>).detail.keys)
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return
      if (event.key === null) reset(clearedPreferenceKeys)
      else if (event.newValue === null && clearedPreferenceKeys.includes(event.key)) reset([event.key])
    }
    window.addEventListener(preferencesClearedEvent, onCleared)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(preferencesClearedEvent, onCleared)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const stopStream = useCallback((stream: MediaStream) => {
    stream.getTracks().forEach((track) => track.stop())
  }, [])

  const isCurrentCameraRequest = useCallback((requestId: number) => {
    return mountedRef.current && modeRef.current === 'trace' && cameraRequestRef.current === requestId
  }, [])

  const stopActiveCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null

    if (videoRef.current) {
      videoRef.current.pause()
      videoRef.current.srcObject = null
    }
  }, [])

  const stopCamera = useCallback(({ resetStatus = true }: { resetStatus?: boolean } = {}) => {
    cameraRequestRef.current += 1
    stopActiveCamera()

    if (resetStatus && mountedRef.current) {
      setCameraStatus('idle')
      setCameraError('')
    }
  }, [stopActiveCamera])

  const requestWakeLock = useCallback(async () => {
    if (wakeLockRef.current || document.visibilityState !== 'visible') return

    const wakeLock = (navigator as NavigatorWithWakeLock).wakeLock
    if (!wakeLock) return

    try {
      const sentinel = await wakeLock.request('screen')

      if (wakeLockRef.current || (modeRef.current !== 'trace' && modeRef.current !== 'practice') || document.visibilityState !== 'visible') {
        await sentinel.release()
        return
      }

      wakeLockRef.current = sentinel
      sentinel.addEventListener?.('release', () => {
        wakeLockRef.current = null
      })
    } catch {
      // Wake Lock is optional and unavailable in several mobile browsers.
    }
  }, [])

  const releaseWakeLock = useCallback(async () => {
    const sentinel = wakeLockRef.current
    wakeLockRef.current = null
    if (!sentinel) return

    try {
      await sentinel.release()
    } catch {
      // The lock may already be released by the browser.
    }
  }, [])

  const startCamera = useCallback(async () => {
    const requestId = cameraRequestRef.current + 1
    cameraRequestRef.current = requestId
    stopActiveCamera()

    if (!navigator.mediaDevices?.getUserMedia) {
      if (isCurrentCameraRequest(requestId)) {
        setCameraStatus('unsupported')
        setCameraError('This browser does not support camera access. You can still preview the tracing controls in demo mode.')
      }
      return
    }

    if (mountedRef.current) {
      setCameraStatus('starting')
      setCameraError('')
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      })

      if (!isCurrentCameraRequest(requestId)) {
        stopStream(stream)
        return
      }

      streamRef.current = stream
      stream.getVideoTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (mountedRef.current && modeRef.current === 'trace' && streamRef.current === stream) {
            setCameraStatus('idle')
            setCameraError('Camera stream ended. Tap Retry camera to restart.')
          }
        }, { once: true })
      })

      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }

      if (!isCurrentCameraRequest(requestId)) {
        stopActiveCamera()
        return
      }

      setCameraStatus('ready')
    } catch (error) {
      if (!isCurrentCameraRequest(requestId)) return

      stopActiveCamera()
      setCameraStatus('blocked')
      setCameraError(error instanceof Error ? error.message : 'Camera permission was blocked or unavailable.')
    }
  }, [isCurrentCameraRequest, stopActiveCamera, stopStream])

  const hasLiveCameraStream = useCallback(() => {
    const stream = streamRef.current
    if (!stream) return false

    const videoTracks = stream.getVideoTracks()
    const hasLiveVideoTrack = videoTracks.some((track) => track.readyState === 'live')
    const hasEndedVideoTrack = videoTracks.some((track) => track.readyState === 'ended')
    const videoHasCurrentStream = videoRef.current?.srcObject === stream

    return videoTracks.length > 0 && hasLiveVideoTrack && !hasEndedVideoTrack && videoHasCurrentStream
  }, [])

  const ensureCameraStream = useCallback(() => {
    if (!hasLiveCameraStream()) {
      void startCamera()
      return
    }

    if (videoRef.current?.paused) {
      void videoRef.current.play().catch(() => {
        void startCamera()
      })
    }
  }, [hasLiveCameraStream, startCamera])

  const applyPaperDetection = useCallback((detection: PaperDetection, { smooth = false }: PaperDetectionOptions = {}) => {
    const overlayElement = overlayRef.current
    const baseOverlayWidth = overlayElement?.offsetWidth || Math.min(detection.stageWidth * 0.76, 470)
    const baseOverlayHeight = overlayElement?.offsetHeight || baseOverlayWidth
    const overlayAspect = baseOverlayWidth / Math.max(baseOverlayHeight, 1)
    const paperAspect = detection.width / Math.max(detection.height, 1)
    const widthMatchedScale = (detection.width * 0.84) / Math.max(baseOverlayWidth, 1)
    const heightMatchedScale = (detection.height * 0.84) / Math.max(baseOverlayHeight, 1)
    const geometricFallbackScale = (Math.sqrt(detection.width * detection.height) * 0.72) / Math.max(Math.sqrt(baseOverlayWidth * baseOverlayHeight), 1)
    const targetScale = overlayAspect >= paperAspect ? widthMatchedScale : heightMatchedScale
    const nextScale = clamp(Number.isFinite(targetScale) ? targetScale : geometricFallbackScale, 0.35, 2.2)
    const nextX = detection.centerX - detection.stageWidth / 2
    const nextY = detection.centerY - detection.stageHeight / 2
    const smoothing = smooth ? 0.38 : 1

    setTransform((current) => ({
      ...current,
      x: lerp(current.x, nextX, smoothing),
      y: lerp(current.y, nextY, smoothing),
      scale: lerp(current.scale, nextScale, smoothing),
      rotation: lerpRotation(current.rotation, detection.rotation, smoothing),
      locked: paperLockEnabledRef.current ? true : current.locked,
    }))
  }, [])

  const detectAndApplyPaper = useCallback(({ smooth = false }: PaperDetectionOptions = {}) => {
    const video = videoRef.current
    const stage = stageRef.current
    const canvas = paperCanvasRef.current

    if (cameraStatus !== 'ready' || !video || !stage || !canvas) {
      setPaperDetectionStatus('unavailable')
      setPaperDetectionMessage(paperLockEnabledRef.current ? PAPER_TRACKING_PAUSED_MESSAGE : PAPER_UNAVAILABLE_MESSAGE)
      return false
    }

    if (!smooth) {
      setPaperDetectionStatus('scanning')
      setPaperDetectionMessage(PAPER_SCANNING_MESSAGE)
    }

    const detection = detectPaperRectangle(video, stage, canvas)
    const frameReadiness = assessPaperFrame(canvas)

    if (!detection || frameReadiness) {
      if (smooth && paperLockEnabledRef.current) {
        paperMissSinceRef.current ??= performance.now()
        if (performance.now() - paperMissSinceRef.current < 1200) return false
        setPaperDetection(null)
        setPaperDetectionStatus('lost')
        setPaperDetectionMessage('Paper lost — hold still or realign. Find paper again, or stop tracking to align manually.')
        return false
      }

      setPaperDetection(null)
      setPaperDetectionStatus(frameReadiness?.status ?? 'not-found')
      setPaperDetectionMessage(frameReadiness?.message ?? PAPER_NOT_FOUND_MESSAGE)
      return false
    }

    paperMissSinceRef.current = null
    const nextMessage = paperLockEnabledRef.current ? PAPER_TRACKING_MESSAGE : PAPER_FOUND_MESSAGE
    setPaperDetection(detection)
    setPaperDetectionStatus('found')
    setPaperDetectionMessage((current) => (current === nextMessage ? current : nextMessage))
    applyPaperDetection(detection, { smooth })
    return true
  }, [applyPaperDetection, cameraStatus])

  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      stopCamera({ resetStatus: false })
      void releaseWakeLock()
    }
  }, [releaseWakeLock, stopCamera])

  useEffect(() => {
    modeRef.current = mode

    const task = window.setTimeout(() => {
      if (mode === 'trace') {
        void requestWakeLock()
      } else if (mode === 'practice') {
        cameraMayStartRef.current = false
        stopCamera()
        void requestWakeLock()
      } else {
        cameraMayStartRef.current = false
        stopCamera()
        void releaseWakeLock()
      }
    }, 0)

    return () => window.clearTimeout(task)
  }, [mode, releaseWakeLock, requestWakeLock, stopCamera])

  useEffect(() => {
    const route = routeByMode[mode]
    historyEventHashRef.current = route
    if (!historyReadyRef.current) {
      window.history.replaceState({ traceBuddyMode: mode }, '', route)
      historyReadyRef.current = true
    } else if (historyNavigationRef.current) {
      historyNavigationRef.current = false
      if (window.location.hash !== route) window.history.replaceState({ traceBuddyMode: mode }, '', route)
    } else if (window.location.hash !== route) {
      window.history.pushState({ traceBuddyMode: mode }, '', route)
    }

    document.title = `${modeLabels[mode]} · TraceBuddy`
    const focusTask = window.requestAnimationFrame(() => {
      const heading = document.querySelector<HTMLElement>('.app-screen-heading, .hero-screen h1, .picker-screen h1, .drawings-screen h1, .family-screen h1, .learning-screen h1, .trace-screen h1, .practice-screen h1')
      if (!heading) return
      heading.tabIndex = -1
      heading.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(focusTask)
  }, [mode])

  useEffect(() => {
    const previous = window.history.scrollRestoration
    window.history.scrollRestoration = 'manual'
    return () => { window.history.scrollRestoration = previous }
  }, [])

  useEffect(() => {
    if (mode !== 'picker') return
    const top = pickerScrollRef.current
    const restore = window.requestAnimationFrame(() => window.scrollTo({ top, behavior: 'instant' }))
    const remember = () => { if (modeRef.current === 'picker') pickerScrollRef.current = window.scrollY }
    window.addEventListener('scroll', remember)
    return () => {
      window.cancelAnimationFrame(restore)
      window.removeEventListener('scroll', remember)
    }
  }, [mode])

  useEffect(() => {
    const onRouteChange = () => {
      const requestedHash = window.location.hash.toLowerCase()
      if (historyEventHashRef.current === requestedHash) return
      cancelPracticeRequest()
      historyEventHashRef.current = requestedHash
      setHelpOpen(false)
      setNavOpen(false)
      const targetMode = modeFromLocation()
      if (targetMode === modeRef.current) {
        const canonicalRoute = routeByMode[targetMode]
        if (requestedHash !== canonicalRoute) {
          historyEventHashRef.current = canonicalRoute
          window.history.replaceState({ traceBuddyMode: targetMode }, '', canonicalRoute)
        }
        return
      }
      const currentMode = modeRef.current
      const routeRequest = ++historyRouteRequestRef.current
      const applyHistoryNavigation = () => {
        if (routeRequest !== historyRouteRequestRef.current || modeFromLocation() !== targetMode) return
        historyNavigationRef.current = true
        setMode(targetMode)
        window.scrollTo({ top: 0, behavior: 'instant' })
      }
      const saveHandler = currentMode === 'practice' ? practiceSaveHandlerRef.current : null
      if (!saveHandler) {
        applyHistoryNavigation()
        return
      }
      void saveHandler().then((saved) => {
        if (routeRequest !== historyRouteRequestRef.current || modeFromLocation() !== targetMode) return
        if (saved || window.confirm('TraceBuddy could not save the latest changes in this browser. Leave this drawing without saving them?')) {
          applyHistoryNavigation()
        } else {
          historyEventHashRef.current = routeByMode[currentMode]
          window.history.pushState({ traceBuddyMode: currentMode }, '', routeByMode[currentMode])
        }
      })
    }
    window.addEventListener('popstate', onRouteChange)
    window.addEventListener('hashchange', onRouteChange)
    return () => {
      window.removeEventListener('popstate', onRouteChange)
      window.removeEventListener('hashchange', onRouteChange)
    }
  }, [cancelPracticeRequest, setMode])

  const startCameraAfterSetup = useCallback(() => {
    if (modeRef.current !== 'trace' || cameraMayStartRef.current) return
    cameraMayStartRef.current = true
    void startCamera()
  }, [startCamera])

  useEffect(() => {
    paperLockEnabledRef.current = paperLockEnabled
  }, [paperLockEnabled])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (modeRef.current === 'trace' || modeRef.current === 'practice')) {
        if (modeRef.current === 'trace' && cameraMayStartRef.current) ensureCameraStream()
        void requestWakeLock()
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [ensureCameraStream, requestWakeLock])

  useEffect(() => {
    if (!paperLockEnabled || mode !== 'trace') return undefined

    if (cameraStatus !== 'ready') {
      const pauseStatus = window.setTimeout(() => {
        setPaperDetectionStatus('unavailable')
        setPaperDetectionMessage(PAPER_TRACKING_PAUSED_MESSAGE)
      }, 0)

      return () => window.clearTimeout(pauseStatus)
    }

    const firstScan = window.setTimeout(() => {
      detectAndApplyPaper({ smooth: false })
    }, 250)

    const interval = window.setInterval(() => {
      detectAndApplyPaper({ smooth: true })
    }, 700)

    return () => {
      window.clearTimeout(firstScan)
      window.clearInterval(interval)
    }
  }, [cameraStatus, detectAndApplyPaper, mode, paperLockEnabled])

  useEffect(() => {
    if (!uploadedImage?.originalSrc) return undefined

    const originalSrc = uploadedImage.originalSrc
    const cleanup = { mode: uploadCleanupMode, backgroundTolerance, outlineDetail }
    if (JSON.stringify(uploadedImage.cleanup) === JSON.stringify(cleanup)) return
    // Legacy records have a processed guide but no settings: retain it until
    // the parent explicitly chooses a cleanup option.
    if (!uploadedImage.cleanup && uploadCleanupMode === 'original') return
    const requestId = uploadCleanupRequestRef.current + 1
    uploadCleanupRequestRef.current = requestId

    const task = window.setTimeout(() => {
      if (uploadCleanupMode === 'original') {
        setUploadedImage((current) => (current?.originalSrc === originalSrc ? { ...current, imageId: current.processedSrc === current.originalSrc ? current.imageId : createPracticeSessionId(), processedSrc: current.originalSrc, cleanup } : current))
        setUploadCleanupStatus('idle')
        setUploadCleanupMessage(UPLOAD_CLEANUP_IDLE_MESSAGE)
        return
      }

      setUploadCleanupStatus('processing')
      setUploadCleanupMessage(uploadCleanupMode === 'background' ? UPLOAD_CLEANUP_BACKGROUND_PROCESSING_MESSAGE : UPLOAD_CLEANUP_OUTLINE_PROCESSING_MESSAGE)

      void processUploadedImage(originalSrc, { mode: uploadCleanupMode, backgroundTolerance, outlineDetail })
        .then((processedSrc) => {
          if (uploadCleanupRequestRef.current !== requestId) return
          setUploadedImage((current) => (current?.originalSrc === originalSrc ? { ...current, imageId: createPracticeSessionId(), processedSrc, cleanup } : current))
          setUploadCleanupStatus('ready')
          setUploadCleanupMessage(uploadCleanupMode === 'background' ? UPLOAD_CLEANUP_BACKGROUND_READY_MESSAGE : UPLOAD_CLEANUP_OUTLINE_READY_MESSAGE)
        })
        .catch(() => {
          if (uploadCleanupRequestRef.current !== requestId) return
          setUploadedImage((current) => (current?.originalSrc === originalSrc ? { ...current, imageId: current.processedSrc === current.originalSrc ? current.imageId : createPracticeSessionId(), processedSrc: current.originalSrc, cleanup } : current))
          setUploadCleanupStatus('error')
          setUploadCleanupMessage(UPLOAD_CLEANUP_ERROR_MESSAGE)
        })
    }, uploadCleanupMode === 'original' ? 0 : 160)

    return () => window.clearTimeout(task)
  }, [backgroundTolerance, outlineDetail, uploadCleanupMode, uploadedImage?.originalSrc, uploadedImage?.processedSrc, uploadedImage?.cleanup])

  useEffect(() => {
    if (!uploadedImage) {
      uploadedImageSaveSignatureRef.current = ''
      return
    }
    if (uploadOperationGenerationRef.current !== uploadedImageGeneration) return
    activeUploadedImageIds.add(uploadedImage.imageId)

    const saveSignature = uploadedImageRecordSignature(uploadedImage)
    if (saveSignature === uploadedImageSaveSignatureRef.current) return

    void saveUploadedImageRecord(uploadedImage, () => uploadOperationGenerationRef.current === uploadedImageGeneration)
      .then((saved) => {
        if (!saved) {
          activeUploadedImageIds.delete(uploadedImage.imageId)
          return
        }
        uploadedImageSaveSignatureRef.current = saveSignature
        setUploadedImageSaveErrorId((current) => current === uploadedImage.imageId ? null : current)
      })
      .catch(() => {
        setUploadedImageSaveErrorId(uploadedImage.imageId)
        setUploadCleanupStatus('error')
        setUploadCleanupMessage('Could not save this uploaded image locally. Clear older Previous Work or try a smaller image.')
      })
  }, [uploadedImage, uploadedImageGeneration])

  function resetPaperDetection() {
    paperMissSinceRef.current = null
    paperLockEnabledRef.current = false
    setPaperDetection(null)
    setPaperDetectionStatus('idle')
    setPaperDetectionMessage(PAPER_IDLE_MESSAGE)
    setPaperLockEnabled(false)
  }

  function resetUploadCleanup(settings?: UploadCleanupSettings) {
    uploadCleanupRequestRef.current += 1
    setUploadCleanupMode(settings?.mode ?? 'original')
    setBackgroundTolerance(settings?.backgroundTolerance ?? 48)
    setOutlineDetail(settings?.outlineDetail ?? 62)
    setUploadCleanupStatus('idle')
    setUploadCleanupMessage(UPLOAD_CLEANUP_IDLE_MESSAGE)
  }

  function openTrace(drawing?: Drawing) {
    setActivePracticeSession(null)
    setPracticeActivityId(undefined)
    if (drawing) {
      const abandonedImageId = uploadedImage?.imageId
      uploadOperationGenerationRef.current += 1
      setSelectedDrawing(drawing)
      setUploadedImage(null)
      setUploadMessage('')
      if (abandonedImageId) void deleteUploadedImageRecordIfUnused(abandonedImageId)
      resetUploadCleanup()
    }
    resetPaperDetection()
    setTransform(defaultTransform)
    setMode('trace')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  function openPractice(drawing?: Drawing) {
    setActivePracticeSession(null)
    setPracticeActivityId(undefined)
    if (drawing) {
      const abandonedImageId = uploadedImage?.imageId
      uploadOperationGenerationRef.current += 1
      setSelectedDrawing(drawing)
      setUploadedImage(null)
      setUploadMessage('')
      if (abandonedImageId) void deleteUploadedImageRecordIfUnused(abandonedImageId)
      resetUploadCleanup()
    }
    resetPaperDetection()
    setTransform(defaultTransform)
    setMode('practice')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  async function uploadedImageFromSource(source: PracticeSource) {
    if (source.kind !== 'upload') return null
    const imageRef = source.uploadedImage
    if (!imageRef?.imageId) return null
    if (imageRef.originalSrc && imageRef.processedSrc) return { imageId: imageRef.imageId, originalSrc: imageRef.originalSrc, processedSrc: imageRef.processedSrc, fileName: imageRef.fileName, cleanup: imageRef.cleanup }
    return loadUploadedImageRecord(imageRef.imageId)
  }

  async function applyPracticeSource(source: PracticeSource, isCurrentRequest: () => boolean) {
    if (!isCurrentRequest()) return false
    const operationGeneration = uploadOperationGenerationRef.current + 1
    uploadOperationGenerationRef.current = operationGeneration
    let resolvedUploadedImage: UploadedImageState | null
    try {
      resolvedUploadedImage = await uploadedImageFromSource(source)
    } catch {
      if (!isCurrentRequest() || uploadOperationGenerationRef.current !== operationGeneration) return false
      setUploadedImageGeneration(operationGeneration)
      window.alert('TraceBuddy could not read this saved image from local storage. Try again in a moment or clear local work to repair storage.')
      return false
    }
    if (!isCurrentRequest() || uploadOperationGenerationRef.current !== operationGeneration) return false
    if (source.kind === 'upload' && !resolvedUploadedImage) {
      setUploadedImageGeneration(operationGeneration)
      window.alert('This uploaded image is no longer available in this browser. The saved strokes are still local, but the image preview cannot be restored.')
      return false
    }

    if (resolvedUploadedImage) {
      try {
        const saved = await saveUploadedImageRecord(resolvedUploadedImage, () => isCurrentRequest() && uploadOperationGenerationRef.current === operationGeneration)
        if (!saved || !isCurrentRequest() || uploadOperationGenerationRef.current !== operationGeneration) return false
      } catch {
        if (!isCurrentRequest() || uploadOperationGenerationRef.current !== operationGeneration) return false
        setUploadedImageGeneration(operationGeneration)
        window.alert('TraceBuddy could not restore this saved image to local storage. Clear older Previous Work or try again in a moment.')
        return false
      }
    }

    if (!isCurrentRequest() || uploadOperationGenerationRef.current !== operationGeneration) return false
    uploadedImageSaveSignatureRef.current = resolvedUploadedImage ? uploadedImageRecordSignature(resolvedUploadedImage) : ''
    setSelectedDrawing(drawingFromPracticeSource(source))
    setUploadedImageGeneration(operationGeneration)
    setUploadedImage(resolvedUploadedImage)
    resetUploadCleanup(resolvedUploadedImage?.cleanup)
    resetPaperDetection()
    setTransform(defaultTransform)
    return true
  }

  function openPreviousWork(session: SavedPracticeSession, startupRequest?: () => boolean) {
    if (drawingPreferencesClearInProgressRef.current) return
    const requestGeneration = startupRequest ? practiceRequestGenerationRef.current : cancelPracticeRequest()
    const operationGeneration = previousWorkOperationGenerationRef.current
    const isCurrentRequest = () => (!startupRequest || startupRequest()) && requestGeneration === practiceRequestGenerationRef.current
      && operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current
    return applyPracticeSource(session.source, isCurrentRequest).then((ready) => {
      if (!ready || !isCurrentRequest() || operationGeneration !== previousWorkOperationGenerationRef.current || drawingPreferencesClearInProgressRef.current) return
      rememberLocalValue(activePracticeKey, session.sessionId)
      setActivePracticeSession(session)
      setPracticeActivityId(session.activityId)
      if (session.activityId) setSelectedActivityId(session.activityId)
      setMode('practice')
      window.scrollTo({ top: 0, behavior: 'instant' })
    })
  }

  function startFreshFromPreviousWork(session: SavedPracticeSession) {
    if (drawingPreferencesClearInProgressRef.current) return
    const requestGeneration = cancelPracticeRequest()
    const operationGeneration = previousWorkOperationGenerationRef.current
    const isCurrentRequest = () => requestGeneration === practiceRequestGenerationRef.current
      && operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current
    void applyPracticeSource(session.source, isCurrentRequest).then((ready) => {
      if (!ready || !isCurrentRequest() || operationGeneration !== previousWorkOperationGenerationRef.current || drawingPreferencesClearInProgressRef.current) return
      setActivePracticeSession(null)
      setPracticeActivityId(session.activityId)
      if (session.activityId) setSelectedActivityId(session.activityId)
      setMode('practice')
      window.scrollTo({ top: 0, behavior: 'instant' })
    })
  }

  async function duplicatePreviousWork(session: SavedPracticeSession) {
    if (drawingPreferencesClearInProgressRef.current) return
    const now = new Date().toISOString()
    const copiedSession: SavedPracticeSession = {
      ...session,
      sessionId: createPracticeSessionId(),
      title: `${session.title} copy`,
      createdAt: now,
      updatedAt: now,
      strokes: session.strokes.map((stroke) => ({ ...stroke })),
    }

    try {
      const savedCopy = await savePreviousWorkSession({ ...copiedSession, writeId: undefined }, { revision: null }, workGeneration())
      if (!savedCopy) return
      setPreviousWorkSessions((current) => [savedCopy, ...current.filter((item) => item.sessionId !== copiedSession.sessionId)])
    } catch {
      window.alert('TraceBuddy could not duplicate this work in this browser. Clear older Previous Work or try again in a moment.')
    }
  }

  function deletePreviousWork(session: SavedPracticeSession) {
    if (drawingPreferencesClearInProgressRef.current) return
    if (!window.confirm(`Delete ${session.title} from this browser?`)) return

    const operationGeneration = previousWorkOperationGenerationRef.current
    void deletePreviousWorkSession(session.sessionId, uploadedImage?.imageId)
      .then(({ imageCleanupPending }) => {
        if (operationGeneration !== previousWorkOperationGenerationRef.current || drawingPreferencesClearInProgressRef.current) return
        setPreviousWorkSessions((current) => current.filter((item) => item.sessionId !== session.sessionId))
        if (activePracticeSession?.sessionId === session.sessionId) setActivePracticeSession(null)
        if (imageCleanupPending) window.alert('The saved drawing was removed, but this browser could not finish deleting its private image file. Use Clear local work to retry cleanup.')
      })
      .catch(() => window.alert('TraceBuddy could not delete this work from this browser. Try again in a moment.'))
  }

  function deleteAllPreviousWork() {
    if (drawingPreferencesClearInProgressRef.current) return
    if (!window.confirm('Delete all Previous Work, favorites, recent picks, lesson progress, and locally stored uploaded images from this browser?')) return

    cancelPracticeRequest()
    drawingPreferencesClearInProgressRef.current = true
    setDrawingPreferencesClearInProgress(true)
    previousWorkOperationGenerationRef.current += 1
    uploadOperationGenerationRef.current += 1
    resetUploadCleanup()
    // Kept to put back if the Clear fails: then nothing was cleared (#144, GR-7).
    const keptUpload = uploadedImage
    setUploadedImage(null)
    uploadedImageSaveSignatureRef.current = ''

    void deleteAllPreviousWorkSessions()
      .then(({ imageCleanupPending, finishPending }) => {
        setPreviousWorkSessions([])
        setActivePracticeSession(null)
        drawingPreferencesRef.current = { ...emptyDrawingPreferences }
        setDrawingPreferences({ ...emptyDrawingPreferences })
        setDrawingPreferencesMessage('')
        learningProgressRef.current = { ...emptyLearningProgress, stepByLessonId: {} }
        setLearningProgress({ ...emptyLearningProgress, stepByLessonId: {} })
        setLearningProgressMessage('')
        setSelectedLesson(guidedLessons[0])
        setPickerState({ category: 'all', difficulty: 'all', query: '', favoritesOnly: false })
        pickerScrollRef.current = 0
        window.scrollTo({ top: 0, behavior: 'instant' })
        setSavedAlignment(null)
        setTraceSurface('camera')
        if (imageCleanupPending) window.alert('Saved drawings were cleared, but this browser could not finish removing stored image files. Use Clear local work again to retry.')
        else if (finishPending) window.alert('Saved drawings were cleared, but this browser could not record that clearing finished. TraceBuddy will finish it the next time it opens; anything you save from now on is kept.')
      })
      .catch(() => {
        // The photos may be wiped already (the wipe runs before a later step that
        // failed): leave the signature empty, so the next save writes the photo again
        // (#144, GR3-4).
        setUploadedImage((current) => current ?? keptUpload)
        window.alert('TraceBuddy could not clear all local work. Try again in a moment.')
      })
      .finally(() => {
        drawingPreferencesClearInProgressRef.current = false
        setDrawingPreferencesClearInProgress(false)
      })
  }

  const handlePracticeSessionSaved = useCallback((session: SavedPracticeSession) => {
    setPreviousWorkSessions((current) => [session, ...current.filter((item) => item.sessionId !== session.sessionId)])
  }, [])

  const handlePracticeSessionDeleted = useCallback((sessionId: string) => {
    // Clear all of a drawing finishes after the editor may have moved on (#144, C3-3).
    setActivePracticeSession((current) => current?.sessionId === sessionId ? null : current)
    setPreviousWorkSessions((current) => current.filter((item) => item.sessionId !== sessionId))
  }, [])

  const handlePracticeSaveHandlerChange = useCallback((handler: (() => Promise<boolean>) | null) => {
    practiceSaveHandlerRef.current = handler
  }, [])

  // force: write the image even if this tab already did. Save a copy after another
  // tab's Delete or Clear all cannot rely on the stored image still existing (#143).
  const ensureUploadedImageSaved = useCallback(async (image: UploadedImageState, force = false) => {
    const signature = uploadedImageRecordSignature(image)
    if (!force && signature === uploadedImageSaveSignatureRef.current) {
      setUploadedImageSaveErrorId((current) => current === image.imageId ? null : current)
      return
    }
    const generation = workGeneration()
    const saved = await saveUploadedImageRecord(image, () => generation === workGeneration())
    if (!saved) throw new StaleDrawingError()
    uploadedImageSaveSignatureRef.current = signature
    setUploadedImageSaveErrorId((current) => current === image.imageId ? null : current)
  }, [])

  const surfaceChoiceGeneration = previousWorkOperationGenerationRef.current
  function chooseTraceSurface(surface: TraceSurface) {
    if (drawingPreferencesClearInProgressRef.current || surfaceChoiceGeneration !== previousWorkOperationGenerationRef.current) return
    setTraceSurface(surface)
    try {
      window.localStorage.setItem(modePreferenceKey, JSON.stringify(makeModePreference(surface)))
      setDrawingPreferencesMessage((current) => current === 'This choice will last for this visit only.' ? '' : current)
    }
    catch { setDrawingPreferencesMessage('This choice will last for this visit only.') }
  }

  function openSelectedSurface(drawing: Drawing) {
    const nextPreferences = addRecentDrawing(drawingPreferencesRef.current, drawing.id)
    if (nextPreferences !== drawingPreferencesRef.current) saveDrawingPreferences(nextPreferences)
    if (traceSurface === 'screen') {
      openPractice(drawing)
      return
    }

    openTrace(drawing)
  }

  function openTextSurface(value: string) {
    const safeText = sanitizeTraceText(value)
    if (!safeText) return
    openSelectedSurface(createTextDrawing(safeText))
  }

  function openFamilyActivity(activity: FamilyActivity, surface: TraceSurface) {
    const drawing = drawingForFamilyActivity(activity)
    const nextPreferences = addRecentDrawing(drawingPreferencesRef.current, drawing.id)
    if (nextPreferences !== drawingPreferencesRef.current) saveDrawingPreferences(nextPreferences)
    if (surface === 'screen') openPractice(drawing)
    else openTrace(drawing)
    setPracticeActivityId(activity.id)
    setSelectedActivityId(activity.id)
  }

  function openTogether() {
    setMode('together')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  function openGuidedLesson(lesson: GuidedLesson) {
    if (drawingPreferencesClearInProgressRef.current) return
    setSelectedLesson(lesson)
    try {
      window.localStorage.setItem(activeLessonKey, lesson.id)
    } catch {
      setLearningProgressMessage('Lesson selection will last for this visit only.')
    }
    setMode('learn')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  function changeGuidedLessonStep(stepIndex: number) {
    saveLearningProgress(updateLearningStep(learningProgressRef.current, selectedLesson, stepIndex))
  }

  function finishGuidedLesson() {
    saveLearningProgress(completeGuidedLesson(learningProgressRef.current, selectedLesson))
  }

  function practiceGuidedLessonStep(surface: TraceSurface) {
    const stepIndex = learningProgressRef.current.stepByLessonId[selectedLesson.id] ?? 0
    const drawing = guidedLessonStepDrawing(selectedLesson, stepIndex)
    if (surface === 'screen') openPractice(drawing)
    else openTrace(drawing)
  }

  function practiceGuidedWords(value: string) {
    const safeText = sanitizeTraceText(value)
    if (!safeText) return
    openPractice(createTextDrawing(safeText))
  }

  function updateTransform(update: TransformUpdate) {
    setTransform((current) => {
      const patch = typeof update === 'function' ? update(current) : update
      if (current.locked && patch.locked !== false && ['x', 'y', 'scale', 'rotation'].some((key) => key in patch)) return current
      return { ...current, ...patch }
    })
  }

  function saveCurrentAlignment() {
    const alignment = normalizeTraceAlignment({ version: 1, ...transform })
    if (!alignment) return
    try {
      window.localStorage.setItem(savedAlignmentKey, JSON.stringify(alignment))
      setSavedAlignment(alignment)
    } catch {
      window.alert('TraceBuddy could not remember this alignment in this browser. You can keep tracing with the current setup.')
    }
  }

  function restoreSavedAlignment() {
    if (!savedAlignment) return
    resetPaperDetection()
    const { x, y, scale, rotation, opacity } = savedAlignment
    setTransform((current) => ({ ...current, x, y, scale, rotation, opacity, locked: false }))
  }

  function resetOverlay() {
    resetPaperDetection()
    setTransform(defaultTransform)
  }

  function findPaper() {
    detectAndApplyPaper({ smooth: false })
  }

  function togglePaperLock() {
    paperMissSinceRef.current = null
    if (paperLockEnabledRef.current) {
      paperLockEnabledRef.current = false
      setPaperLockEnabled(false)
      setTransform((current) => ({ ...current, locked: false }))
      setPaperDetection(null)
      setPaperDetectionStatus('idle')
      setPaperDetectionMessage('Align manually: drag, resize, or rotate the guide.')
      return
    }

    paperLockEnabledRef.current = true
    setPaperLockEnabled(true)
    setTransform((transformState) => ({ ...transformState, locked: true }))
  }

  function onUpload(input: HTMLInputElement, targetMode: 'trace' | 'practice' = 'trace') {
    const file = input.files?.[0]
    if (!file) return
    cancelPracticeRequest()

    const operationGeneration = uploadOperationGenerationRef.current + 1
    uploadOperationGenerationRef.current = operationGeneration
    if (!file.type.startsWith('image/')) {
      setUploadedImageGeneration(operationGeneration)
      setUploadMessage('Choose an image, such as a PNG or JPEG.')
      input.value = ''
      return
    }
    setUploadMessage('Opening image…')
    const restoreCurrentImageGeneration = () => {
      if (uploadOperationGenerationRef.current !== operationGeneration) return false
      setUploadedImageGeneration(operationGeneration)
      input.value = ''
      return true
    }

    const reader = new FileReader()
    reader.onload = () => {
      void (async () => {
        if (uploadOperationGenerationRef.current !== operationGeneration) return
        const originalSrc = String(reader.result)
        try {
          const decoded = await loadImage(originalSrc)
          if (!decoded.naturalWidth || !decoded.naturalHeight) throw new Error('Empty image')
        } catch {
          if (restoreCurrentImageGeneration()) setUploadMessage('Cannot open this image. Try another PNG or JPEG.')
          return
        }
        if (uploadOperationGenerationRef.current !== operationGeneration) return
        const nextUploadedImage: UploadedImageState = {
          imageId: createPracticeSessionId(),
          originalSrc,
          processedSrc: originalSrc,
          fileName: file.name || 'Uploaded picture',
        }
        activeUploadedImageIds.add(nextUploadedImage.imageId)

        try {
          const saved = await saveUploadedImageRecord(nextUploadedImage, () => uploadOperationGenerationRef.current === operationGeneration, true)
          if (!saved) {
            activeUploadedImageIds.delete(nextUploadedImage.imageId)
            restoreCurrentImageGeneration()
            return
          }
          if (uploadOperationGenerationRef.current !== operationGeneration) return
          uploadedImageSaveSignatureRef.current = uploadedImageRecordSignature(nextUploadedImage)
        } catch {
          activeUploadedImageIds.delete(nextUploadedImage.imageId)
          if (restoreCurrentImageGeneration()) window.alert('TraceBuddy could not save this upload locally. Try a smaller image, clear older Previous Work, or choose a built-in template.')
          return
        }

        setUploadMessage('')
        resetUploadCleanup()
        const abandonedImageId = uploadedImage?.imageId
        setUploadedImageGeneration(operationGeneration)
        setUploadedImage(nextUploadedImage)
        if (abandonedImageId && abandonedImageId !== nextUploadedImage.imageId) {
          void deleteUploadedImageRecordIfUnused(abandonedImageId)
        }
        setActivePracticeSession(null)
        setPracticeActivityId(undefined)
        resetPaperDetection()
        setTransform(defaultTransform)
        setMode(targetMode)
        input.value = ''
        window.scrollTo({ top: 0, behavior: 'instant' })
      })()
    }
    const reportFileReadFailure = () => {
      if (restoreCurrentImageGeneration()) setUploadMessage('Cannot read this image. Try another PNG or JPEG.')
    }
    reader.onerror = reportFileReadFailure
    reader.onabort = reportFileReadFailure
    try {
      reader.readAsDataURL(file)
    } catch {
      restoreCurrentImageGeneration()
      setUploadMessage('Cannot read this image. Try another PNG or JPEG.')
    }
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (transform.locked || paperLockEnabled) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      baseX: transform.x,
      baseY: transform.y,
    }
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!dragRef.current.active || transform.locked || paperLockEnabled) return
    const dx = event.clientX - dragRef.current.startX
    const dy = event.clientY - dragRef.current.startY
    updateTransform({ x: dragRef.current.baseX + dx, y: dragRef.current.baseY + dy })
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    dragRef.current.active = false
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Pointer may already be released if the drag was cancelled.
    }
  }

  function navigateWithPracticeFlush(action: () => void) {
    cancelPracticeRequest()
    const saveHandler = mode === 'practice' ? practiceSaveHandlerRef.current : null
    if (!saveHandler) {
      action()
      return
    }
    void saveHandler().then((saved) => {
      if (saved || window.confirm('TraceBuddy could not save the latest changes in this browser. Leave this drawing without saving them?')) action()
    })
  }

  return (
    <main className={mode === 'practice' ? 'app-shell practice-active' : 'app-shell'}>
      {worksheetApproval.sheet}
      <canvas ref={paperCanvasRef} className="paper-scan-canvas" aria-hidden="true" />
      <header className="topbar">
        <button className="brand" type="button" onClick={() => navigateWithPracticeFlush(() => setMode('welcome'))} aria-label="TraceBuddy home">
          <span className="brand-mark" aria-hidden="true"><PencilIcon /></span>
          <span>
            <strong>TraceBuddy</strong>
            <small>Camera + screen tracing</small>
          </span>
        </button>
        <button className="nav-toggle" type="button" aria-expanded={navOpen} aria-controls="main-nav" onClick={() => setNavOpen((open) => !open)}>Menu</button>
        <nav id="main-nav" className={navOpen ? 'nav-open' : ''} aria-label="Main navigation" onClick={() => setNavOpen(false)}>
          <button className={mode === 'welcome' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => setMode('welcome'))} aria-current={mode === 'welcome' ? 'page' : undefined}>Home</button>
          <button className={mode === 'picker' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => setMode('picker'))} aria-current={mode === 'picker' ? 'page' : undefined}>Pictures</button>
          <button className={mode === 'drawings' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => setMode('drawings'))} aria-current={mode === 'drawings' ? 'page' : undefined}>My drawings</button>
          <button className={mode === 'together' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(openTogether)} aria-current={mode === 'together' ? 'page' : undefined}>Together</button>
          <button className={mode === 'learn' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => setMode('learn'))} aria-current={mode === 'learn' ? 'page' : undefined}>Learn</button>
          <button className={mode === 'trace' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => openTrace())} aria-current={mode === 'trace' ? 'page' : undefined}>Camera</button>
          <button className={mode === 'practice' ? 'active' : ''} type="button" onClick={() => navigateWithPracticeFlush(() => openPractice())} aria-current={mode === 'practice' ? 'page' : undefined}>Practice</button>
          <button className="topbar-help" type="button" onClick={(event) => { event.stopPropagation(); setHelpOpen(true) }}>Help</button>
        </nav>
      </header>

      <p className="sr-only" aria-live="polite">{modeLabels[mode]} screen</p>

      <DialogPresence open={helpOpen}>
        <ParentHelpDialog
          onClose={closeHelp}
          onPictures={() => navigateWithPracticeFlush(() => setMode('picker'))}
          onPractice={() => navigateWithPracticeFlush(() => openPractice())}
          onCamera={() => navigateWithPracticeFlush(() => openTrace())}
        />
      </DialogPresence>

      {mode === 'welcome' && <WelcomeScreen latestWork={continueTarget(previousWorkSessions)} onResume={openPreviousWork} onMyDrawings={() => setMode('drawings')} traceSurface={traceSurface} surfaceChoiceDisabled={drawingPreferencesClearInProgress} surfaceChoiceMessage={drawingPreferencesMessage} onTraceSurfaceChange={chooseTraceSurface} onStart={() => setMode('picker')} onTogether={openTogether} onLearn={() => setMode('learn')} onDemo={() => openTrace(drawings[0])} onPractice={() => openPractice(drawings[0])} />}
      {mode === 'picker' && (
        <PickerScreen
          pickerState={pickerState}
          onPickerStateChange={setPickerState}
          uploadMessage={uploadMessage}
          selectedDrawing={selectedDrawing}
          traceSurface={traceSurface}
          onTraceSurfaceChange={chooseTraceSurface}
          previousWorkSessions={previousWorkSessions}
          drawingPreferences={drawingPreferences}
          drawingPreferencesMessage={drawingPreferencesMessage}
          drawingPreferencesClearInProgress={drawingPreferencesClearInProgress}
          onSelect={openSelectedSurface}
          onToggleFavorite={favoriteDrawing}
          onTextSubmit={openTextSurface}
          onUpload={(input) => onUpload(input, traceSurface === 'screen' ? 'practice' : 'trace')}
          onResumeWork={openPreviousWork}
          onMyDrawings={() => setMode('drawings')}
          onOpenLesson={openGuidedLesson}
          onTogether={openTogether}
          onPrintDrawing={(drawing) => worksheetApproval.start(worksheetTransfer('print', drawing))}
          onDownloadDrawing={(drawing) => worksheetApproval.start(worksheetTransfer('download', drawing))}
          learningProgress={learningProgress}
        />
      )}
      {mode === 'drawings' && <PreviousWorkSection sessions={newestDrawings(previousWorkSessions)} standalone clearInProgress={drawingPreferencesClearInProgress} onResume={openPreviousWork} onStartFresh={startFreshFromPreviousWork} onDuplicate={duplicatePreviousWork} onDelete={deletePreviousWork} onDeleteAll={deleteAllPreviousWork} onPictures={() => setMode('picker')} />}
      {mode === 'together' && (
        <FamilyActivitiesScreen selectedId={selectedActivityId} onSelectActivity={setSelectedActivityId}
          onPractice={(activity) => openFamilyActivity(activity, 'screen')}
          onPaper={(activity) => openFamilyActivity(activity, 'camera')}
          onPrint={(activity) => worksheetApproval.start(worksheetTransfer('print', drawingForFamilyActivity(activity), familyWorksheetOptions(activity)))}
          onDownload={(activity) => worksheetApproval.start(worksheetTransfer('download', drawingForFamilyActivity(activity), familyWorksheetOptions(activity)))}
          onPictures={() => setMode('picker')}
        />
      )}
      {mode === 'learn' && (
        <LearningScreen
          lesson={selectedLesson}
          learningProgress={learningProgress}
          storageMessage={learningProgressMessage}
          onSelectLesson={openGuidedLesson}
          onStepChange={changeGuidedLessonStep}
          onComplete={finishGuidedLesson}
          onPractice={() => practiceGuidedLessonStep('screen')}
          onPaper={() => practiceGuidedLessonStep('camera')}
          onPracticeWords={practiceGuidedWords}
          onPictures={() => setMode('picker')}
        />
      )}
      {mode === 'trace' && (
        <TraceScreen
          uploadMessage={uploadMessage}
          pictureName={pictureName}
          pictureTheme={pictureTheme}
          overlaySrc={overlaySrc}
          transform={transform}
          cameraStatus={cameraStatus}
          cameraError={cameraError}
          paperDetection={paperDetection}
          paperDetectionStatus={paperDetectionStatus}
          paperDetectionMessage={paperDetectionMessage}
          paperLockEnabled={paperLockEnabled}
          hasUploadedImage={Boolean(uploadedImage)}
          uploadCleanupMode={uploadCleanupMode}
          uploadCleanupStatus={uploadCleanupStatus}
          uploadCleanupMessage={uploadCleanupMessage}
          backgroundTolerance={backgroundTolerance}
          outlineDetail={outlineDetail}
          videoRef={videoRef}
          stageRef={stageRef}
          overlayRef={overlayRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          updateTransform={updateTransform}
          onUpload={(input) => onUpload(input)}
          onPicker={() => setMode('picker')}
          onPractice={() => openPractice()}
          onCameraSetupReady={startCameraAfterSetup}
          onRetryCamera={startCamera}
          onFindPaper={findPaper}
          onTogglePaperLock={togglePaperLock}
          onCleanupModeChange={setUploadCleanupMode}
          onBackgroundToleranceChange={setBackgroundTolerance}
          onOutlineDetailChange={setOutlineDetail}
          onReset={resetOverlay}
          savedAlignment={savedAlignment}
          onSaveAlignment={saveCurrentAlignment}
          onRestoreAlignment={restoreSavedAlignment}
        />
      )}
      {mode === 'practice' && uploadMessage && <p className="upload-message practice-upload-message" role="status">{uploadMessage}</p>}
      {mode === 'practice' && practiceRestorePending && <section className="practice-screen" role="status">Opening your drawing…</section>}
      {mode === 'practice' && !practiceRestorePending && (
        <PracticeScreen
          pictureName={pictureName}
          pictureTheme={pictureTheme}
          overlaySrc={overlaySrc}
          selectedDrawing={selectedDrawing}
          uploadedImage={uploadedImage}
          uploadedImageSaveFailed={uploadedImageSaveErrorId === uploadedImage?.imageId}
          onMyDrawings={() => setMode('drawings')}
          activityId={practiceActivityId}
          onActivity={() => setMode('together')}
          initialSession={activePracticeSession}
          onSessionSaved={handlePracticeSessionSaved}
          onSessionDeleted={handlePracticeSessionDeleted}
          onSaveHandlerChange={handlePracticeSaveHandlerChange}
          onEnsureUploadedImageSaved={ensureUploadedImageSaved}
          onPicker={() => setMode('picker')}
          onCameraTrace={() => openTrace()}
          onUpload={(input) => onUpload(input, 'practice')}
        />
      )}
    </main>
  )
}

function DialogPresence({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [present, setPresent] = useState(open)
  const [lastOpen, setLastOpen] = useState(open)
  if (lastOpen !== open) {
    setLastOpen(open)
    if (open) setPresent(true)
  }
  useEffect(() => {
    if (open) return
    const timer = window.setTimeout(() => setPresent(false), 160)
    return () => window.clearTimeout(timer)
  }, [open])
  return present || open ? <div className="dialog-presence" data-open={open}>{children}</div> : null
}

function HoldToExit({ onExit }: { onExit: () => void }) {
  const [holding, setHolding] = useState(false)
  const confirmationRef = useRef<HTMLDialogElement>(null)
  const completedHoldRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const cancel = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = null
    setHolding(false)
  }
  const start = () => {
    if (timerRef.current !== null) return
    completedHoldRef.current = false
    setHolding(true)
    timerRef.current = window.setTimeout(() => { completedHoldRef.current = true; timerRef.current = null; setHolding(false); onExit() }, 1500)
  }
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])
  return <>
    <button className={`child-mode-exit ${holding ? 'holding' : ''}`} type="button"
    onPointerDown={(event) => { if (event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); start() }}
    onPointerUp={cancel} onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
    onKeyDown={(event) => { if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); if (!event.repeat) start() } }}
    onKeyUp={(event) => { if (event.key === ' ' || event.key === 'Enter') cancel() }}
    onClick={(event) => {
      // Assistive activation has no pointer hold. A normal short tap stays put.
      if (event.detail !== 0 || completedHoldRef.current) return
      cancel()
      confirmationRef.current?.showModal()
    }}
    aria-haspopup="dialog"
    aria-label="Exit child mode. Hold 1.5 seconds, or activate for parent confirmation. Keyboard: hold Space or Enter.">
    <svg className="hold-ring" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13" /></svg>
    <span>{holding ? 'Keep holding…' : 'Hold to exit child mode'}</span>
    </button>
    <dialog ref={confirmationRef} className="child-exit-confirmation" aria-labelledby="child-exit-title">
      <h2 id="child-exit-title">Exit child mode?</h2>
      <div className="child-exit-actions">
        <button className="secondary-button" type="button" autoFocus onClick={() => confirmationRef.current?.close()}>Stay</button>
        <button className="primary-button" type="button" onClick={() => { confirmationRef.current?.close(); onExit() }}>Exit</button>
      </div>
    </dialog>
  </>
}

function ParentHelpDialog({
  onClose,
  onPictures,
  onPractice,
  onCamera,
}: {
  onClose: () => void
  onPictures: () => void
  onPractice: () => void
  onCamera: () => void
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const backgroundElements = [
      document.querySelector<HTMLElement>('.topbar'),
      document.querySelector<HTMLElement>('.app-shell > section'),
    ].filter((element): element is HTMLElement => Boolean(element))
    backgroundElements.forEach((element) => { element.inert = true })
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const focusableSelector = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const focusableElements = () => Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))
    focusableElements()[0]?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = focusableElements()
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
      backgroundElements.forEach((element) => { element.inert = false })
      returnFocusRef.current?.focus()
    }
  }, [onClose])

  const choose = (action: () => void) => {
    onClose()
    action()
  }

  return (
    <div className="parent-help-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div ref={dialogRef} className="parent-help-dialog" role="dialog" aria-modal="true" aria-labelledby="parent-help-title">
        <div className="parent-help-heading">
          <div>
            <p className="eyebrow">Parent help</p>
            <h2 id="parent-help-title">Parent help</h2>
          </div>
          <button className="parent-help-close" type="button" aria-label="Close parent help" onClick={onClose}>×</button>
        </div>
        <p className="parent-help-intro">Pick the simplest path for today. You can always come back here, and there are no scores or wrong answers.</p>
        <div className="parent-help-choices">
          <button type="button" onClick={() => choose(onPictures)}><strong>Choose a picture</strong><span>Browse the full drawing library.</span></button>
          <button type="button" onClick={() => choose(onPractice)}><strong>Draw on this screen</strong><span>Use a finger, stylus, or mouse.</span></button>
          <button type="button" onClick={() => choose(onCamera)}><strong>Trace on paper</strong><span>Start with the safe setup checklist.</span></button>
        </div>
        <div className="parent-help-note">
          <strong>Your family’s work stays on this device.</strong>
          <span>TraceBuddy has no account, ads, or cloud upload. Saved drawings and preferences can be cleared from the Pictures screen.</span>
        </div>
        <div className="parent-help-links">
          <a href="/support.html" target="_blank" rel="noreferrer">Support & tips</a>
          <a href="/privacy.html" target="_blank" rel="noreferrer">Privacy policy</a>
        </div>
      </div>
    </div>
  )
}

function WelcomeScreen({ latestWork, onResume, onMyDrawings, traceSurface, surfaceChoiceDisabled, surfaceChoiceMessage, onTraceSurfaceChange, onStart, onTogether, onLearn, onDemo, onPractice }: { latestWork?: SavedPracticeSession; onResume: (session: SavedPracticeSession) => void; onMyDrawings: () => void; traceSurface: TraceSurface; surfaceChoiceDisabled: boolean; surfaceChoiceMessage: string; onTraceSurfaceChange: (surface: TraceSurface) => void; onStart: () => void; onTogether: () => void; onLearn: () => void; onDemo: () => void; onPractice: () => void }) {
  const demoDrawing = drawings.find((drawing) => drawing.id === 'dream-unicorn') ?? drawings[0]

  return (
    <section className="hero-screen">
      {latestWork && <section className="continue-card" aria-label="Continue your drawing">
        <div className="continue-preview"><PreviousWorkDocument key={latestWork.sessionId} session={latestWork} /></div>
        <div><h2>Continue</h2><p>{latestWork.title}</p><div className="continue-actions"><button className="primary-button" type="button" onClick={() => onResume(latestWork)}>Continue</button><button className="secondary-button" type="button" onClick={onMyDrawings}>My drawings</button></div></div>
      </section>}
      <div className="hero-copy">
        <p className="eyebrow">Camera overlay drawing practice</p>
        <h1>A picture. A pencil. Your imagination.</h1>
        <p className="lede">
          Pick a cute picture, trace it on real paper with the camera, or practice directly on the screen with a finger or stylus.
        </p>
        <SurfaceChoice mode={traceSurface} disabled={surfaceChoiceDisabled} onChange={onTraceSurfaceChange} />
        {surfaceChoiceMessage && <p className="preference-message" role="status">{surfaceChoiceMessage}</p>}
        <div className="hero-actions">
          <button className="primary-button" type="button" onClick={onStart}>Pick a picture</button>
          <button className="secondary-button" type="button" onClick={onTogether}>Play together</button>
          <button className="secondary-button" type="button" onClick={onLearn}>Learn step by step</button>
          <button className="secondary-button" type="button" onClick={onDemo}>Try camera trace</button>
          <button className="secondary-button" type="button" onClick={onPractice}>Practice on screen</button>
        </div>
        <div className="trust-row" aria-label="Privacy and safety boundaries">
          <span>No account</span>
          <span>No ads</span>
          <span>Camera stays local</span>
        </div>
      </div>

      <div className="hero-demo-card" aria-label="TraceBuddy demo preview">
        <div className="mock-device">
          <div className="mock-camera-bg">
            <span className="paper-sheet" />
            <img src={drawingImageSrc(demoDrawing)} alt={`${demoDrawing.name} overlay preview`} />
          </div>
        </div>
        <div className="setup-card">
          <h2>Simple setup</h2>
          <ol>
            <li>Put paper on the table.</li>
            <li>Place phone or iPad on a stand.</li>
            <li>Move the overlay, lock it, and trace.</li>
          </ol>
        </div>
      </div>
    </section>
  )
}

function LearningScreen({
  lesson,
  learningProgress,
  storageMessage,
  onSelectLesson,
  onStepChange,
  onComplete,
  onPractice,
  onPaper,
  onPracticeWords,
  onPictures,
}: {
  lesson: GuidedLesson
  learningProgress: LearningProgress
  storageMessage: string
  onSelectLesson: (lesson: GuidedLesson) => void
  onStepChange: (stepIndex: number) => void
  onComplete: () => void
  onPractice: () => void
  onPaper: () => void
  onPracticeWords: (value: string) => void
  onPictures: () => void
}) {
  const [practiceWords, setPracticeWords] = useState('')
  const stepIndex = learningProgress.stepByLessonId[lesson.id] ?? 0
  const step = lesson.steps[stepIndex]
  const lessonFinished = learningProgress.completedLessonIds.includes(lesson.id)
  const stepDrawing = guidedLessonStepDrawing(lesson, stepIndex)

  return (
    <section className="learning-screen">
      <div className="learning-heading">
        <div>
          <p className="eyebrow">Gentle guided drawing</p>
          <h1>Lessons</h1>
          <p>Follow one prompt at a time, then practice that exact step on screen or over real paper.</p>
        </div>
        <button className="secondary-button compact" type="button" onClick={onPictures}>Browse all pictures</button>
      </div>

      <div className="learning-layout">
        <details className="lesson-browser"><summary>Choose a lesson</summary><aside className="lesson-library" aria-label="Guided lessons">
          <div className="lesson-library-heading">
            <strong>{learningProgress.completedLessonIds.length} of {guidedLessons.length} finished</strong>
            <small>Progress stays on this device.</small>
          </div>
          {guidedLessons.map((candidate) => {
            const selected = candidate.id === lesson.id
            const finished = learningProgress.completedLessonIds.includes(candidate.id)
            return (
              <button key={candidate.id} type="button" data-lesson-id={candidate.id} className={selected ? 'active' : ''} aria-current={selected ? 'true' : undefined} onClick={() => onSelectLesson(candidate)}>
                <img src={drawingImageSrc(guidedLessonPreviewDrawing(candidate))} alt="" aria-hidden="true" />
                <span><strong>{candidate.title}</strong><small>{candidate.steps.length} steps · {candidate.estimatedMinutes} min</small></span>
                {finished && <span className="lesson-complete-mark" aria-label="Finished">✓</span>}
              </button>
            )
          })}
        </aside></details>

        <article className="lesson-stage-card">
          <div className="lesson-stage-meta">
            <span>{lesson.difficulty}</span>
            <span>{lesson.estimatedMinutes} minutes</span>
            <span>{lesson.steps.length} steps</span>
          </div>
          <div className="lesson-title-row">
            <div>
              <p className="eyebrow">{lessonFinished ? 'Finished — revisit anytime' : `Step ${stepIndex + 1} of ${lesson.steps.length}`}</p>
              <h2>{lesson.title}</h2>
              <p>{lesson.description}</p>
            </div>
            {lessonFinished && <span className="lesson-finished-badge">Finished ✓</span>}
          </div>

          <div className="lesson-workspace">
            <div className="lesson-picture">
              <img src={drawingImageSrc(stepDrawing)} alt={`${lesson.title}, ${step.title}`} />
              <span>New lines are coral. Earlier lines stay faint.</span>
            </div>
            <div className="lesson-instruction" aria-live="polite">
              <span className="lesson-step-number">{stepIndex + 1}</span>
              <p className="eyebrow">{step.title}</p>
              <h3>{step.instruction}</h3>
              <p>Try the motion in the air first, then make it your own. It does not need to be perfect.</p>
            </div>
          </div>

          <div className="lesson-actions">
            <button type="button" className="secondary-button" disabled={stepIndex === 0} onClick={() => onStepChange(stepIndex - 1)}>Back</button>
            {stepIndex < lesson.steps.length - 1
              ? <button type="button" className="primary-button" onClick={() => onStepChange(stepIndex + 1)}>Next step</button>
              : <button type="button" className="primary-button" onClick={onComplete}>{lessonFinished ? 'Finished' : 'Finish lesson'}</button>}
            <button type="button" className="secondary-button" onClick={onPractice}>Practice this step on screen</button>
            <button type="button" className="secondary-button" onClick={onPaper}>Trace this step on paper</button>
          </div>
          <details className="lesson-step-navigation"><summary>Jump to a step</summary>
          <div className="lesson-step-dots" aria-label={`Step ${stepIndex + 1} of ${lesson.steps.length}`}>
            {lesson.steps.map((candidateStep, index) => (
              <button key={candidateStep.title} type="button" className={index === stepIndex ? 'active' : index < stepIndex ? 'visited' : ''} aria-label={`Go to step ${index + 1}: ${candidateStep.title}`} aria-current={index === stepIndex ? 'step' : undefined} onClick={() => onStepChange(index)}>{index + 1}</button>
            ))}
          </div>

          </details>
          {storageMessage && <p className="preference-message" role="status">{storageMessage}</p>}
        </article>
      </div>

      <details className="handwriting-disclosure"><summary>Practice words</summary><section className="handwriting-card">
        <div>
          <p className="eyebrow">Handwriting studio</p>
          <h2>Handwriting</h2>
          <p>TraceBuddy turns the words into a large on-screen guide. Nothing is uploaded.</p>
        </div>
        <form onSubmit={(event) => { event.preventDefault(); onPracticeWords(practiceWords) }}>
          <label>
            <span>Words to practice</span>
            <input value={practiceWords} maxLength={48} placeholder="Stassie, Grandma, I love Guam" onChange={(event) => setPracticeWords(event.target.value)} />
          </label>
          <button type="submit" className="primary-button">Practice these words</button>
        </form>
      </section></details>
    </section>
  )
}

function FamilyActivitiesScreen({
  selectedId, onSelectActivity,
  onPractice,
  onPaper,
  onPrint,
  onDownload,
  onPictures,
}: {
  selectedId: string
  onSelectActivity: (id: string) => void
  onPractice: (activity: FamilyActivity) => void
  onPaper: (activity: FamilyActivity) => void
  onPrint: (activity: FamilyActivity) => void
  onDownload: (activity: FamilyActivity) => void
  onPictures: () => void
}) {
  const featureRef = useRef<HTMLElement | null>(null)
  const activity = familyActivities.find((candidate) => candidate.id === selectedId) ?? familyActivities[0]
  const drawing = drawingForFamilyActivity(activity)

  function selectActivity(activityId: string) {
    onSelectActivity(activityId)
    window.requestAnimationFrame(() => featureRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }))
  }

  return (
    <section className="family-screen">
      <div className="family-heading">
        <div>
          <p className="eyebrow">Together time</p>
          <h1>Together</h1>
          <p>Twelve short invitations for kids, siblings, grandparents, and anyone who wants to join. No scores, timers, or wrong answers.</p>
        </div>
        <button className="secondary-button compact" type="button" onClick={onPictures}>Browse pictures</button>
      </div>

      <div className="family-library-heading">
        <p className="eyebrow">Choose an activity</p>
        <p>Swipe or scroll to find one that feels fun today.</p>
      </div>
      <div className="family-library" aria-label="Family activities">
        {familyActivities.map((candidate) => {
          const starter = drawingForFamilyActivity(candidate)
          const selected = candidate.id === activity.id
          return (
            <button key={candidate.id} type="button" data-family-activity-id={candidate.id} className={`family-activity-card tone-${candidate.tone} ${selected ? 'active' : ''}`} aria-pressed={selected} onClick={() => selectActivity(candidate.id)}>
              <img src={drawingImageSrc(starter)} alt="" aria-hidden="true" />
              <span><strong>{candidate.title}</strong><small>{candidate.minutes} min · {candidate.people}</small></span>
            </button>
          )
        })}
      </div>

      <article ref={featureRef} className={`family-feature tone-${activity.tone}`} aria-live="polite">
        <div className="family-feature-art"><img src={drawingImageSrc(drawing)} alt={`${drawing.name} starter`} /></div>
        <div className="family-feature-copy">
          <p className="family-invitation">{activity.invitation}</p>
          <h2>{activity.title}</h2>
          <p>{activity.description}</p>
          <div className="family-meta"><span>{activity.minutes} min</span><span>{activity.people}</span><span>{drawing.name}</span></div>
          <ol>{activity.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          <div className="family-actions">
            <button className="primary-button" type="button" onClick={() => onPractice(activity)}>Practice together</button>
            <button className="secondary-button" type="button" onClick={() => onPaper(activity)}>Trace on paper</button>
            <button className="secondary-button" type="button" onClick={() => onPrint(activity)}>Print worksheet</button>
            <button className="secondary-button" type="button" onClick={() => onDownload(activity)}>Download SVG</button>
          </div>
        </div>
      </article>
    </section>
  )
}

function PreviousWorkSection({
  standalone = false, onPictures,
  sessions,
  clearInProgress,
  onResume,
  onStartFresh,
  onDuplicate,
  onDelete,
  onDeleteAll,
}: {
  standalone?: boolean
  onPictures?: () => void
  sessions: SavedPracticeSession[]
  clearInProgress: boolean
  onResume: (session: SavedPracticeSession) => void
  onStartFresh: (session: SavedPracticeSession) => void
  onDuplicate: (session: SavedPracticeSession) => void
  onDelete: (session: SavedPracticeSession) => void
  onDeleteAll: () => void
}) {
  const Heading = standalone ? 'h1' : 'h2'
  return (
    <section className={standalone ? 'drawings-screen previous-work-section' : 'previous-work-section'} aria-labelledby="previous-work-title">
      <div className="previous-work-heading">
        <div>
          <p className="eyebrow">Saved in this browser</p>
          <Heading id="previous-work-title">My drawings</Heading>
        </div>
        <div className="previous-work-summary">
          <span>{sessions.length}</span>
          <button type="button" disabled={clearInProgress} onClick={onDeleteAll}>{clearInProgress ? 'Clearing...' : 'Clear local work'}</button>
        </div>
      </div>
      {sessions.length === 0 && <div className="drawing-empty-state"><p>Your drawings will appear here</p><button className="primary-button" type="button" onClick={onPictures}>Pictures</button></div>}
      <div className="previous-work-grid">
        {sessions.map((session) => (
          <article key={session.sessionId} className="previous-work-card">
            <button type="button" className="previous-work-preview" disabled={clearInProgress} onClick={() => onResume(session)} aria-label={`Resume ${session.title}`}>
              <PreviousWorkDocument session={session} />
              {session.stamp && <span className="stamp-badge"><StampIcon stamp={session.stamp} /></span>}
            </button>
            <strong>{session.title}</strong>
            <small>{formatPreviousWorkDate(session.updatedAt)} · {session.strokes.length} strokes</small>
            <div className="previous-work-actions">
              <button type="button" disabled={clearInProgress} onClick={() => onResume(session)}>Resume</button>
              <button type="button" disabled={clearInProgress} onClick={() => onStartFresh(session)}>Fresh</button>
              <button type="button" disabled={clearInProgress} onClick={() => onDuplicate(session)}>Copy</button>
              <button type="button" disabled={clearInProgress} onClick={() => onDelete(session)}>Delete</button>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

type PickerState = { category: PickerCategoryId; difficulty: DrawingDifficultyFilter; query: string; favoritesOnly: boolean }

function PickerScreen({
  pickerState,
  onPickerStateChange,
  uploadMessage,
  selectedDrawing,
  traceSurface,
  onTraceSurfaceChange,
  previousWorkSessions,
  drawingPreferences,
  drawingPreferencesMessage,
  drawingPreferencesClearInProgress,
  onSelect,
  onToggleFavorite,
  onTextSubmit,
  onUpload,
  onResumeWork, onMyDrawings,
  onOpenLesson,
  onTogether,
  onPrintDrawing,
  onDownloadDrawing,
  learningProgress,
}: {
  pickerState: PickerState
  onPickerStateChange: React.Dispatch<React.SetStateAction<PickerState>>
  uploadMessage: string
  selectedDrawing: Drawing
  traceSurface: TraceSurface
  onTraceSurfaceChange: (surface: TraceSurface) => void
  previousWorkSessions: SavedPracticeSession[]
  drawingPreferences: DrawingPreferences
  drawingPreferencesMessage: string
  drawingPreferencesClearInProgress: boolean
  onSelect: (drawing: Drawing) => void
  onToggleFavorite: (drawingId: string) => void
  onTextSubmit: (value: string) => void
  onUpload: (input: HTMLInputElement) => void
  onMyDrawings: () => void
  onResumeWork: (session: SavedPracticeSession) => void
  onOpenLesson: (lesson: GuidedLesson) => void
  onTogether: () => void
  onPrintDrawing: (drawing: Drawing) => void
  onDownloadDrawing: (drawing: Drawing) => void
  learningProgress: LearningProgress
}) {
  const { category: activeCategory, difficulty, query, favoritesOnly } = pickerState
  const setActiveCategory = (category: PickerCategoryId) => onPickerStateChange((current) => ({ ...current, category }))
  const setDifficulty = (difficulty: DrawingDifficultyFilter) => onPickerStateChange((current) => ({ ...current, difficulty }))
  const setQuery = (query: string) => onPickerStateChange((current) => ({ ...current, query }))
  const setFavoritesOnly = (update: boolean | ((value: boolean) => boolean)) => onPickerStateChange((current) => ({ ...current, favoritesOnly: typeof update === 'function' ? update(current.favoritesOnly) : update }))
  const [customText, setCustomText] = useState('')
  const visibleDrawings = useMemo(() => filterDrawings({
    category: activeCategory,
    difficulty,
    query,
    favoriteIds: drawingPreferences.favoriteIds,
    favoritesOnly,
  }), [activeCategory, difficulty, drawingPreferences.favoriteIds, favoritesOnly, query])
  const recentDrawings = useMemo(() => drawingsFromIds(drawingPreferences.recentIds), [drawingPreferences.recentIds])
  const favoriteIds = useMemo(() => new Set(drawingPreferences.favoriteIds), [drawingPreferences.favoriteIds])
  const filtersAreActive = activeCategory !== 'all' || difficulty !== 'all' || query.trim().length > 0 || favoritesOnly

  function clearDiscoveryFilters() {
    setActiveCategory('all')
    setDifficulty('all')
    setQuery('')
    setFavoritesOnly(false)
  }

  return (
    <section className="picker-screen">
      <div className="picker-title-row"><h1>Pictures</h1>
        <details className="picker-alternates"><summary>Write a name · Use a photo</summary>
          <div className="picker-alternate-body">
          <form className="custom-text-form" onSubmit={(event) => { event.preventDefault(); onTextSubmit(customText) }}>
            <label>
              <span>Write a name</span>
              <input value={customText} maxLength={48} placeholder="Stassie, ABC, I love Guam" onChange={(event) => setCustomText(event.target.value)} />
            </label>
            <button type="submit">Trace words</button>
          </form>
          <label className="upload-pill" aria-label="Upload your own tracing image"><ImageIcon /><span><strong>Use a photo</strong><small>Photo or drawing</small></span><input type="file" accept="image/*" onChange={(event) => onUpload(event.currentTarget)} /></label>
          </div>
        </details>
      </div>
      <SurfaceChoice mode={traceSurface} disabled={drawingPreferencesClearInProgress} onChange={onTraceSurfaceChange} />
      {previousWorkSessions.length > 0 ? <section className="my-drawings-strip" aria-label="My drawings">
        <div className="strip-heading"><h2>My drawings</h2><button className="secondary-button" type="button" onClick={onMyDrawings}>See all</button></div>
        {previousWorkSessions.length > 0 ? <div className="saved-drawings-track">{newestDrawings(previousWorkSessions).slice(0, 10).map((session) => <button type="button" key={session.sessionId} onClick={() => onResumeWork(session)} aria-label={`Continue ${session.title}`}><div><PreviousWorkDocument session={session} />{session.stamp && <span className="stamp-badge"><StampIcon stamp={session.stamp} /></span>}</div><strong>{session.title}</strong></button>)}</div> : <p>Your drawings will appear here</p>}
      </section> : <button className="secondary-button my-drawings-link" type="button" onClick={onMyDrawings}>My drawings</button>}
      {uploadMessage && <p className="upload-message" role="status">{uploadMessage}</p>}
      <section className="discovery-panel" aria-label="Picture filters">
        <div className="picker-filters">
        <label className="drawing-search">
          <span>Search pictures</span>
          <input
            type="search"
            value={query}
            placeholder="Search car, crab, Guam..."
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <label className="filter-select"><span>Level</span><select aria-label="Difficulty level" value={difficulty} onChange={(event) => setDifficulty(event.target.value as DrawingDifficultyFilter)}>{drawingDifficultyFilters.map((filter) => <option key={filter.id} value={filter.id}>{filter.label}</option>)}</select></label>
        <label className="filter-select"><span>Category</span><select aria-label="Template category" value={activeCategory} onChange={(event) => setActiveCategory(event.target.value as PickerCategoryId)}>{drawingCategories.map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}</select></label>
          <button type="button" className={`favorites-filter ${favoritesOnly ? 'active' : ''}`} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly((current) => !current)}>Favorites <small>{drawingPreferences.favoriteIds.length}</small></button>
        </div>
        {recentDrawings.length > 0 && (
          <div className="recent-picks" aria-label="Recent picks">
            <strong>Recent</strong>
            <div>
              {recentDrawings.map((drawing) => (
                <button key={drawing.id} type="button" disabled={drawingPreferencesClearInProgress} onClick={() => onSelect(drawing)}>{drawing.name}</button>
              ))}
            </div>
          </div>
        )}
        {drawingPreferencesMessage && <p className="preference-message" role="status">{drawingPreferencesMessage}</p>}
      </section>

      <div className="template-count" aria-live="polite">
        Showing {visibleDrawings.length} of {drawings.length} {visibleDrawings.length === 1 ? 'template' : 'templates'}.
      </div>

      {visibleDrawings.length > 0 ? <div className="drawing-grid">
        {visibleDrawings.map((drawing) => (
          <article
            key={drawing.id}
            className={`drawing-card ${selectedDrawing.id === drawing.id ? 'selected' : ''}`}
            data-drawing-id={drawing.id}
            data-drawing-category={drawing.category}
          >
            <button type="button" className="drawing-card-action" onClick={() => onSelect(drawing)}>
              <img src={drawingImageSrc(drawing)} alt={`${drawing.name} tracing line art`} />
              <span className="drawing-meta">
                <strong>{drawing.name}</strong>
                <small>{drawing.theme}</small>
              </span>
              <span className="current-mode-badge">{traceSurface === 'camera' ? 'On paper' : 'On screen'}</span>
              <span className="difficulty-badge"><span aria-hidden="true">{drawing.difficulty === 'Starter' ? '●○○' : drawing.difficulty === 'Medium' ? '●●○' : '●●●'}</span> {drawing.difficulty}</span>
            </button>
            <div className="drawing-card-exports" role="group" aria-label={`${drawing.name} actions`}>
              <button type="button" aria-label={`Print ${drawing.name} worksheet`} onClick={() => onPrintDrawing(drawing)}>Print</button>
              <button type="button" aria-label={`Download ${drawing.name} worksheet SVG`} onClick={() => onDownloadDrawing(drawing)}>SVG</button>
              <button
                type="button"
                className={`favorite-button ${favoriteIds.has(drawing.id) ? 'active' : ''}`}
                aria-label={`${favoriteIds.has(drawing.id) ? 'Remove' : 'Add'} ${drawing.name} ${favoriteIds.has(drawing.id) ? 'from' : 'to'} favorites`}
                aria-pressed={favoriteIds.has(drawing.id)}
                data-favorite-button={drawing.id}
                disabled={drawingPreferencesClearInProgress}
                onClick={() => onToggleFavorite(drawing.id)}
              >
                <span aria-hidden="true">♥</span>
              </button>
            </div>
          </article>
        ))}
      </div> : (
        <div className="drawing-empty-state">
          <strong>No pictures match those choices yet.</strong>
          <p>Try a different word or open up the level and category.</p>
          {filtersAreActive && <button type="button" onClick={clearDiscoveryFilters}>Show all pictures</button>}
        </div>
      )}


      <div className="picker-more" aria-label="More ways to create">
        <section className="learning-callout" aria-labelledby="learning-callout-title">
          <div className="learning-callout-copy">
            <p className="eyebrow">Learn, don’t just copy</p>
            <h2 id="learning-callout-title">Build a drawing one friendly step at a time.</h2>
            <p>Eight short lessons teach lines, curves, shapes, and recognizable pictures. There are no scores or wrong answers.</p>
            <div className="learning-callout-progress" aria-label={`${learningProgress.completedLessonIds.length} of ${guidedLessons.length} lessons finished`}>
              <span style={{ width: `${(learningProgress.completedLessonIds.length / guidedLessons.length) * 100}%` }} />
            </div>
            <small>{learningProgress.completedLessonIds.length} of {guidedLessons.length} finished on this device</small>
          </div>
          <div className="learning-callout-lessons">
            {guidedLessons.slice(0, 3).map((lesson) => (
              <button key={lesson.id} type="button" data-lesson-id={lesson.id} onClick={() => onOpenLesson(lesson)}>
                <img src={drawingImageSrc(guidedLessonPreviewDrawing(lesson))} alt="" aria-hidden="true" />
                <span><strong>{lesson.title}</strong><small>{lesson.steps.length} steps · {lesson.estimatedMinutes} min</small></span>
                {learningProgress.completedLessonIds.includes(lesson.id) && <span className="lesson-complete-mark" aria-label="Finished">✓</span>}
              </button>
            ))}
            <button className="learning-see-all" type="button" onClick={() => onOpenLesson(guidedLessons[0])}>See all guided lessons</button>
          </div>
        </section>

        <section className="family-callout" aria-labelledby="family-callout-title">
          <div>
            <p className="eyebrow">Make something together</p>
            <h2 id="family-callout-title">Twelve no-score activities for kids and grown-ups.</h2>
            <p>Pass the page, invent a story, map a family memory, or make a small gift. Every activity works on paper or on screen.</p>
          </div>
          <button className="primary-button" type="button" onClick={onTogether}>Open family activities</button>
        </section>

        <div className="local-data-footer">
          <span>Favorites, progress, uploads, and drawings stay on this device.</span>
          <button type="button" onClick={onMyDrawings}>My drawings</button>
        </div>

      </div>
    </section>
  )
}

function TraceScreen({
  uploadMessage,
  pictureName,
  pictureTheme,
  overlaySrc,
  transform,
  cameraStatus,
  cameraError,
  paperDetection,
  paperDetectionStatus,
  paperDetectionMessage,
  paperLockEnabled,
  hasUploadedImage,
  uploadCleanupMode,
  uploadCleanupStatus,
  uploadCleanupMessage,
  backgroundTolerance,
  outlineDetail,
  videoRef,
  stageRef,
  overlayRef,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  updateTransform,
  onUpload,
  onPicker,
  onPractice,
  onCameraSetupReady,
  onRetryCamera,
  onFindPaper,
  onTogglePaperLock,
  onCleanupModeChange,
  onBackgroundToleranceChange,
  onOutlineDetailChange,
  onReset,
  savedAlignment,
  onSaveAlignment,
  onRestoreAlignment,
}: {
  uploadMessage: string
  pictureName: string
  pictureTheme: string
  overlaySrc: string
  transform: Transform
  cameraStatus: CameraStatus
  cameraError: string
  paperDetection: PaperDetection | null
  paperDetectionStatus: PaperDetectionStatus
  paperDetectionMessage: string
  paperLockEnabled: boolean
  hasUploadedImage: boolean
  uploadCleanupMode: UploadCleanupMode
  uploadCleanupStatus: UploadCleanupStatus
  uploadCleanupMessage: string
  backgroundTolerance: number
  outlineDetail: number
  videoRef: React.RefObject<HTMLVideoElement | null>
  stageRef: React.RefObject<HTMLDivElement | null>
  overlayRef: React.RefObject<HTMLDivElement | null>
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: PointerEvent<HTMLDivElement>) => void
  updateTransform: (update: TransformUpdate) => void
  onUpload: (input: HTMLInputElement) => void
  onPicker: () => void
  onPractice: () => void
  onCameraSetupReady: () => void
  onRetryCamera: () => void
  onFindPaper: () => void
  onTogglePaperLock: () => void
  onCleanupModeChange: (mode: UploadCleanupMode) => void
  onBackgroundToleranceChange: (value: number) => void
  onOutlineDetailChange: (value: number) => void
  onReset: () => void
  savedAlignment: TraceAlignment | null
  onSaveAlignment: () => void
  onRestoreAlignment: () => void
}) {
  const [controlsExpanded, setControlsExpanded] = useState(false)
  const [setupOpen, setSetupOpen] = useState(() => {
    try {
      return window.localStorage.getItem(parentSetupSeenKey) !== '1'
    } catch {
      return true
    }
  })
  const [setupChecks, setSetupChecks] = useState({ stable: false, page: false, light: false })
  const [childTraceMode, setChildTraceMode] = useState(false)
  const [childStageWidth, setChildStageWidth] = useState<number | null>(null)
  const traceSectionRef = useRef<HTMLElement>(null)
  const setupDialogRef = useRef<HTMLDivElement>(null)
  const setupReturnFocusRef = useRef<HTMLElement | null>(null)
  const manualTransformDisabled = paperLockEnabled || transform.locked
  const paperLost = paperLockEnabled && paperDetectionStatus !== 'found'
  const paperTrackingPaused = paperLockEnabled && cameraStatus !== 'ready'
  const setupReady = Object.values(setupChecks).every(Boolean)

  useEffect(() => {
    if (!setupOpen) onCameraSetupReady()
  }, [onCameraSetupReady, setupOpen])

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) setChildTraceMode(false)
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [])

  useEffect(() => {
    const appShell = document.querySelector('.app-shell')
    appShell?.classList.toggle('child-trace-active', childTraceMode)
    return () => appShell?.classList.remove('child-trace-active')
  }, [childTraceMode])

  useEffect(() => {
    if (!setupOpen) return
    const dialog = setupDialogRef.current
    const traceSection = traceSectionRef.current
    if (!dialog || !traceSection) return

    setupReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const backgroundElements = [
      document.querySelector<HTMLElement>('.topbar'),
      ...Array.from(traceSection.children)
        .filter((element) => !element.contains(dialog))
        .filter((element): element is HTMLElement => element instanceof HTMLElement),
    ].filter((element): element is HTMLElement => Boolean(element))
    backgroundElements.forEach((element) => { element.inert = true })

    const focusableSelector = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    const focusableElements = () => Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))
    focusableElements()[0]?.focus()
    const handleDialogKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setSetupOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const focusable = focusableElements()
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    dialog.addEventListener('keydown', handleDialogKeydown)

    return () => {
      dialog.removeEventListener('keydown', handleDialogKeydown)
      backgroundElements.forEach((element) => { element.inert = false })
      const returnFocus = setupReturnFocusRef.current
      setupReturnFocusRef.current = null
      if (returnFocus?.isConnected) returnFocus.focus()
    }
  }, [setupOpen])

  const cameraMessage = useMemo(() => {
    if (cameraStatus === 'ready') return 'Camera ready — place paper in view.'
    if (cameraStatus === 'starting') return 'Starting camera.'
    if (cameraStatus === 'unsupported') return 'Camera unsupported — demo surface shown.'
    if (cameraStatus === 'blocked') return 'Camera blocked — demo surface shown.'
    return 'Camera idle.'
  }, [cameraStatus])

  const adjustScale = (delta: number) => {
    if (manualTransformDisabled) return
    updateTransform((current) => ({ scale: clamp(current.scale + delta, 0.35, 2.2) }))
  }

  const adjustRotation = (delta: number) => {
    if (manualTransformDisabled) return
    updateTransform((current) => ({ rotation: clamp(current.rotation + delta, -180, 180) }))
  }

  const toggleLockOrTracking = () => {
    if (paperLockEnabled) {
      onTogglePaperLock()
      return
    }

    updateTransform((current) => ({ locked: !current.locked }))
  }

  const cleanupModes: Array<{ mode: UploadCleanupMode; label: string; description: string }> = [
    { mode: 'original', label: 'Original', description: 'No cleanup' },
    { mode: 'background', label: 'Cut background', description: 'Best for plain backdrops' },
    { mode: 'outline', label: 'Line art', description: 'Best for tracing' },
  ]

  const finishSetup = () => {
    try {
      window.localStorage.setItem(parentSetupSeenKey, '1')
    } catch {
      // The coach can still close when browser storage is unavailable.
    }
    setSetupOpen(false)
  }

  const startChildTraceMode = () => {
    if (paperLost) return
    setChildStageWidth(stageRef.current?.clientWidth ?? null)
    updateTransform({ locked: true })
    setControlsExpanded(false)
    setChildTraceMode(true)
    const requestFullscreen = document.documentElement.requestFullscreen
    if (requestFullscreen) void requestFullscreen.call(document.documentElement).catch(() => undefined)
  }

  const exitChildTraceMode = () => {
    setChildTraceMode(false)
    window.requestAnimationFrame(() => {
      traceSectionRef.current?.querySelector<HTMLButtonElement>('.start-child-trace')?.focus()
    })
    const exitFullscreen = document.exitFullscreen
    if (document.fullscreenElement && exitFullscreen) void exitFullscreen.call(document).catch(() => undefined)
  }

  const applyPagePreset = (orientation: 'portrait' | 'landscape') => {
    if (manualTransformDisabled) return
    updateTransform({ x: 0, y: 0, rotation: orientation === 'portrait' ? 0 : 90, scale: orientation === 'portrait' ? 0.82 : 0.72 })
  }

  return (
    <section ref={traceSectionRef} className={`trace-screen ${childTraceMode ? 'child-trace-mode' : ''}`}>
      <DialogPresence open={setupOpen}>
        <div
          ref={setupDialogRef}
          className="setup-coach-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="setup-coach-title"
          tabIndex={-1}
          onClick={(event) => {
            if (event.target === event.currentTarget) setSetupOpen(false)
          }}
        >
          <div className="setup-coach">
            <div className="setup-coach-heading">
              <span className="setup-coach-time">30-second parent setup</span>
              <h2 id="setup-coach-title">Parent setup</h2>
              <p>Check these three things before handing the pencil to your child.</p>
            </div>
            <div className="setup-checklist">
              <button type="button" className={setupChecks.stable ? 'complete' : ''} aria-pressed={setupChecks.stable} onClick={() => setSetupChecks((current) => ({ ...current, stable: !current.stable }))}>
                <span>{setupChecks.stable ? '✓' : '1'}</span>
                <strong>Stand is stable</strong>
                <small>The device cannot tip or fall into the drawing area.</small>
              </button>
              <button type="button" className={setupChecks.page ? 'complete' : ''} aria-pressed={setupChecks.page} onClick={() => setSetupChecks((current) => ({ ...current, page: !current.page }))}>
                <span>{setupChecks.page ? '✓' : '2'}</span>
                <strong>Whole page is visible</strong>
                <small>Move the device higher until all four paper edges are in view.</small>
              </button>
              <button type="button" className={setupChecks.light ? 'complete' : ''} aria-pressed={setupChecks.light} onClick={() => setSetupChecks((current) => ({ ...current, light: !current.light }))}>
                <span>{setupChecks.light ? '✓' : '3'}</span>
                <strong>Light is even</strong>
                <small>Avoid dark shadows, glare, and a bright window behind the page.</small>
              </button>
            </div>
            <div className="setup-coach-actions">
              <button className="secondary-button" type="button" onClick={() => setSetupOpen(false)}>Close for now</button>
              <button className="primary-button" type="button" disabled={!setupReady} onClick={finishSetup}>Ready to align</button>
            </div>
          </div>
        </div>
      </DialogPresence>

      {childTraceMode && <HoldToExit onExit={exitChildTraceMode} />}
      <div className="trace-header">
        <div>
          <p className="eyebrow">Trace mode</p>
          <h1>{pictureName}</h1>
          <p><span aria-live="polite">{cameraMessage}</span> <span>{pictureTheme}</span></p>
        </div>
        <div className="trace-header-actions">
          <button className="secondary-button compact" type="button" onClick={() => setSetupOpen(true)}>Parent setup</button>
          <button className="primary-button compact start-child-trace" type="button" disabled={paperLost} onClick={startChildTraceMode}>Start child trace</button>
          <button className="secondary-button compact" type="button" onClick={onPicker}>Change picture</button>
          <button className="secondary-button compact" type="button" onClick={onPractice}>Practice on screen</button>
          <label className="secondary-button compact file-button">
            Upload
            <input type="file" accept="image/*" onChange={(event) => onUpload(event.currentTarget)} />
          </label>
          {uploadMessage && <p className="upload-message" role="status">{uploadMessage}</p>}
        </div>
      </div>

      <div className="trace-layout">
        <div ref={stageRef} className="camera-stage" aria-label="Camera tracing stage" style={childTraceMode && childStageWidth ? { width: `min(${childStageWidth}px, 100%)`, marginInline: 'auto' } : undefined}>
          <video ref={videoRef} className={cameraStatus === 'ready' ? 'camera-video visible' : 'camera-video'} playsInline muted />
          <div className={`demo-camera ${cameraStatus === 'ready' ? 'hidden' : ''}`}>
            <div className="desk-grid" />
            <div className="demo-paper">
              <span>Paper preview</span>
            </div>
          </div>

          {paperDetection && (
            <div
              className={`paper-guide ${paperLockEnabled ? 'active' : ''}`}
              aria-hidden="true"
              style={{
                left: `${paperDetection.centerX}px`,
                top: `${paperDetection.centerY}px`,
                width: `${paperDetection.width}px`,
                height: `${paperDetection.height}px`,
                transform: `translate(-50%, -50%) rotate(${paperDetection.rotation}deg)`,
              }}
            />
          )}

          <div
            ref={overlayRef}
            className={`overlay-layer ${transform.locked || paperLockEnabled ? 'locked' : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onLostPointerCapture={onPointerUp}
            style={{
              transform: `translate(calc(-50% + ${transform.x}px), calc(-50% + ${transform.y}px)) rotate(${transform.rotation}deg) scale(${transform.scale})`,
              opacity: paperLost ? 0 : transform.opacity,
            }}
          >
            <img className={transform.outline ? 'outline-filter' : ''} src={overlaySrc} alt="Tracing overlay" draggable={false} />
          </div>

          <div className="stage-badge">
            <span aria-hidden="true">{transform.locked || paperLockEnabled ? <LockIcon /> : <MoveIcon />}</span>
            <span>{paperLost && !paperTrackingPaused ? 'Paper lost — hold still or realign' : paperTrackingPaused ? 'Paper lock paused — retry camera' : paperLockEnabled ? 'Paper lock on — follows sheet' : transform.locked ? 'Locked — trace now' : 'Drag picture to move'}</span>
          </div>

          {paperLost && !paperTrackingPaused && <div className="paper-recovery" role="status"><strong>Paper lost — hold still or realign</strong><button type="button" onClick={onFindPaper}>Find paper again</button>{!childTraceMode && <button type="button" onClick={onTogglePaperLock}>Align manually</button>}</div>}
          {cameraStatus !== 'ready' && (
            <div className="camera-help">
              <strong>{cameraStatus === 'starting' ? 'Starting camera' : 'Demo mode'}</strong>
              <span>{cameraError || 'Use HTTPS on a phone or iPad to test the real camera.'}</span>
              <button type="button" onClick={onRetryCamera}>Retry camera</button>
            </div>
          )}
        </div>

        <aside className={`controls-panel ${controlsExpanded ? 'expanded' : 'collapsed'}`} aria-label="Tracing controls">
          <div className="mobile-control-bar">
            <button className="sheet-toggle" type="button" aria-expanded={controlsExpanded} onClick={() => setControlsExpanded((current) => !current)}>
              <span>{controlsExpanded ? 'Hide controls' : 'Adjust drawing'}</span>
              <small>{paperTrackingPaused ? 'Paper lock paused' : paperLockEnabled ? 'Paper lock active' : transform.locked ? 'Locked' : 'Setup mode'}</small>
            </button>
            <button className={transform.locked || paperLockEnabled ? 'mini-lock active' : 'mini-lock'} type="button" aria-pressed={transform.locked || paperLockEnabled} onClick={toggleLockOrTracking}>
              {paperLockEnabled ? 'Stop track' : transform.locked ? 'Unlock' : 'Lock'}
            </button>
          </div>

          <p className="sr-only" aria-live="polite">{paperDetectionMessage}</p>

          <div className="controls-body">
            <div className="control-card setup-control">
              <span>Step 1</span>
              <strong>Prop your device above the paper.</strong>
              <small>Use a gooseneck holder, overhead stand, tripod arm, document camera stand, or a sturdy box/books setup.</small>
              <p>Safety: make sure the phone or tablet cannot fall onto the child or paper.</p>
              <div className="setup-inline-actions">
                <button type="button" onClick={() => setSetupOpen(true)}>Open setup coach</button>
                <button type="button" disabled={paperLost} onClick={startChildTraceMode}>Start child trace</button>
              </div>
            </div>

            <div className={`control-card paper-control ${paperLockEnabled ? 'active' : ''}`}>
              <span>Beta</span>
              <strong>Find the paper automatically.</strong>
              <small>TraceBuddy looks for the largest bright sheet and can keep the drawing centered on it as the camera view shifts.</small>
              <div className="paper-actions">
                <button type="button" onClick={onFindPaper} disabled={cameraStatus !== 'ready' || (transform.locked && !paperLockEnabled)}>Find paper</button>
                <button type="button" className={paperLockEnabled ? 'active' : ''} aria-pressed={paperLockEnabled} onClick={onTogglePaperLock} disabled={!paperLockEnabled && (cameraStatus !== 'ready' || transform.locked)}>
                  {paperLockEnabled ? 'Stop paper lock' : 'Track paper'}
                </button>
              </div>
              <p className={`paper-status ${paperDetectionStatus}`}>{paperDetectionMessage}</p>
            </div>

            {hasUploadedImage && (
              <div className={`control-card upload-cleanup-control ${uploadCleanupMode !== 'original' ? 'active' : ''}`}>
                <span>Upload beta</span>
                <strong>Clean the uploaded image.</strong>
                <small>Remove simple backgrounds or turn a photo into transparent tracing lines. Everything stays in this browser.</small>
                <div className="cleanup-mode-grid" role="group" aria-label="Uploaded image cleanup mode">
                  {cleanupModes.map((cleanupMode) => (
                    <button key={cleanupMode.mode} type="button" className={uploadCleanupMode === cleanupMode.mode ? 'active' : ''} aria-pressed={uploadCleanupMode === cleanupMode.mode} onClick={() => onCleanupModeChange(cleanupMode.mode)}>
                      <strong>{cleanupMode.label}</strong>
                      <small>{cleanupMode.description}</small>
                    </button>
                  ))}
                </div>

                {uploadCleanupMode === 'background' && (
                  <label className="cleanup-slider">
                    <span>
                      <strong>Background sensitivity</strong>
                      <small>{Math.round(backgroundTolerance)}%</small>
                    </span>
                    <input type="range" value={backgroundTolerance} min={10} max={90} step={1} aria-valuetext={`${Math.round(backgroundTolerance)}%`} onChange={(event) => onBackgroundToleranceChange(Number(event.target.value))} />
                  </label>
                )}

                {uploadCleanupMode === 'outline' && (
                  <label className="cleanup-slider">
                    <span>
                      <strong>Line detail</strong>
                      <small>{Math.round(outlineDetail)}%</small>
                    </span>
                    <input type="range" value={outlineDetail} min={20} max={95} step={1} aria-valuetext={`${Math.round(outlineDetail)}%`} onChange={(event) => onOutlineDetailChange(Number(event.target.value))} />
                  </label>
                )}

                <p className={`cleanup-status ${uploadCleanupStatus}`} aria-live="polite">{uploadCleanupMessage}</p>
              </div>
            )}

            <div className="quick-controls" aria-label="Quick tracing adjustments">
              <div className="quick-row page-preset-row">
                <span>Page</span>
                <div className="preset-buttons">
                  <button type="button" onClick={() => applyPagePreset('portrait')} disabled={manualTransformDisabled}>Portrait</button>
                  <button type="button" onClick={() => applyPagePreset('landscape')} disabled={manualTransformDisabled}>Landscape</button>
                </div>
              </div>
              <div className="quick-row">
                <span>Size</span>
                <div className="stepper-buttons">
                  <button type="button" onClick={() => adjustScale(-0.08)} disabled={manualTransformDisabled}>Smaller</button>
                  <button type="button" onClick={() => adjustScale(0.08)} disabled={manualTransformDisabled}>Bigger</button>
                </div>
              </div>
              <div className="quick-row">
                <span>Rotate</span>
                <div className="stepper-buttons">
                  <button type="button" onClick={() => adjustRotation(-5)} disabled={manualTransformDisabled}>-5°</button>
                  <button type="button" onClick={() => adjustRotation(5)} disabled={manualTransformDisabled}>+5°</button>
                </div>
              </div>
              <div className="quick-row opacity-row">
                <span>Opacity</span>
                <div className="preset-buttons">
                  {[0.35, 0.5, 0.7, 0.9].map((opacity) => (
                    <button key={opacity} className={Math.abs(transform.opacity - opacity) < 0.02 ? 'active' : ''} type="button" onClick={() => updateTransform({ opacity })}>
                      {Math.round(opacity * 100)}%
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <Slider label="Opacity" value={transform.opacity} min={0.15} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(value) => updateTransform({ opacity: value })} />
            <Slider label="Size" value={transform.scale} min={0.35} max={2.2} step={0.01} disabled={manualTransformDisabled} format={(v) => `${Math.round(v * 100)}%`} onChange={(value) => updateTransform({ scale: value })} />
            <Slider label="Rotate" value={transform.rotation} min={-180} max={180} step={1} disabled={manualTransformDisabled} format={(v) => `${Math.round(v)}°`} onChange={(value) => updateTransform({ rotation: value })} />

            <div className="toggle-grid">
              <button className={transform.locked || paperLockEnabled ? 'toggle active' : 'toggle'} type="button" aria-pressed={transform.locked || paperLockEnabled} onClick={toggleLockOrTracking}>
                {paperLockEnabled ? 'Stop tracking' : transform.locked ? 'Unlock' : 'Lock'}
                <small>{paperLockEnabled ? 'Paper lock' : transform.locked ? 'Move again' : 'Trace safely'}</small>
              </button>
              <button className={transform.outline ? 'toggle active' : 'toggle'} type="button" aria-pressed={transform.outline} onClick={() => updateTransform((current) => ({ outline: !current.outline }))}>
                Outline
                <small>High contrast</small>
              </button>
            </div>

            <div className="nudge-grid" aria-label="Nudge overlay position">
              <button type="button" aria-label="Move overlay up" disabled={manualTransformDisabled} onClick={() => updateTransform((current) => ({ y: current.y - 10 }))}><ArrowIcon direction="up" /></button>
              <button type="button" aria-label="Move overlay left" disabled={manualTransformDisabled} onClick={() => updateTransform((current) => ({ x: current.x - 10 }))}><ArrowIcon direction="left" /></button>
              <button type="button" aria-label="Move overlay right" disabled={manualTransformDisabled} onClick={() => updateTransform((current) => ({ x: current.x + 10 }))}><ArrowIcon direction="right" /></button>
              <button type="button" aria-label="Move overlay down" disabled={manualTransformDisabled} onClick={() => updateTransform((current) => ({ y: current.y + 10 }))}><ArrowIcon direction="down" /></button>
            </div>

            <button className="reset-button" type="button" disabled={manualTransformDisabled} onClick={onReset}>Reset overlay</button>
            <div className="alignment-memory">
              <strong>Use this setup again</strong>
              <small>Save the current size, position, rotation, and opacity on this device.</small>
              <div>
                <button type="button" onClick={onSaveAlignment}>Save alignment</button>
                <button type="button" disabled={!savedAlignment || manualTransformDisabled} onClick={onRestoreAlignment}>Resume saved</button>
              </div>
            </div>
            <p className="privacy-note">Privacy: paper detection runs locally in this browser and does not upload photos or camera video anywhere.</p>
          </div>
        </aside>
      </div>
    </section>
  )
}

function PreviousWorkDocument({ session }: { session: SavedPracticeSession }) {
  const fallbackGuide = session.source.uploadedImage?.processedSrc ?? drawingImageSrc(drawingFromPracticeSource(session.source))
  const [loadedGuide, setLoadedGuide] = useState({ source: session.source, src: fallbackGuide })
  const guide = loadedGuide.source === session.source ? loadedGuide.src : fallbackGuide
  if (loadedGuide.source !== session.source) setLoadedGuide({ source: session.source, src: fallbackGuide })
  useEffect(() => {
    let cancelled = false
    const imageId = session.source.uploadedImage?.imageId
    if (session.source.kind === 'upload' && imageId) {
      void loadUploadedImageRecord(imageId).then((image) => {
        if (!cancelled && image) setLoadedGuide({ source: session.source, src: image.processedSrc })
      }).catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [fallbackGuide, session.source])
  const recovered = session.document ? session : { ...session, ...recoverLegacyDocument(session.strokes, 1000, 1000) }
  return <PracticeDocument size={recovered.document!} strokes={recovered.strokes} guide={guide} guideOpacity={session.guideOpacity} guideOnTop={session.guideOnTop} stamp={session.stamp} />
}

function PracticeScreen({
  pictureName,
  pictureTheme,
  overlaySrc,
  selectedDrawing,
  uploadedImage,
  uploadedImageSaveFailed,
  initialSession, activityId, onActivity, onMyDrawings,
  onSessionSaved,
  onSessionDeleted,
  onSaveHandlerChange,
  onEnsureUploadedImageSaved,
  onPicker,
  onCameraTrace,
  onUpload,
}: {
  pictureName: string
  pictureTheme: string
  overlaySrc: string
  selectedDrawing: Drawing
  uploadedImage: UploadedImageState | null
  uploadedImageSaveFailed: boolean
  activityId?: string
  onMyDrawings: () => void
  onActivity: () => void
  initialSession: SavedPracticeSession | null
  onSessionSaved: (session: SavedPracticeSession) => void
  onSessionDeleted: (sessionId: string) => void
  onSaveHandlerChange: (handler: (() => Promise<boolean>) | null) => void
  onEnsureUploadedImageSaved: (image: UploadedImageState, force?: boolean) => Promise<void>
  onPicker: () => void
  onCameraTrace: () => void
  onUpload: (input: HTMLInputElement) => void
}) {
  const [keepsakeOpen, setKeepsakeOpen] = useState(false)
  const [keepsakeDate, setKeepsakeDate] = useState('')
  const [stamp, setStamp] = useState<KeepsakeStamp | undefined>(initialSession?.stamp)
  const stampRef = useRef(stamp)
  const doneRef = useRef<HTMLButtonElement | null>(null)
  const [finishing, setFinishing] = useState(false)
  const [sessionReady, setSessionReady] = useState(false)
  const [documentSize, setDocumentSize] = useState(initialSession?.document ?? defaultDocument)
  const documentSizeRef = useRef(documentSize)
  const documentRef = useRef<SVGSVGElement | null>(null)
  const drawingPointerRef = useRef<{ id: number; type: string } | null>(null)
  const penPresentRef = useRef(false)
  const [strokes, setStrokes] = useState<PracticeStroke[]>(initialSession?.strokes ?? [])
  const [activePath, setActivePath] = useState('')
  const [activeStrokeRender, setActiveStrokeRender] = useState<PracticeStroke | null>(null)
  const [sessionTitle, setSessionTitle] = useState(initialSession?.title ?? makePracticeSessionTitle(makePracticeSource(selectedDrawing, uploadedImage)))
  const [guideOpacity, setGuideOpacity] = useState(initialSession?.guideOpacity ?? 0.26)
  const [markerColor, setMarkerColor] = useState<string>(initialSession?.markerColor ?? markerColors[0])
  const [markerWidth, setMarkerWidth] = useState(initialSession?.markerWidth ?? 12)
  const [brushToolId, setBrushToolId] = useState<BrushToolId>(initialSession?.brushToolId ?? 'marker')
  const [guideOnTop, setGuideOnTop] = useState(initialSession?.guideOnTop ?? true)
  const [toolSheet, setToolSheet] = useState<'color' | 'brush' | null>(null)
  const toolDialogRef = useRef<HTMLDialogElement | null>(null)
  const [saveStatus, setSaveStatus] = useState<LocalSaveStatus>('saved')
  const visibleSaveStatus: LocalSaveStatus = uploadedImageSaveFailed ? 'error' : saveStatus
  const [viewportLocked, setViewportLocked] = useState(true)
  const [viewport, setViewport] = useState<PracticeViewport>(defaultPracticeViewport)
  const [moreToolsOpen, setMoreToolsOpen] = useState(false)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<PracticeViewport>(defaultPracticeViewport)
  const activePathRef = useRef('')
  const activePointsRef = useRef<PracticePoint[]>([])
  const activePointCountRef = useRef(0)
  const activePathFrameRef = useRef<number | null>(null)
  const autosaveReadyRef = useRef(false)
  const autosaveTimeoutRef = useRef<number | null>(null)
  const lastSavedSignatureRef = useRef('')
  const saveGenerationRef = useRef(0)
  const saveRequestRef = useRef(0)
  const latestSaveRef = useRef<Promise<SaveOutcome> | null>(null)
  const preserveEmptyDraftRef = useRef(false)
  const commitQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const strokesRef = useRef(strokes)
  const journalKeyRef = useRef(`${pendingPracticePrefix}${createPracticeSessionId()}`)
  const clearGenerationRef = useRef(workGeneration())
  const revisionRef = useRef<number | null>(initialSession ? initialSession.revision ?? 0 : null)
  const writeIdRef = useRef<string | undefined>(initialSession?.writeId)
  // writeIds of this editor's own saves of the current drawing, including one still
  // in flight: its record can be in localStorage before revisionRef catches up (#143).
  const ownWriteIdsRef = useRef(new Set<string>())
  // No generation key existed when this drawing started (see generationAdoptedEvent).
  // Disarmed for good once the editor has strokes, a stamp or a photo (#144, GR-1).
  const generationAdoptableRef = useRef(readLocalValue(clearGenerationKey) === null)
  // Bumped whenever the editor moves to another drawing (load, Clear all, Save a
  // copy): a save of the previous drawing that lands later must not touch it (C2-3).
  const editorEpochRef = useRef(0)
  // Saves queued or running. While one is, the last completed save does not show
  // what storage will hold, so a canvas equal to it still needs saving (C2-2).
  const savesInFlightRef = useRef(0)
  // The newest queued write and the request allowed to commit under the lock. A
  // newer request for exactly the same drawing state joins that write instead of
  // writing it a second time, and keeps it committable (#144, GR-3).
  const pendingCommitRef = useRef<{ requestId: number; key: string; epoch: number; generation: number; commit: Promise<SavedPracticeSession | null> } | null>(null)
  const committableRequestRef = useRef(0)
  // Snapshot order, so a finished save removes only a journal it covers.
  const snapshotSeqRef = useRef(0)
  const journalSeqRef = useRef<number | null>(null)
  // A committed save whose active-drawing key or gallery update did not happen yet:
  // an unchanged Retry finishes that instead of taking the "already saved" shortcut
  // (#144, C3-5).
  const unpublishedRef = useRef<SavedPracticeSession | null>(null)
  // Bumped when a stroke ends without adding one (discarded), so the autosave the
  // stroke held back still runs (see the autosave effect).
  const [autosaveNudge, setAutosaveNudge] = useState(0)
  // Save a copy: the copy's title until it saves, and a one-time forced image write.
  const pendingCopyTitleRef = useRef<string | null>(null)
  const forceImageWriteRef = useRef(false)
  const saveStatusRef = useRef<HTMLElement | null>(null)
  const conflictRef = useRef(false)
  const sessionIdRef = useRef(initialSession?.sessionId ?? createPracticeSessionId())
  const sessionUpdatedAtRef = useRef(initialSession?.updatedAt ?? new Date().toISOString())
  const sessionCreatedAtRef = useRef(initialSession?.createdAt ?? new Date().toISOString())
  const persistedSessionRef = useRef(Boolean(initialSession))
  const activeStrokeStyleRef = useRef<PracticeStroke>({ path: '', color: markerColor, width: markerWidth, opacity: 0.9, mode: 'draw' })
  const lastPointRef = useRef<PracticePoint | null>(null)
  const drawingRef = useRef(false)
  const activePointersRef = useRef(new Map<number, PracticePoint>())
  const viewportGestureRef = useRef<
    | { mode: 'pan'; pointerId: number; startPoint: PracticePoint; startViewport: PracticeViewport }
    | { mode: 'pinch'; startDistance: number; startCenter: PracticePoint; startViewport: PracticeViewport }
    | null
  >(null)

  const brushTool = useMemo(() => brushTools.find((tool) => tool.id === brushToolId) ?? brushTools[1], [brushToolId])
  const activeStrokeWidth = (markerWidth * brushTool.widthMultiplier) / Math.max(viewport.scale, 1)
  const practiceSource = useMemo(() => makePracticeSource(selectedDrawing, uploadedImage), [selectedDrawing, uploadedImage])
  const sourceResetKey = JSON.stringify({
    sessionId: initialSession?.sessionId ?? 'fresh',
    kind: practiceSource.kind,
    drawingId: practiceSource.drawingId,
    drawingName: practiceSource.drawingName,
    drawingTheme: practiceSource.drawingTheme,
    imageId: practiceSource.uploadedImage?.imageId ?? '',
  })
  const practiceSourceRef = useRef(practiceSource)
  useEffect(() => {
    practiceSourceRef.current = practiceSource
  }, [practiceSource])

  useEffect(() => {
    viewportRef.current = viewport
  }, [viewport])

  useEffect(() => {
    let cancelled = false
    autosaveReadyRef.current = false
    saveGenerationRef.current += 1
    saveRequestRef.current += 1
    if (autosaveTimeoutRef.current !== null) {
      window.clearTimeout(autosaveTimeoutRef.current)
      autosaveTimeoutRef.current = null
    }

    async function resetPracticeSession() {
      await Promise.resolve()
      if (cancelled) return
      editorEpochRef.current += 1

      activePathRef.current = ''
      activePointsRef.current = []
      activePointCountRef.current = 0
      lastPointRef.current = null
      drawingRef.current = false
      setActivePath('')
      setActiveStrokeRender(null)
      const canvasWidth = canvasRef.current?.clientWidth ?? 1000
      const oldHeight = window.innerWidth <= 720 ? Math.min(window.innerHeight * 0.74, 720) : Math.max(620, Math.min(window.innerHeight - 290, 900))
      const recovered = initialSession && !initialSession.document
        ? recoverLegacyDocument(initialSession.strokes, canvasWidth, oldHeight) : null
      const nextDocument = initialSession?.document ?? recovered?.document ?? defaultDocument
      documentSizeRef.current = nextDocument
      setDocumentSize(nextDocument)
      const nextStrokes = recovered?.strokes ?? initialSession?.strokes ?? []
      const nextGuideOpacity = initialSession?.guideOpacity ?? 0.26
      const nextGuideOnTop = initialSession?.guideOnTop ?? true
      const nextMarkerColor = initialSession?.markerColor ?? markerColors[0]
      const nextMarkerWidth = initialSession?.markerWidth ?? 12
      const nextBrushToolId = initialSession?.brushToolId ?? 'marker'
      const resetPracticeSource = practiceSourceRef.current

      const nextSessionId = initialSession?.sessionId ?? createPracticeSessionId()
      const nextCreatedAt = initialSession?.createdAt ?? new Date().toISOString()
      strokesRef.current = nextStrokes
      sessionIdRef.current = nextSessionId
      sessionCreatedAtRef.current = nextCreatedAt
      sessionUpdatedAtRef.current = initialSession?.updatedAt ?? nextCreatedAt
      persistedSessionRef.current = Boolean(initialSession)
      preserveEmptyDraftRef.current = false
      revisionRef.current = initialSession ? initialSession.revision ?? 0 : null
      writeIdRef.current = initialSession?.writeId
      ownWriteIdsRef.current = new Set()
      journalSeqRef.current = null
      unpublishedRef.current = null
      pendingCopyTitleRef.current = null
      forceImageWriteRef.current = false
      clearGenerationRef.current = workGeneration()
      generationAdoptableRef.current = readLocalValue(clearGenerationKey) === null
      conflictRef.current = false
      setStrokes(nextStrokes)
      setSessionTitle(initialSession?.title ?? makePracticeSessionTitle(resetPracticeSource))
      stampRef.current = initialSession?.stamp
      setStamp(initialSession?.stamp)
      setGuideOpacity(nextGuideOpacity)
      setGuideOnTop(nextGuideOnTop)
      setMarkerColor(nextMarkerColor)
      setMarkerWidth(nextMarkerWidth)
      setBrushToolId(nextBrushToolId)
      setSaveStatus('saved')
      lastSavedSignatureRef.current = initialSession ? makePracticeSaveSignature(initialSession) : ''
      autosaveReadyRef.current = true
      setSessionReady(true)
    }

    void resetPracticeSession()

    return () => {
      cancelled = true
    }
  }, [initialSession, sourceResetKey])

  const editorHasWork = useCallback(() => strokesRef.current.length > 0 || drawingRef.current || Boolean(stampRef.current) || practiceSourceRef.current.kind === 'upload', [])
  // A drawing with work is never adopted into a new generation (GR-1), even if the
  // work is undone later: it was started before this tab learned of the Clear.
  useEffect(() => {
    if (strokes.length > 0 || stamp || practiceSource.kind === 'upload') generationAdoptableRef.current = false
  }, [practiceSource.kind, stamp, strokes.length])

  useEffect(() => {
    // Another tab saved, deleted or cleared this drawing: stop saving here and show
    // the conflict. The writeId comparison also catches a save at the same revision;
    // this editor's own writes, even one whose save has not returned, are not foreign.
    const check = () => {
      if (workGeneration() !== clearGenerationRef.current || editorBase(sessionIdRef.current, { revision: revisionRef.current, writeId: writeIdRef.current, own: ownWriteIdsRef.current }) === undefined) {
        conflictRef.current = true
        saveGenerationRef.current += 1
        if (autosaveTimeoutRef.current !== null) { window.clearTimeout(autosaveTimeoutRef.current); autosaveTimeoutRef.current = null }
        setSaveStatus('conflict')
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === clearGenerationKey || event.key === previousWorkSessionKey(sessionIdRef.current) || event.key === null) check()
    }
    // This tab itself finished a Clear all whose generation key it could not see
    // (lost, or not yet copied here). Only the page's first load may move the editor
    // to the new generation, and only while it is still empty: strokes drawn before
    // this tab learned of the Clear are pre-Clear work, which must show the conflict
    // rather than save as new (#144, GR-1). Anything saved before belongs to the
    // cleared generation either way.
    const onAdopted = (event: Event) => {
      const { from, to, missingKey, startup } = (event as CustomEvent<{ from: string; to: string; missingKey: boolean; startup: boolean }>).detail
      if (editorHasWork()) generationAdoptableRef.current = false
      if (startup && missingKey && from === clearGenerationRef.current && generationAdoptableRef.current && revisionRef.current === null && !persistedSessionRef.current) clearGenerationRef.current = to
      else check()
    }
    // This tab wrote or removed the drawing's record while settling another tab's
    // stopped save or Delete; no storage event reports that here (C2-5).
    const onReplayed = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail.sessionId === sessionIdRef.current) check()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('focus', check)
    window.addEventListener(generationAdoptedEvent, onAdopted)
    window.addEventListener(recordReplayedEvent, onReplayed)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('focus', check)
      window.removeEventListener(generationAdoptedEvent, onAdopted)
      window.removeEventListener(recordReplayedEvent, onReplayed)
    }
  }, [editorHasWork])

  const materializeActiveStroke = useCallback((): PracticeStroke | null => {
    if (!drawingRef.current) return null
    const { color, width, opacity, mode, dasharray } = activeStrokeStyleRef.current
    const simplifiedPoints = simplifyPracticePoints(activePointsRef.current, clamp(width * 0.18, 1.25, 5))
    let path = pointsToSvgPath(simplifiedPoints)
    if (path && simplifiedPoints.length === 1) path = `${path} l 0.1 0`
    return path ? { path, color, width, opacity, mode, dasharray } : null
  }, [])

  const savePracticeSessionNow = useCallback((skipUploadedImageFlush = false, finishEmpty = false) => {
    const generation = saveGenerationRef.current
    // A replacement autosave must retain an explicitly finished empty page too.
    if (finishEmpty) preserveEmptyDraftRef.current = true
    const epoch = editorEpochRef.current
    // Make a committed save the active drawing and show it in the gallery. Throws if
    // the active-drawing key cannot be written; the save stays unpublished then.
    const publishSaved = (committed: SavedPracticeSession) => {
      window.localStorage.setItem(activePracticeKey, committed.sessionId)
      if (unpublishedRef.current === committed) unpublishedRef.current = null
      sessionUpdatedAtRef.current = committed.updatedAt
      onSessionSaved(committed)
    }
    const save = async (): Promise<SaveOutcome> => {
      if (conflictRef.current) return 'failed'
      if (!autosaveReadyRef.current) return 'failed'
      const requestId = saveRequestRef.current + 1
      saveRequestRef.current = requestId
      if (uploadedImage && !skipUploadedImageFlush) {
        setSaveStatus('saving')
        try {
          await onEnsureUploadedImageSaved(uploadedImage, forceImageWriteRef.current)
          forceImageWriteRef.current = false
        } catch {
          if (generation === saveGenerationRef.current && requestId === saveRequestRef.current) setSaveStatus('error')
          return 'failed'
        }
        if (generation !== saveGenerationRef.current || requestId !== saveRequestRef.current) return 'superseded'
      }
      const activeStroke = materializeActiveStroke()
      const snapshotStrokes = activeStroke ? [...strokesRef.current, activeStroke] : strokesRef.current
      snapshotSeqRef.current += 1
      const snapshotSeq = snapshotSeqRef.current
      const copyTitle = pendingCopyTitleRef.current

      const now = new Date().toISOString()
      const nextSessionId = sessionIdRef.current
      const savedSession: SavedPracticeSession = {
        version: 2,
        document: documentSizeRef.current,
        sessionId: nextSessionId,
        title: copyTitle ?? sessionTitle,
        activityId,
        stamp: stampRef.current,
        source: practiceSource,
        createdAt: sessionCreatedAtRef.current,
        updatedAt: now,
        strokes: snapshotStrokes,
        guideOpacity,
        guideOnTop,
        markerColor,
        markerWidth,
        brushToolId,
      }

      // The two shortcuts below hold only while no save is queued or running: an
      // older save still in flight (Undo after its fence step) can land, or be
      // finished by the next tab, after this one, so the canvas must be saved and
      // journaled again (#144, C2-2). Without one in flight, the canvas is what
      // storage holds, and a journal of a later, unsaved state (Undo back to the
      // saved drawing) must not bring that state back on reload (GR-6).
      // Saved shows only for the newest request, with no autosave waiting and no
      // stroke in progress: otherwise the screen holds more than storage does
      // (#144, GR3-1). An older request leaves the status to the newer one, which
      // may have failed with Retry (GR3-3).
      const showSaved = () => { if (requestId === saveRequestRef.current && autosaveTimeoutRef.current === null && !drawingRef.current) setSaveStatus('saved') }
      const settledOnScreen = () => {
        if (journalSeqRef.current !== null) {
          try { window.localStorage.removeItem(journalKeyRef.current) } catch { /* Recovery drops a journal it finds already saved. */ }
          journalSeqRef.current = null
        }
        showSaved()
      }
      const saving = savesInFlightRef.current > 0
      // New empty drafts do not belong in Previous Work. Persisted sessions still
      // save an empty snapshot after Undo/Clear so old ink cannot reappear.
      if (!saving && !preserveEmptyDraftRef.current && snapshotStrokes.length === 0 && !stampRef.current && !persistedSessionRef.current) {
        settledOnScreen()
        return 'empty'
      }
      const nextSignature = makePracticeSaveSignature(savedSession)
      if (!saving && nextSignature === lastSavedSignatureRef.current) {
        const unpublished = unpublishedRef.current
        if (unpublished) {
          try { publishSaved(unpublished) } catch {
            if (generation === saveGenerationRef.current && requestId === saveRequestRef.current) setSaveStatus('error')
            return 'failed'
          }
        }
        settledOnScreen()
        return 'committed'
      }

      const editorGeneration = clearGenerationRef.current
      // pagehide cannot await a queued Web Lock. A tab-private journal is written
      // synchronously before this async function yields. Recovery checks both
      // generation and base under the lock; it never merges stale ink. The base is
      // the stored record if it is this editor's: one it loaded or saved, or an own
      // write still finishing. Its own writeIds travel along, since a write still
      // in flight may land (or be finished by the next tab) after this journal.
      if (skipUploadedImageFlush) {
        try {
          const base = editorBase(nextSessionId, { revision: revisionRef.current, writeId: writeIdRef.current, own: ownWriteIdsRef.current })
          if (workGeneration() !== editorGeneration || base === undefined) throw new StaleDrawingError()
          window.localStorage.setItem(journalKeyRef.current, JSON.stringify({ session: savedSession, revision: base?.revision ?? null, writeId: base?.writeId, ownWriteIds: [...ownWriteIdsRef.current], generation: editorGeneration }))
          journalSeqRef.current = snapshotSeq
        } catch (error) {
          if (error instanceof StaleDrawingError) { conflictRef.current = true; setSaveStatus('conflict') }
          else setSaveStatus('error')
          return 'failed'
        }
      }

      try {
        if (generation !== saveGenerationRef.current || requestId !== saveRequestRef.current) return 'superseded'
        setSaveStatus('saving')
        const key = JSON.stringify([nextSignature, savedSession.title, savedSession.activityId ?? null, savedSession.document])
        const queued = pendingCommitRef.current
        let commit: Promise<SavedPracticeSession | null>
        if (queued && queued.key === key && queued.epoch === epoch && queued.generation === generation) {
          // This exact state is already queued or being written: wait for that write.
          committableRequestRef.current = queued.requestId
          commit = queued.commit
        } else {
          committableRequestRef.current = requestId
          savesInFlightRef.current += 1
          commit = commitQueueRef.current.catch(() => undefined).then(async () => {
            const writeId = createWriteId()
            // Known as this editor's before it can appear in localStorage.
            ownWriteIdsRef.current.add(writeId)
            const photo = uploadedImage && savedSession.source.uploadedImage?.imageId === uploadedImage.imageId ? uploadedImage : null
            const committed = await savePreviousWorkSession(savedSession, { revision: revisionRef.current, writeId: writeIdRef.current, own: ownWriteIdsRef.current }, clearGenerationRef.current, () => !conflictRef.current && generation === saveGenerationRef.current && requestId === committableRequestRef.current, writeId, photo)
            // Updated here, in the step that ends "in flight", so a request made right
            // after sees this state as saved rather than writing it again.
            if (committed && epoch === editorEpochRef.current) {
              revisionRef.current = committed.revision; writeIdRef.current = committed.writeId; clearGenerationRef.current = committed.clearGeneration ?? clearGenerationRef.current
              persistedSessionRef.current = true
              lastSavedSignatureRef.current = nextSignature
              unpublishedRef.current = committed
            }
            return committed
          }).finally(() => { savesInFlightRef.current -= 1 })
          const entry = { requestId, key, epoch, generation, commit }
          pendingCommitRef.current = entry
          const settledCommit = () => { if (pendingCommitRef.current === entry) pendingCommitRef.current = null }
          commit.then(settledCommit, settledCommit)
          commitQueueRef.current = commit
        }
        const committed = await commit
        // The editor moved to another drawing meanwhile (Clear all, Save a copy):
        // this save belongs to the old one and must not mark the new one saved.
        if (epoch !== editorEpochRef.current) return 'superseded'
        if (!committed) return generation === saveGenerationRef.current && requestId !== saveRequestRef.current ? 'superseded' : 'failed'
        // Remove the journal only if this save covers it: a journal written after
        // this snapshot (pagehide while this save was waiting) holds newer strokes.
        if (journalSeqRef.current !== null && journalSeqRef.current <= snapshotSeq) {
          window.localStorage.removeItem(journalKeyRef.current)
          journalSeqRef.current = null
        }
        persistedSessionRef.current = true
        lastSavedSignatureRef.current = nextSignature
        if (copyTitle !== null && pendingCopyTitleRef.current === copyTitle) { pendingCopyTitleRef.current = null; setSessionTitle(copyTitle) }
        publishSaved(unpublishedRef.current?.sessionId === committed.sessionId ? unpublishedRef.current : committed)
        // Another tab may have written after this save released the lock; its
        // conflict notice must stay up rather than be replaced by Saved. A newer
        // save of this drawing reports for itself (GR-7, GR3-3).
        if (conflictRef.current) setSaveStatus('conflict')
        else showSaved()
        return 'committed'
      } catch (error) {
        // A save of the drawing the editor left (Save a copy, Clear all) does not
        // put the new drawing into conflict (#144, C3-6).
        if (error instanceof StaleDrawingError) {
          if (epoch === editorEpochRef.current) { conflictRef.current = true; setSaveStatus('conflict') }
          return 'failed'
        }
        if (generation === saveGenerationRef.current && requestId === saveRequestRef.current) setSaveStatus('error')
        return 'failed'
      }
    }
    const pending = save()
    latestSaveRef.current = pending
    return settleCurrentSave(pending, () => latestSaveRef.current, () => generation === saveGenerationRef.current && !conflictRef.current)
      .then((result) => result === 'committed' || (result === 'empty' && !finishEmpty))
  }, [activityId, brushToolId, guideOnTop, guideOpacity, markerColor, markerWidth, materializeActiveStroke, onEnsureUploadedImageSaved, onSessionSaved, practiceSource, sessionTitle, uploadedImage])

  useEffect(() => {
    if (!autosaveReadyRef.current || !sessionReady || conflictRef.current) return
    setSaveStatus('saving')
    let timeout = 0
    const arm = () => {
      timeout = window.setTimeout(() => {
        // Never autosave half a stroke (#144, GR3-1): wait for it to end. Its end
        // re-runs this effect as well; this only covers a stroke that adds nothing.
        if (drawingRef.current) { arm(); return }
        if (autosaveTimeoutRef.current === timeout) autosaveTimeoutRef.current = null
        void savePracticeSessionNow()
      }, practiceAutosaveDelayMs)
      autosaveTimeoutRef.current = timeout
    }
    arm()

    return () => {
      window.clearTimeout(timeout)
      if (autosaveTimeoutRef.current === timeout) autosaveTimeoutRef.current = null
    }
  }, [autosaveNudge, savePracticeSessionNow, sessionReady, sourceResetKey, strokes.length])

  useEffect(() => {
    const flushPendingSave = () => { void savePracticeSessionNow(true) }
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') void savePracticeSessionNow() }
    window.addEventListener('pagehide', flushPendingSave)
    window.addEventListener('beforeunload', flushPendingSave)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => { window.removeEventListener('pagehide', flushPendingSave); window.removeEventListener('beforeunload', flushPendingSave); document.removeEventListener('visibilitychange', onVisibilityChange) }
  }, [savePracticeSessionNow])

  useEffect(() => {
    onSaveHandlerChange(savePracticeSessionNow)
    return () => onSaveHandlerChange(null)
  }, [onSaveHandlerChange, savePracticeSessionNow])

  function leavePractice(action: () => void) {
    if (modeFromLocation() !== 'practice') return
    void savePracticeSessionNow().then((saved) => {
      if (modeFromLocation() !== 'practice') return
      if (saved || window.confirm('TraceBuddy could not save the latest changes in this browser. Leave this drawing without saving them?')) action()
    })
  }

  const scheduleActivePathUpdate = useCallback(() => {
    if (activePathFrameRef.current !== null) return

    activePathFrameRef.current = window.requestAnimationFrame(() => {
      activePathFrameRef.current = null
      setActivePath(activePathRef.current)
    })
  }, [])

  const cancelActivePathUpdate = useCallback(() => {
    if (activePathFrameRef.current === null) return
    window.cancelAnimationFrame(activePathFrameRef.current)
    activePathFrameRef.current = null
  }, [])

  useEffect(() => () => cancelActivePathUpdate(), [cancelActivePathUpdate])

  const clampPracticeViewport = useCallback((next: PracticeViewport) => {
    const canvas = canvasRef.current
    const scale = clamp(next.scale, 1, 5)
    if (!canvas) return { x: 0, y: 0, scale }

    const rect = canvas.getBoundingClientRect()
    const extraX = Math.max(0, (scale - 1) * rect.width)
    const extraY = Math.max(0, (scale - 1) * rect.height)
    const overscroll = 120

    return {
      x: clamp(next.x, -extraX - overscroll, overscroll),
      y: clamp(next.y, -extraY - overscroll, overscroll),
      scale,
    }
  }, [])

  const updatePracticeViewport = useCallback((update: PracticeViewport | ((current: PracticeViewport) => PracticeViewport)) => {
    const next = typeof update === 'function' ? update(viewportRef.current) : update
    const clamped = clampPracticeViewport(next)
    viewportRef.current = clamped
    setViewport(clamped)
  }, [clampPracticeViewport])

  const pointFromEvent = useCallback((event: PointerEvent<HTMLDivElement>): PracticePoint => {
    const svg = documentRef.current
    const matrix = svg?.getScreenCTM()
    if (!matrix) return { x: 0, y: 0 }
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
    return { x: point.x, y: point.y }
  }, [])

  const viewportPointerFromEvent = useCallback((event: PointerEvent<HTMLDivElement>): PracticePoint => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }
  }, [])

  const pointerStats = useCallback(() => {
    const points = [...activePointersRef.current.values()]
    if (points.length < 2) return null

    const [first, second] = points
    return {
      distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
      center: {
        x: (first.x + second.x) / 2,
        y: (first.y + second.y) / 2,
      },
    }
  }, [])

  const restartViewportGesture = useCallback(() => {
    const pointers = [...activePointersRef.current.entries()]
    if (pointers.length >= 2) {
      const stats = pointerStats()
      if (!stats) return
      viewportGestureRef.current = {
        mode: 'pinch',
        startDistance: stats.distance,
        startCenter: stats.center,
        startViewport: viewportRef.current,
      }
      return
    }

    if (pointers.length === 1) {
      const [pointerId, point] = pointers[0]
      viewportGestureRef.current = {
        mode: 'pan',
        pointerId,
        startPoint: point,
        startViewport: viewportRef.current,
      }
      return
    }

    viewportGestureRef.current = null
  }, [pointerStats])

  const finishStroke = useCallback((discard = false) => {
    if (!drawingRef.current) return

    const completedStroke = discard ? null : materializeActiveStroke()
    if (completedStroke) {
      const nextStrokes = [...strokesRef.current, completedStroke]
      strokesRef.current = nextStrokes
      setStrokes(nextStrokes)
    } else {
      setAutosaveNudge((value) => value + 1)
    }

    cancelActivePathUpdate()
    activePathRef.current = ''
    activePointsRef.current = []
    activePointCountRef.current = 0
    lastPointRef.current = null
    drawingRef.current = false
    drawingPointerRef.current = null
    setActivePath('')
    setActiveStrokeRender(null)
  }, [cancelActivePathUpdate, materializeActiveStroke])

  const resetViewportGestureState = useCallback(() => {
    const canvas = canvasRef.current
    activePointersRef.current.forEach((_point, pointerId) => {
      try {
        if (canvas?.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
      } catch {
        // Pointer capture may already be gone when switching modes mid-gesture.
      }
    })
    activePointersRef.current.clear()
    viewportGestureRef.current = null
  }, [])

  const toggleViewportMode = useCallback(() => {
    finishStroke()
    resetViewportGestureState()
    setViewportLocked((locked) => !locked)
  }, [finishStroke, resetViewportGestureState])

  const onPracticePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (conflictRef.current) return
    if (event.button !== 0) return
    if (viewportLocked) {
      if (event.pointerType === 'pen') {
        penPresentRef.current = true
        if (drawingPointerRef.current?.type === 'touch') finishStroke(true)
      } else if (event.pointerType === 'touch' && penPresentRef.current) return
      if (drawingPointerRef.current) return
      drawingPointerRef.current = { id: event.pointerId, type: event.pointerType }
    }
    event.currentTarget.setPointerCapture(event.pointerId)

    if (!viewportLocked) {
      activePointersRef.current.set(event.pointerId, viewportPointerFromEvent(event))
      restartViewportGesture()
      return
    }

    generationAdoptableRef.current = false
    const point = pointFromEvent(event)
    const path = `M ${point.x} ${point.y}`
    activePathRef.current = path
    activePointCountRef.current = 1
    activePointsRef.current = [point]
    const matrix = documentRef.current?.getScreenCTM()
    const strokeStyle: PracticeStroke = {
      path,
      color: brushTool.mode === 'erase' ? '#000000' : markerColor,
      width: normalizePracticeStrokeWidth(matrix ? markerWidth * brushTool.widthMultiplier / Math.hypot(matrix.a, matrix.b) : activeStrokeWidth),
      opacity: brushTool.opacity,
      mode: brushTool.mode,
      dasharray: brushTool.dasharray,
    }
    activeStrokeStyleRef.current = strokeStyle
    setActiveStrokeRender(strokeStyle)
    lastPointRef.current = point
    drawingRef.current = true
    // The screen now holds more than storage: Saved would be untrue until this
    // stroke is saved (#144, C4-6). A conflict or Not saved stays as it is.
    setSaveStatus((status) => status === 'saved' ? 'saving' : status)
    setActivePath(path)
  }

  const onPracticePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!viewportLocked) {
      if (!activePointersRef.current.has(event.pointerId)) return
      activePointersRef.current.set(event.pointerId, viewportPointerFromEvent(event))

      const gesture = viewportGestureRef.current
      if (!gesture) return

      if (activePointersRef.current.size >= 2) {
        const stats = pointerStats()
        if (!stats) return
        const pinchGesture = gesture.mode === 'pinch'
          ? gesture
          : {
              mode: 'pinch' as const,
              startDistance: stats.distance,
              startCenter: stats.center,
              startViewport: viewportRef.current,
            }
        if (gesture.mode !== 'pinch') viewportGestureRef.current = pinchGesture

        const nextScale = clamp(pinchGesture.startViewport.scale * (stats.distance / pinchGesture.startDistance), 1, 5)
        const contentAtStartCenterX = (pinchGesture.startCenter.x - pinchGesture.startViewport.x) / pinchGesture.startViewport.scale
        const contentAtStartCenterY = (pinchGesture.startCenter.y - pinchGesture.startViewport.y) / pinchGesture.startViewport.scale
        updatePracticeViewport({
          x: stats.center.x - contentAtStartCenterX * nextScale,
          y: stats.center.y - contentAtStartCenterY * nextScale,
          scale: nextScale,
        })
        return
      }

      if (gesture.mode !== 'pan') {
        restartViewportGesture()
        return
      }

      const currentPoint = activePointersRef.current.get(gesture.pointerId)
      if (!currentPoint) return
      updatePracticeViewport({
        x: gesture.startViewport.x + currentPoint.x - gesture.startPoint.x,
        y: gesture.startViewport.y + currentPoint.y - gesture.startPoint.y,
        scale: gesture.startViewport.scale,
      })
      return
    }

    if (!drawingRef.current || drawingPointerRef.current?.id !== event.pointerId) return
    const point = pointFromEvent(event)
    const lastPoint = lastPointRef.current
    const minPointDistance = clamp(activeStrokeStyleRef.current.width * 0.2, 1.25, 6)
    if (lastPoint && Math.hypot(point.x - lastPoint.x, point.y - lastPoint.y) < minPointDistance) return

    activePointsRef.current.push(point)
    activePathRef.current = `${activePathRef.current} L ${point.x} ${point.y}`
    activePointCountRef.current += 1
    lastPointRef.current = point
    scheduleActivePathUpdate()
  }

  const onPracticePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!viewportLocked) {
      activePointersRef.current.delete(event.pointerId)
      restartViewportGesture()
    } else if (drawingPointerRef.current?.id === event.pointerId) {
      finishStroke()
    }

    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Pointer may already be released if the stroke was cancelled.
    }
  }

  const onPracticeWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (viewportLocked) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const point = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }
    const startViewport = viewportRef.current
    const nextScale = clamp(startViewport.scale * Math.exp(-event.deltaY * 0.0012), 1, 5)
    const contentX = (point.x - startViewport.x) / startViewport.scale
    const contentY = (point.y - startViewport.y) / startViewport.scale
    updatePracticeViewport({
      x: point.x - contentX * nextScale,
      y: point.y - contentY * nextScale,
      scale: nextScale,
    })
  }

  const undoPracticeStroke = () => {
    const nextStrokes = strokesRef.current.slice(0, -1)
    strokesRef.current = nextStrokes
    setStrokes(nextStrokes)
  }

  const clearPractice = async () => {
    if (conflictRef.current) return
    const epoch = ++editorEpochRef.current
    // The drawing the user confirmed. Read now: while Clear waits below, a replaced
    // upload can install another drawing in this editor (#144, C3-3). The set of own
    // writeIds is this drawing's for good; a later drawing gets a new set.
    const targetId = sessionIdRef.current
    const targetPersisted = persistedSessionRef.current
    const targetOwnWrites = ownWriteIdsRef.current
    const targetImageId = uploadedImage?.imageId
    autosaveReadyRef.current = false
    saveGenerationRef.current += 1
    saveRequestRef.current += 1
    if (autosaveTimeoutRef.current !== null) {
      window.clearTimeout(autosaveTimeoutRef.current)
      autosaveTimeoutRef.current = null
    }
    // A save already past its checks (a first save, say, whose fence step committed)
    // can still land after this. Wait for it, then delete whatever reached storage:
    // any save this editor started for the drawing counts (#144, C2-3).
    await commitQueueRef.current.catch(() => undefined)
    // Only saves of the confirmed drawing count; every one adds its writeId first.
    const deletedSessionId = targetPersisted || targetOwnWrites.size > 0 ? targetId : null
    // Still this Clear's editor: nothing replaced the drawing meanwhile.
    const ownsEditor = () => epoch === editorEpochRef.current
    if (deletedSessionId) {
      try {
        // Keep the photo only while the editor still shows it.
        const { imageCleanupPending } = await deletePreviousWorkSession(deletedSessionId, ownsEditor() ? targetImageId : undefined)
        if (imageCleanupPending) window.alert('The saved drawing was removed, but this browser could not finish deleting its private image file. Use Clear local work to retry cleanup.')
      } catch {
        if (ownsEditor()) {
          autosaveReadyRef.current = true
          setSaveStatus('error')
        }
        window.alert('TraceBuddy could not clear this saved work. Try again in a moment.')
        return
      }
    }
    if (deletedSessionId) onSessionDeleted(deletedSessionId)
    // Another drawing is in the editor now: leave it, and its journal, alone.
    if (!ownsEditor()) return

    // A pagehide journal of the cleared strokes must not bring them back on reload.
    try { window.localStorage.removeItem(journalKeyRef.current) } catch { /* A journal of a deleted drawing is dropped on recovery. */ }
    cancelActivePathUpdate()
    activePathRef.current = ''
    activePointsRef.current = []
    activePointCountRef.current = 0
    lastPointRef.current = null
    drawingRef.current = false
    drawingPointerRef.current = null
    setActivePath('')
    setActiveStrokeRender(null)
    strokesRef.current = []
    setStrokes([])
    persistedSessionRef.current = false
    preserveEmptyDraftRef.current = false
    stampRef.current = undefined
    setStamp(undefined)
    sessionIdRef.current = createPracticeSessionId()
    revisionRef.current = null
    writeIdRef.current = undefined
    ownWriteIdsRef.current = new Set()
    journalSeqRef.current = null
    clearGenerationRef.current = workGeneration()
    generationAdoptableRef.current = false
    conflictRef.current = false
    sessionCreatedAtRef.current = new Date().toISOString()
    lastSavedSignatureRef.current = ''
    unpublishedRef.current = null
    autosaveReadyRef.current = true
    setSaveStatus('saved')
  }

  const confirmClearPractice = () => {
    if (conflictRef.current) return
    if (strokes.length === 0 && !activePath) return
    if (window.confirm('Clear all coloring saved in this work?')) void clearPractice()
  }

  const resetPracticeViewport = () => {
    resetViewportGestureState()
    updatePracticeViewport(defaultPracticeViewport)
  }

  const zoomPractice = (amount: number) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const center = { x: rect.width / 2, y: rect.height / 2 }
    const startViewport = viewportRef.current
    const nextScale = clamp(startViewport.scale + amount, 1, 5)
    const contentX = (center.x - startViewport.x) / startViewport.scale
    const contentY = (center.y - startViewport.y) / startViewport.scale
    updatePracticeViewport({
      x: center.x - contentX * nextScale,
      y: center.y - contentY * nextScale,
      scale: nextScale,
    })
  }

  const imageApproval = useWebTransfer(keepsakeOpen ? 'keepsake image' : moreToolsOpen ? 'drawing image' : null)
  const exportTitle = useRef(sessionTitle)
  useLayoutEffect(() => { exportTitle.current = sessionTitle }, [sessionTitle])

  const readImageSnapshot = () => {
    if (conflictRef.current || drawingRef.current) return null
    const svg = documentRef.current?.cloneNode(true) as SVGSVGElement | undefined
    if (!svg) return null
    const size = documentSizeRef.current
    svg.setAttribute('width', String(size.width))
    svg.setAttribute('height', String(size.height))
    svg.removeAttribute('class')
    const content = new XMLSerializer().serializeToString(svg)
    const item = transferItem(sessionIdRef.current, JSON.stringify([exportTitle.current, content]))
    return { item, content, size, title: exportTitle.current }
  }

  const savePracticeImage = () => {
    const snapshot = readImageSnapshot()
    if (!snapshot) return
    const failure = () => ({ title: 'Could not save the image', detail: 'Check that your drawing is saved and try again.' })
    imageApproval.start({
      action: 'download',
      currentItem: () => readImageSnapshot()?.item ?? null,
      failure,
      prepare: () => ({
        item: snapshot.item,
        title: 'Download this drawing?',
        detail: `${snapshot.title}. A PNG copy goes to your browser’s download folder. It can leave this device if the folder syncs or you share the file.`,
        confirmLabel: 'Download PNG',
        async execute(commit) {
          if (!await savePracticeSessionNow(false, true)) return failure()
          const svgUrl = URL.createObjectURL(new Blob([snapshot.content], { type: 'image/svg+xml;charset=utf-8' }))
          const output = document.createElement('canvas')
          output.width = Math.round(snapshot.size.width)
          output.height = Math.round(snapshot.size.height)
          try {
            const image = await loadImage(svgUrl)
            const context = output.getContext('2d')
            if (!context) throw new Error('Canvas is unavailable.')
            context.drawImage(image, 0, 0, output.width, output.height)
          } finally {
            URL.revokeObjectURL(svgUrl)
          }
          const blob = await new Promise<Blob>((resolve, reject) => output.toBlob((value) => value ? resolve(value) : reject(new Error('Could not create image.')), 'image/png'))
          if (!commit()) return
          const safeTitle = snapshot.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'my-drawing'
          downloadTransferFile(blob, `${safeTitle}-tracebuddy.png`)
        },
      }),
    })
  }

  // The conflict's way out (#143): save the strokes on screen as a new drawing,
  // detached from the one another tab changed. Nothing is merged or overwritten.
  // The title is fixed once, so a retry after a failed copy does not grow it, and
  // the photo is written again: another tab's Delete or Clear may have removed it.
  async function saveConflictCopy() {
    if (!conflictRef.current) return
    // The clicked button disappears as the notice turns into Saving…; move focus to
    // the status first, so it never falls back to the page meanwhile (#144, GR-10).
    saveStatusRef.current?.focus()
    editorEpochRef.current += 1
    const now = new Date().toISOString()
    pendingCopyTitleRef.current ??= `${sessionTitle} copy`
    forceImageWriteRef.current = true
    sessionIdRef.current = createPracticeSessionId()
    sessionCreatedAtRef.current = now
    sessionUpdatedAtRef.current = now
    revisionRef.current = null
    writeIdRef.current = undefined
    ownWriteIdsRef.current = new Set()
    // journalSeqRef stays: a pagehide journal this editor wrote before the conflict holds
    // strokes the copy is about to save. The copy's save removes it once it commits, as
    // any save does with a journal it covers, so a later load does not recover the same
    // strokes as a second copy. If the copy fails, the journal stays (#144, C5-3).
    unpublishedRef.current = null
    clearGenerationRef.current = workGeneration()
    generationAdoptableRef.current = false
    persistedSessionRef.current = false
    lastSavedSignatureRef.current = ''
    saveGenerationRef.current += 1
    conflictRef.current = false
    await savePracticeSessionNow(false, true)
    // The button that had focus is gone; keep focus on the status it turned into.
    saveStatusRef.current?.focus()
  }
  const conflictNotice = <>This drawing changed in another tab. <span className="save-conflict-actions"><button type="button" onClick={() => { void saveConflictCopy() }}>Save a copy</button><button type="button" onClick={() => window.location.reload()}>Reload</button></span></>
  // The conflict outranks an image-write error: one notice, one set of actions.
  const shownSaveStatus = saveStatus === 'conflict' ? 'conflict' : visibleSaveStatus

  async function finishDrawing() {
    if (finishing || conflictRef.current) return
    setFinishing(true)
    finishStroke()
    const saved = await savePracticeSessionNow(false, true)
    setFinishing(false)
    if (saved) { setKeepsakeDate(formatPreviousWorkDate(sessionUpdatedAtRef.current)); setKeepsakeOpen(true) }
  }
  function closeKeepsake() {
    setKeepsakeOpen(false)
    window.requestAnimationFrame(() => doneRef.current?.focus())
  }
  function pickStamp(picked: KeepsakeStamp) {
    if (conflictRef.current) return
    const next = toggleStamp(stampRef.current, picked)
    stampRef.current = next
    setStamp(next)
    void savePracticeSessionNow(false, true)
  }

  return (
    <section className="practice-screen coloring-studio">
      {keepsakeOpen && <KeepsakeDialog title={sessionTitle} date={keepsakeDate} stamp={stamp} onStamp={pickStamp} saving={visibleSaveStatus === 'saving'} onSave={savePracticeImage} onClose={closeKeepsake} onGallery={() => { setKeepsakeOpen(false); leavePractice(onMyDrawings) }} status={<p className={`keepsake-save-status ${shownSaveStatus}`} role="status" tabIndex={-1} ref={(element) => { if (element) saveStatusRef.current = element }}>{shownSaveStatus === 'conflict' ? conflictNotice : visibleSaveStatus === 'error' ? <>Not saved <button type="button" onClick={() => { void savePracticeSessionNow(false, true) }}>Retry</button></> : visibleSaveStatus === 'saving' ? 'Saving…' : 'Saved on this device'}</p>}>
        <PracticeDocument size={documentSize} guide={overlaySrc} guideOpacity={guideOpacity} guideOnTop={guideOnTop} strokes={strokes} stamp={stamp} />
      </KeepsakeDialog>}
      {imageApproval.sheet}
      <div className="practice-header">
        <div>
          <p className="eyebrow">Practice</p>
          <h1>{pictureName}</h1>
          <p>{pictureTheme}</p>
        </div>
      </div>

      <div className="practice-studio-shell">
        <div className="practice-card studio-card">
          <div className="practice-status-strip">
            <span>{viewportLocked ? 'Draw' : 'Move page · drag or pinch'}</span>
            <span className={`practice-save-status ${shownSaveStatus}`} role="status" aria-live="polite" tabIndex={-1} ref={(element) => { if (element && !keepsakeOpen) saveStatusRef.current = element }}>
              {shownSaveStatus === 'conflict' ? conflictNotice : shownSaveStatus === 'saving' && 'Saving…'}
              {shownSaveStatus === 'saved' && 'Saved on this device'}
              {shownSaveStatus === 'error' && (
                <>Not saved <button type="button" onClick={() => { void savePracticeSessionNow() }}>Retry</button></>
              )}
            </span>
          </div>

          <div
            ref={canvasRef}
            className={viewportLocked ? 'practice-canvas locked' : 'practice-canvas unlocked'}
            onPointerDown={onPracticePointerDown}
            onPointerMove={onPracticePointerMove}
            onPointerUp={onPracticePointerUp}
            onPointerCancel={onPracticePointerUp}
            onLostPointerCapture={onPracticePointerUp}
            onPointerEnter={(event) => { if (event.pointerType === 'pen') penPresentRef.current = true }}
            onPointerLeave={(event) => { if (event.pointerType === 'pen') penPresentRef.current = false }}
            onWheel={onPracticeWheel}
          >
            {/* Keep zoom inside SVG: legacy WebKit omits CSS ancestor scale from getScreenCTM(). */}
            <svg className="practice-transform-layer" aria-hidden="true">
              <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.scale})`}>
              <PracticeDocument svgRef={documentRef} className="practice-document" size={documentSize} guide={overlaySrc} guideOpacity={guideOpacity} guideOnTop={guideOnTop} stamp={stamp}
                strokes={activePath && activeStrokeRender ? [...strokes, { ...activeStrokeRender, path: activePath }] : strokes} />
              </g>
            </svg>
          </div>
        </div>
        <div className="practice-toolbar-ribbon" aria-label="Coloring tools">
          <div className="compact-child-tools">
            <button type="button" onClick={() => { setToolSheet('color'); toolDialogRef.current?.showModal() }}><span className="current-color" style={{ background: markerColor }} />Color</button>
            <button type="button" onClick={() => { setToolSheet('brush'); toolDialogRef.current?.showModal() }}>Brush</button>
            <button type="button" onClick={undoPracticeStroke} disabled={strokes.length === 0 || saveStatus === 'conflict'}>Undo</button>
            <button className="done-button" ref={doneRef} type="button" disabled={finishing || saveStatus === 'conflict'} onClick={() => { void finishDrawing() }}><span aria-hidden="true">✓</span> Done</button>
          </div>
          <dialog ref={toolDialogRef} className="child-tool-dialog" onClose={() => setToolSheet(null)} aria-label={toolSheet === 'color' ? 'Choose a color' : 'Choose a brush'}>
            <button className="secondary-button" type="button" onClick={() => toolDialogRef.current?.close()}>Back to drawing</button>
            <h2>{toolSheet === 'color' ? 'Color' : 'Brush and size'}</h2>
            <div className="child-tool-choices">
              {toolSheet === 'color' ? markerColors.map((color, index) => <button key={color} style={{ backgroundColor: color }} aria-label={markerColorNames[index]} aria-pressed={markerColor === color} onClick={() => { setMarkerColor(color); toolDialogRef.current?.close() }} />) : <>
                {brushTools.map((tool) => <button key={tool.id} aria-pressed={brushToolId === tool.id} onClick={() => setBrushToolId(tool.id)}>{tool.label}</button>)}
                {brushSizes.map((size) => <button key={size.value} aria-pressed={markerWidth === size.value} onClick={() => setMarkerWidth(size.value)}>{size.label}</button>)}
              </>}
            </div>
          </dialog>
          <div className="practice-toolbar-primary">
            <div className="studio-tool-group color-tool" aria-label="Marker colors" role="group">
              <span>Color</span>
              <div className="compact-swatches">
                {markerColors.map((color, index) => (
                  <button key={color} type="button" className={markerColor === color ? 'active' : ''} style={{ backgroundColor: color }} aria-label={markerColorNames[index]} aria-pressed={markerColor === color} onClick={() => setMarkerColor(color)} />
                ))}
              </div>
            </div>

            <div className="studio-tool-group" aria-label="Brush type" role="group">
              <span>Brush</span>
              <div className="compact-segmented brush-type-buttons">
                {brushTools.map((tool) => (
                  <button key={tool.id} type="button" className={brushToolId === tool.id ? 'active' : ''} aria-pressed={brushToolId === tool.id} onClick={() => setBrushToolId(tool.id)}>
                    <svg width="28" height="18" viewBox="0 0 32 20" aria-hidden="true">
                      {tool.id === 'eraser' ? <path d="M4 13 15 2 28 12 22 18H10ZM10 7l13 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                        : <path d="M4 14 Q10 2 16 10 T28 6" fill="none" stroke="currentColor" strokeWidth={3 * tool.widthMultiplier} strokeOpacity={tool.opacity} strokeDasharray={tool.dasharray} strokeLinecap="round" />}
                    </svg>
                    {tool.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="studio-tool-group size-tool" aria-label="Brush size" role="group">
              <span>Size</span>
              <div className="compact-segmented size-buttons">
                {brushSizes.map((size) => (
                  <button key={size.value} type="button" className={markerWidth === size.value ? 'active' : ''} aria-pressed={markerWidth === size.value} onClick={() => setMarkerWidth(size.value)}>{size.label}</button>
                ))}
              </div>
            </div>

            <div className="studio-tool-group action-tool" aria-label="Drawing actions" role="group">
              <span>Actions</span>
              <div className="compact-stepper">
                <button type="button" onClick={undoPracticeStroke} disabled={strokes.length === 0}>Undo</button>
                <button className="done-button" type="button" disabled={finishing || saveStatus === 'conflict'} onClick={(event) => { doneRef.current = event.currentTarget; void finishDrawing() }}><span aria-hidden="true">✓</span> Done</button>
              </div>
            </div>
          </div>
        </div>

        <details className="practice-toolbar-more" open={moreToolsOpen} onToggle={(event) => setMoreToolsOpen(event.currentTarget.open)}>
          <summary>Parent tools · save, pictures, guide and zoom</summary>
          <div className="trace-header-actions">
            {activityId && <button className="secondary-button" type="button" onClick={() => leavePractice(onActivity)}>Return to activity</button>}
            <button className="primary-button compact" type="button" onClick={savePracticeImage}>Save image</button>
            <button className="secondary-button compact" type="button" onClick={() => leavePractice(onPicker)}>Pictures</button>
            <button className="secondary-button compact" type="button" onClick={() => leavePractice(onCameraTrace)}>Camera</button>
            <label className="secondary-button compact file-button">
              Upload
              <input type="file" accept="image/*" onChange={(event) => {
                const input = event.currentTarget
                void savePracticeSessionNow().then((saved) => {
                  if (saved || window.confirm('TraceBuddy could not save the latest changes in this browser. Replace this drawing without saving them?')) onUpload(input)
                })
              }} />
            </label>
          </div>
          <button className={viewportLocked ? 'studio-tool mode active' : 'studio-tool mode'} type="button" aria-pressed={viewportLocked} onClick={toggleViewportMode}>
            <span>{viewportLocked ? 'Draw' : 'Move page'}</span>
            <small>{viewportLocked ? 'Tap to move page' : 'Tap to draw'}</small>
          </button>
          <button className="secondary-button compact" type="button" onClick={confirmClearPractice} disabled={saveStatus === 'conflict' || (strokes.length === 0 && !activePath)}>Clear all</button>
          <div className="practice-toolbar-more-content">
            <div className="studio-tool-group guide-tool" aria-label="Guide visibility" role="group">
              <span>Guide {Math.round(guideOpacity * 100)}%</span>
              <div className="compact-stepper">
                <button type="button" aria-label="Make guide lighter" onClick={() => setGuideOpacity((current) => clamp(current - 0.05, 0.08, 0.72))}>Less</button>
                <button type="button" aria-label="Make guide darker" onClick={() => setGuideOpacity((current) => clamp(current + 0.05, 0.08, 0.72))}>More</button>
              </div>
            </div>

            <div className="studio-tool-group" aria-label="Outline layer" role="group">
              <span>Lines</span>
              <div className="compact-stepper">
                <button type="button" className={guideOnTop ? 'active' : ''} aria-pressed={guideOnTop} onClick={() => setGuideOnTop((current) => !current)}>{guideOnTop ? 'On top' : 'Behind'}</button>
              </div>
            </div>

            <div className="studio-tool-group zoom-tool" aria-label="Canvas zoom" role="group">
              <span>Zoom {Math.round(viewport.scale * 100)}%</span>
              <div className="compact-stepper">
                <button type="button" disabled={viewportLocked} aria-label="Zoom out" onClick={() => zoomPractice(-0.35)}>−</button>
                <button type="button" disabled={viewportLocked} aria-label="Zoom in" onClick={() => zoomPractice(0.35)}>+</button>
                <button type="button" disabled={viewport.scale === 1 && viewport.x === 0 && viewport.y === 0} onClick={resetPracticeViewport}>Reset</button>
              </div>
            </div>
          </div>
        </details>
      </div>
    </section>
  )
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  format,
  disabled = false,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  disabled?: boolean
  format: (value: number) => string
  onChange: (value: number) => void
}) {
  return (
    <label className="slider-control">
      <span>
        <strong>{label}</strong>
        <small>{format(value)}</small>
      </span>
      <input type="range" value={value} min={min} max={max} step={step} disabled={disabled} aria-valuetext={format(value)} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  )
}

function PencilIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 16.8 15.7 5.1a2.2 2.2 0 0 1 3.2 3.2L7.2 20 3.5 20.5 4 16.8Z" fill="#ff795d" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="m14.4 6.4 3.2 3.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function ImageIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <path d="m4.5 17 4.8-5.2 3.6 3.8 2.2-2.3L20 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="16.5" cy="8.5" r="1.5" fill="currentColor" />
    </svg>
  )
}

function MoveIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3v18M3 12h18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="m8 7 4-4 4 4M8 17l4 4 4-4M7 8l-4 4 4 4M17 8l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function LockIcon({ className }: IconProps) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="5" y="10" width="14" height="10" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8.5 10V7.8a3.5 3.5 0 0 1 7 0V10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M12 14v2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

function ArrowIcon({ direction, className }: IconProps & { direction: Direction }) {
  const iconClassName = ['arrow-icon', `arrow-icon--${direction}`, className].filter(Boolean).join(' ')

  return (
    <svg className={iconClassName} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 19V5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="m6.5 10.5 5.5-5.5 5.5 5.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export default App
