import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import type { GestureResponderEvent, LayoutChangeEvent } from 'react-native'
import {
  AccessibilityInfo,
  Alert,
  AppState,
  BackHandler,
  FlatList,
  findNodeHandle,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable as NativePressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import * as FileSystem from 'expo-file-system/legacy'
import * as ImagePicker from 'expo-image-picker'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import * as Haptics from 'expo-haptics'
import * as Print from 'expo-print'
import * as Sharing from 'expo-sharing'
import { router, useFocusEffect } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Circle, Defs, G, Mask, Path, Rect, SvgXml } from 'react-native-svg'
import { captureRef, releaseCapture } from 'react-native-view-shot'

import { documentFrame, documentPoint, goBack, navigate, ownedTouch, photoAccessAllowed, strokePointAction } from './practiceModel'
import type { NavigationState } from './practiceModel'

import { brushSizes, brushTools, defaultMarkerColor, documentStrokeWidth, makePracticeSessionTitle, normalizePracticeSource } from './practiceStorageModel'
import type { BrushToolId, PracticeSource, PracticeSticker, PracticeStroke, SavedPracticeSession, UploadedImage } from './practiceStorageModel'

import { followLatestSave, operationGuard, shouldPersistResume } from './practiceOperations'
import type { OperationGuard } from './practiceOperations'

import { isWorthKeeping } from './src/data/drawingWork'
import { createPracticeSessionId, drawingFromPracticeSource, makePracticeSource } from './src/data/practiceSource'
import { drawingSignature, makePracticeSaveSignature } from './src/data/previousWork'
import type { UnreadableReportCause } from './src/data/previousWork'
import type { DeletedReason } from './src/data/recentlyDeleted'
import {
  drawingPreferencesKey, familyActivityKey, learningProgressKey,
  modePreferenceKey, parentSetupSeenKey,
  resumeContextKey, savedAlignmentKey,
} from './src/data/storageKeys'
import { beginLegacyClear, cachedWorkReachable, clearRemovedNothing } from './src/data/legacyClearSession'
import type { LibraryReplayRepairReason } from './src/data/libraryReplay'
import { isLibraryReplayRepairError } from './src/data/libraryReplay'
import { legacyGalleryProblemText, type LegacyGalleryProblem } from './src/data/libraryRecoveryText'
import { previousWorkStorage, queueDrawingPreferencesOperation, readLocalSetting, readLocalSettingInQueue, writeLocalSetting } from './src/data/nativeStorage'
import { withoutPaperKeepsakes } from './src/data/paperKeepsakeModel'
import {
  parentSetupSeenValue, parseDrawingPreferences, parseFamilyActivity, parseLearningProgress, parseModePreference,
  parseParentSetupSeen, parseResumeContext, parseSavedAlignment, serializeModePreference, serializeResumeContext,
} from './src/data/localSettings'

import { createPracticePreviewCache } from './practicePreviewCache'

import { captureImageKeys, createCaptureReadiness, photoCaptureResult, releaseFileCapture, saveTemporaryCapture } from './captureUtils'
import { isDismissedPrintSheet } from './printUtils'
import KeepsakeView from './KeepsakeView'
import { KeepsakeStampBadge } from './KeepsakeStamp'
import { continueDrawing, finishAfterSave, hasKeepsakeContent, newestDrawings, normalizeModePreference, toggleStamp } from './finishFindModel'
import type { KeepsakeStamp } from './finishFindModel'
import ARTraceScreen from './src/features/ar/ARTraceScreen'
import { isTraceBuddyARSupported } from './modules/tracebuddy-ar/src/TraceBuddyARModule'
import { adjustUnlocked, childExitHoldMs, documentCapture, holdProgress, parentModeHelp, placeholderColor } from './nativeSafetyModel'
import ARTraceSurfaceSelector from './src/features/ar/ARTraceSurfaceSelector'
import type { RemovalProblem } from './src/features/drawings/removalFlow'
import { RemovalHold } from './src/features/drawings/RemovalHold'
import { RemovalSheet } from './src/features/drawings/RemovalSheet'
import { useRemovalCheck } from './src/features/drawings/useRemovalCheck'
import type { PhotoStage } from './src/features/photos/photoSaveFlow'
import type { PhotoPreviewEvents } from './src/features/photos/PhotoSaveSheet'
import { usePreviewReadiness } from './src/features/photos/usePreviewReadiness'
import { photoSaveHoldWhen, usePhotoSave } from './src/features/photos/usePhotoSave'
import { theme } from './src/ui/theme'

import {
  addRecentDrawing,
  buildWorksheetHtml,
  createTextDrawing,
  drawingCategories,
  drawingDifficultyFilters,
  drawingForFamilyActivity,
  drawings,
  drawingsFromIds,
  emptyDrawingPreferences,
  filterDrawings,
  completeGuidedLesson,
  emptyLearningProgress,
  familyActivities,
  guidedLessonPreviewDrawing,
  guidedLessons,
  guidedLessonStepDrawing,
  normalizeDrawingPreferences,
  normalizeLearningProgress,
  normalizeTraceAlignment,
  sanitizeTraceText,
  toggleFavoriteDrawing,
  updateLearningStep,
} from '@tracebuddy/shared'
import type { Drawing, DrawingDifficultyFilter, DrawingFilterId, DrawingPreferences, FamilyActivity, GuidedLesson, LearningProgress, TraceAlignment, WorksheetOptions } from '@tracebuddy/shared'

function Pressable({ style, ...props }: ComponentProps<typeof NativePressable>) {
  return <NativePressable {...props} style={(state) => [typeof style === 'function' ? style(state) : style, state.pressed && !props.disabled && { opacity: 0.72, transform: [{ scale: 0.97 }] }]} />
}

function milestoneHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined)
}

function showPhotosPermissionRecovery(canAskAgain: boolean, message: string) {
  Alert.alert('Photo permission needed', message, [
    { text: 'Cancel', style: 'cancel' },
    ...(!canAskAgain ? [{ text: 'Open Settings', onPress: () => { void Linking.openSettings().catch(() => Alert.alert('Could not open Settings', 'Open Settings and choose TraceBuddy to change Photos access.')) } }] : []),
  ])
}

type ScreenMode = 'gallery' | 'picker' | 'together' | 'learn' | 'trace' | 'ar' | 'practice'
type TraceSurface = 'camera' | 'ar' | 'screen'
type PickerCategoryId = DrawingFilterId

const supportUrl = 'https://tracebuddy-gu.netlify.app/support.html'
const privacyUrl = 'https://tracebuddy-gu.netlify.app/privacy.html'

type PracticePoint = {
  x: number
  y: number
}

type PracticePanelId = 'tool' | 'size' | 'add' | 'view'
type LocalSaveStatus = 'saved' | 'saving' | 'error'

type PracticeViewport = {
  x: number
  y: number
  scale: number
}

type OverlayTransform = {
  x: number
  y: number
  scale: number
  rotation: number
  opacity: number
}

const defaultTransform: OverlayTransform = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 0.72,
}

const markerColorNames = ['Ink', 'Gray', 'Coral', 'Pink', 'Light pink', 'Purple pink', 'Orange red', 'Orange', 'Yellow', 'Dark green', 'Green', 'Blue', 'Light blue', 'Purple', 'Red', 'Brown']

const markerColors = [defaultMarkerColor, '#4A5568', '#FF795D', '#FF4FA3', '#F7A8C8', '#D946EF', '#E45336', '#F2994A', '#F2C94C', '#219653', '#27AE60', '#2F80ED', '#56CCF2', '#9B51E0', '#EB5757', '#8B5E3C'] as const

const practiceStickerShapes = [
  {
    id: 'heart',
    label: 'Heart',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M50 84C29 68 15 55 15 37c0-12 8-21 19-21 7 0 13 4 16 10 3-6 9-10 16-10 11 0 19 9 19 21 0 18-14 31-35 47Z" fill="#F7A8C8" stroke="#18243A" stroke-width="5" stroke-linejoin="round"/></svg>',
  },
  {
    id: 'star',
    label: 'Star',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="m50 10 11 26 28 3-21 18 6 28-24-15-24 15 6-28-21-18 28-3 11-26Z" fill="#F2C94C" stroke="#18243A" stroke-width="5" stroke-linejoin="round"/></svg>',
  },
  {
    id: 'flower',
    label: 'Flower',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g fill="#FFB6D9" stroke="#18243A" stroke-width="4" stroke-linejoin="round"><ellipse cx="50" cy="23" rx="13" ry="18"/><ellipse cx="77" cy="50" rx="18" ry="13"/><ellipse cx="50" cy="77" rx="13" ry="18"/><ellipse cx="23" cy="50" rx="18" ry="13"/></g><circle cx="50" cy="50" r="15" fill="#F2C94C" stroke="#18243A" stroke-width="4"/></svg>',
  },
  {
    id: 'rainbow',
    label: 'Rainbow',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M14 72a36 36 0 0 1 72 0" fill="none" stroke="#FF4FA3" stroke-width="12" stroke-linecap="round"/><path d="M27 72a23 23 0 0 1 46 0" fill="none" stroke="#F2C94C" stroke-width="12" stroke-linecap="round"/><path d="M40 72a10 10 0 0 1 20 0" fill="none" stroke="#56CCF2" stroke-width="12" stroke-linecap="round"/><path d="M10 72h80" stroke="#18243A" stroke-width="5" stroke-linecap="round"/></svg>',
  },
  {
    id: 'cloud',
    label: 'Cloud',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M28 72h43c11 0 19-7 19-17s-8-18-19-18h-2C66 26 56 18 44 18c-15 0-27 12-27 27v1C8 49 3 56 3 64c0 10 9 18 25 18Z" fill="#CFE8F7" stroke="#18243A" stroke-width="5" stroke-linejoin="round"/></svg>',
  },
  {
    id: 'sparkle',
    label: 'Sparkle',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M50 8 61 38 92 50 61 62 50 92 39 62 8 50 39 38 50 8Z" fill="#DDF4E7" stroke="#18243A" stroke-width="5" stroke-linejoin="round"/><path d="M76 12v16M68 20h16M22 72v14M15 79h14" stroke="#FF4FA3" stroke-width="5" stroke-linecap="round"/></svg>',
  },
] as const

const defaultPracticeViewport: PracticeViewport = { x: 0, y: 0, scale: 1 }
const uploadedWorkDirectory = `${FileSystem.documentDirectory ?? ''}tracebuddy-uploads/`
const practiceAutosaveDelayMs = 450

const palette = {
  ink: '#18243A',
  muted: '#667085',
  placeholder: placeholderColor,
  paper: '#FFF7EA',
  paperStrong: '#FFF1DC',
  surface: '#FFFFFF',
  coral: '#FF795D',
  coralDark: '#A44632',
  sky: '#CFE8F7',
  mint: '#DDF4E7',
  border: 'rgba(24, 36, 58, 0.12)',
  camera: '#101927',
}

// Each distinct export state of the 1.x drawing gets a new revision for the Photos approval binding.
let legacyPhotoRevision = 0
function nextLegacyPhotoRevision() {
  legacyPhotoRevision += 1
  return String(legacyPhotoRevision)
}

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

const practicePreviewCache = createPracticePreviewCache()
const {
  queuePreviousWorkWrite,
  savePreviousWorkSession,
} = previousWorkStorage
// Photos of paper drawings (2.0 keepsakes) never reach the gallery, Continue or resume here (see withoutPaperKeepsakes).
const loadPreviousWorkSessions = (...args: Parameters<typeof previousWorkStorage.loadPreviousWorkSessions>) =>
  previousWorkStorage.loadPreviousWorkSessions(...args).then(withoutPaperKeepsakes)
const loadPreviousWorkSessionsWithLegacyMigration = (...args: Parameters<typeof previousWorkStorage.loadPreviousWorkSessionsWithLegacyMigration>) =>
  previousWorkStorage.loadPreviousWorkSessionsWithLegacyMigration(...args).then(withoutPaperKeepsakes)

function isStoredUploadedImageUri(uri?: string) {
  return Boolean(uri && uploadedWorkDirectory && uri.startsWith(uploadedWorkDirectory))
}

const activeStoredImageUris = new Set<string>()

function storedUploadedImageUrisFromStickers(stickers: PracticeSticker[]) {
  return stickers
    .filter((sticker) => sticker.kind === 'image')
    .map((sticker) => sticker.uri)
    .filter((uri): uri is string => Boolean(uri && isStoredUploadedImageUri(uri)))
}

function storedUploadedImageUrisFromSession(session: SavedPracticeSession | null) {
  if (!session) return []
  const uris = [session.source.uploadedImage?.uri, ...storedUploadedImageUrisFromStickers(session.stickers)]
  return uris.filter((uri): uri is string => Boolean(uri && isStoredUploadedImageUri(uri)))
}

async function storedResumeImageUris() {
  // Runs inside the library queue during image cleanup: never waits on a queue.
  const raw = await readLocalSettingInQueue(resumeContextKey)
  const context = parseResumeContext(raw)
  const source = normalizePracticeSource(context?.source)
  return source?.uploadedImage?.uri ? [source.uploadedImage.uri] : []
}

async function cleanupStoredImageUrisIfUnusedNow(candidateUris: string[]) {
  const storedUris = Array.from(new Set(candidateUris.filter(isStoredUploadedImageUri)))
  if (storedUris.length === 0) return

  const referencedUris = new Set<string>(await storedResumeImageUris())
  const storedSessions = await previousWorkStorage.readSessionsForImageCleanupInQueue()
  storedSessions.forEach((session) => {
    storedUploadedImageUrisFromSession(session).forEach((uri) => referencedUris.add(uri))
  })

  await Promise.all(storedUris.filter((uri) => !referencedUris.has(uri)).map((uri) => FileSystem.deleteAsync(uri, { idempotent: true })))
}

async function cleanupStoredImageUrisIfUnused(candidateUris: string[]) {
  candidateUris.forEach((uri) => activeStoredImageUris.delete(uri))
  return queuePreviousWorkWrite(() => cleanupStoredImageUrisIfUnusedNow(candidateUris))
}

function cleanupStoredImageUrisIfUnusedBestEffort(candidateUris: string[]) {
  void cleanupStoredImageUrisIfUnused(candidateUris).catch(() => undefined)
}

async function cleanupUploadedImageIfUnused(deletedSession: SavedPracticeSession | null, preserveUris: string[] = []) {
  const preservedUris = new Set(preserveUris.filter(isStoredUploadedImageUri))
  preservedUris.forEach((uri) => activeStoredImageUris.add(uri))
  const candidateUris = storedUploadedImageUrisFromSession(deletedSession).filter((uri) => !preservedUris.has(uri))
  candidateUris.forEach((uri) => activeStoredImageUris.delete(uri))
  await cleanupStoredImageUrisIfUnusedNow(candidateUris)
}

async function cleanupOrphanedStoredImages(preserveUris: string[] = []) {
  return queuePreviousWorkWrite(async () => {
    try {
      if (!uploadedWorkDirectory) return
      const directoryInfo = await FileSystem.getInfoAsync(uploadedWorkDirectory).catch(() => null)
      if (!directoryInfo?.exists) return

      const referencedUris = new Set([...preserveUris, ...activeStoredImageUris, ...await storedResumeImageUris()].filter(isStoredUploadedImageUri))
      const storedSessions = await previousWorkStorage.readSessionsForImageCleanupInQueue()
      storedSessions.forEach((session) => {
        storedUploadedImageUrisFromSession(session).forEach((uri) => referencedUris.add(uri))
      })

      const fileNames = await FileSystem.readDirectoryAsync(uploadedWorkDirectory)
      const orphanedUris = fileNames
        .map((fileName) => `${uploadedWorkDirectory}${fileName}`)
        .filter((uri) => !referencedUris.has(uri))
      await Promise.all(orphanedUris.map((uri) => FileSystem.deleteAsync(uri, { idempotent: true })))
    } catch {
      // Cleanup is best-effort. A later save or Clear local work retries it.
    }
  })
}

/** What a grown-up approves, apart from when it was last saved. */
function approvedWorkSignature(session: SavedPracticeSession | null) {
  return session && drawingSignature({ ...session, updatedAt: session.createdAt })
}

/** The drawing isn't the one that was approved any more, so nothing was deleted. */
class ApprovedWorkChangedError extends Error {}

/**
 * `approved` is a grown-up's Delete or Clear drawing: exactly this drawing goes to Recently Deleted first, and if it can't,
 * nothing is deleted. `isApproved` says from what is stored right before that whether it is still what was approved. Without
 * `approved`, only an emptied page goes.
 */
async function deletePreviousWorkSession(
  sessionId: string, preserveUris: string[], isCurrent: OperationGuard,
  approved?: { session: SavedPracticeSession; reason: DeletedReason; isApproved: (stored: SavedPracticeSession | null) => boolean },
) {
  return queuePreviousWorkWrite(async () => {
    // For an approved removal, returning means the drawing is gone, so stopping before that has to throw.
    const stopped = () => {
      if (approved) throw new Error('The approval is over')
      return { imageCleanupPending: false, pendingImageUris: [] }
    }
    if (!isCurrent()) return stopped()
    let sessionInspectionFailed = false
    const deletedSession = await previousWorkStorage.readSessionInQueue(sessionId).catch(() => {
      sessionInspectionFailed = true
      return null
    })
    if (!isCurrent()) return stopped()
    if (approved) {
      if (sessionInspectionFailed) throw new Error('The saved drawing could not be read')
      if (!approved.isApproved(deletedSession)) throw new ApprovedWorkChangedError()
      const removed = await previousWorkStorage.keepDeletedInQueue(approved.session, approved.reason, async () => {
        if (!isCurrent()) return false
        // Keeping it took time, and a page can be drawn on meanwhile.
        if (!approved.isApproved(deletedSession)) throw new ApprovedWorkChangedError()
        await previousWorkStorage.deleteSessionInQueue(sessionId, deletedSession)
        return true
      }, Boolean)
      if (!removed) throw new Error('The drawing is no longer open')
    } else await previousWorkStorage.deleteSessionInQueue(sessionId)
    const preservedUris = new Set(preserveUris.filter(isStoredUploadedImageUri))
    const pendingImageUris = storedUploadedImageUrisFromSession(deletedSession).filter((uri) => !preservedUris.has(uri))
    preservedUris.forEach((uri) => activeStoredImageUris.add(uri))
    if (sessionInspectionFailed) return { imageCleanupPending: true, pendingImageUris }
    try {
      await cleanupUploadedImageIfUnused(deletedSession, preserveUris)
      return { imageCleanupPending: false, pendingImageUris: [] }
    } catch {
      return { imageCleanupPending: true, pendingImageUris }
    }
  })
}

function removalProblem(error: unknown): RemovalProblem {
  if (error instanceof ApprovedWorkChangedError) return 'changed'
  return isLibraryReplayRepairError(error) && error.reason === 'insufficient-space' ? 'full' : 'failed'
}

async function deleteAllPreviousWorkSessions() {
  return queuePreviousWorkWrite(async () => {
    // Let settings writes already accepted finish first; later ones see the advanced generation.
    await queueDrawingPreferencesOperation(async () => undefined)
    // The library clear verifies a durable marker before removing settings, drawings, legacy rows or pending
    // upgrades. If the marker can't be saved nothing is removed; once it is, the next launch finishes an
    // interrupted clear before reading anything, so an interrupted Delete all can't bring work back.
    // Stored images are part of the same durable clear: the marker retires only once they are verifiably gone.
    try {
      await previousWorkStorage.clearAllSessionsInQueue()
    } catch (error) {
      // Confirmed and stopped part way: cached previews and image references are already stale.
      if (!clearRemovedNothing(error)) {
        practicePreviewCache.clear()
        activeStoredImageUris.clear()
      }
      throw error
    }
    practicePreviewCache.clear()
    activeStoredImageUris.clear()
    return { imageCleanupPending: false }
  })
}

function uploadedImageExtension(value?: string) {
  if (!value) return null
  const cleanValue = value.split(/[?#]/)[0]
  const rawFileName = cleanValue.split('/').pop() ?? ''
  const fileName = (() => {
    try {
      return decodeURIComponent(rawFileName)
    } catch {
      return rawFileName
    }
  })()
  const extension = /[^/.]\.([a-zA-Z0-9]{1,8})$/.exec(fileName)?.[1]?.toLowerCase()
  return extension ?? null
}

function uploadedImageFileName(sourceUri: string, fallbackName?: string) {
  const extension = uploadedImageExtension(fallbackName) ?? uploadedImageExtension(sourceUri) ?? 'jpg'
  return `${createPracticeSessionId()}.${extension}`
}

function familyWorksheetOptions(activity: FamilyActivity): WorksheetOptions {
  return { title: activity.title, subtitle: activity.description, steps: activity.steps }
}

async function persistUploadedImage(sourceUri: string, fallbackName?: string) {
  if (!FileSystem.documentDirectory) return null
  if (sourceUri.startsWith(uploadedWorkDirectory)) {
    activeStoredImageUris.add(sourceUri)
    return sourceUri
  }

  const destinationUri = `${uploadedWorkDirectory}${uploadedImageFileName(sourceUri, fallbackName)}`
  activeStoredImageUris.add(destinationUri)
  return queuePreviousWorkWrite(async () => {
    try {
      await FileSystem.makeDirectoryAsync(uploadedWorkDirectory, { intermediates: true })
      await FileSystem.copyAsync({ from: sourceUri, to: destinationUri })
      return destinationUri
    } catch {
      activeStoredImageUris.delete(destinationUri)
      return null
    }
  })
}

function useReduceMotion() {
  const [reduced, setReduced] = useState(true)
  useEffect(() => {
    let mounted = true
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => { if (mounted) setReduced(value) }).catch(() => undefined)
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduced)
    return () => { mounted = false; listener.remove() }
  }, [])
  return reduced
}

function HoldToExit({ insetsTop, insetsRight, onExit }: { insetsTop: number; insetsRight: number; onExit: () => void }) {
  const [progress, setProgress] = useState(0)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const cancel = useCallback(() => {
    if (timer.current) clearInterval(timer.current)
    timer.current = null
    setProgress(0)
  }, [])
  useEffect(() => () => { if (timer.current) clearInterval(timer.current) }, [])
  const confirm = () => Alert.alert('Exit child mode?', 'Parent controls will become available.', [
    { text: 'Stay', style: 'cancel' }, { text: 'Exit', onPress: onExit },
  ])
  return <View style={[styles.childModeExit, { top: insetsTop + 10, right: insetsRight + 12, gap: 4, paddingVertical: 6 }]}>
    <Pressable accessibilityRole="button" accessibilityLabel="Hold to exit child mode" accessibilityHint="Hold for one and a half seconds, or use Parent exit below." onPressIn={() => {
      cancel()
      const started = Date.now()
      timer.current = setInterval(() => {
        const next = holdProgress(Date.now() - started)
        setProgress(next)
        if (Date.now() - started >= childExitHoldMs) { cancel(); onExit() }
      }, 30)
    }} onPressOut={cancel} style={{ minHeight: 44, justifyContent: 'center' }}>
      <Text style={styles.childModeExitText}>Hold to exit</Text>
      <View style={{ height: 4, backgroundColor: '#667085', width: 120, marginTop: 4 }}><View style={{ height: 4, width: `${progress * 100}%`, backgroundColor: '#FFFFFF' }} /></View>
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel="Parent exit options" onPress={confirm} style={{ minHeight: 44, justifyContent: 'center' }}><Text style={styles.childModeExitText}>Parent exit…</Text></Pressable>
  </View>
}

function TraceBuddyMobile() {
  const insets = useSafeAreaInsets()
  const { width, height } = useWindowDimensions()
  const [permission, requestPermission] = useCameraPermissions()
  const [mode, setMode] = useState<ScreenMode>('picker')
  const navigationRef = useRef<NavigationState>({ current: 'picker', history: [] })
  const pickerScrollRef = useRef(0)
  const pickerListRef = useRef<FlatList<Drawing> | null>(null)
  const latestPracticeSessionRef = useRef<SavedPracticeSession | null>(null)
  const [resumeHydrated, setResumeHydrated] = useState(false)
  const resumeSessionIdRef = useRef<string | null>(null)
  const activeSourceRef = useRef<PracticeSource | null>(null)
  const resumeContextRef = useRef({ mode, lessonId: guidedLessons[0].id })

  useEffect(() => {
    navigationRef.current = navigate(navigationRef.current, mode)
  }, [mode])

  const [selectedDrawing, setSelectedDrawing] = useState<Drawing>(drawings[0])
  const [uploadedImage, setUploadedImage] = useState<UploadedImage | null>(null)
  const [activeCategory, setActiveCategory] = useState<PickerCategoryId>('all')
  const [difficulty, setDifficulty] = useState<DrawingDifficultyFilter>('all')
  const [drawingQuery, setDrawingQuery] = useState('')
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [drawingPreferences, setDrawingPreferences] = useState<DrawingPreferences>({ ...emptyDrawingPreferences })
  const [traceModeMessage, setTraceModeMessage] = useState('')
  const [drawingPreferencesMessage, setDrawingPreferencesMessage] = useState('')
  const [drawingPreferencesClearInProgress, setDrawingPreferencesClearInProgress] = useState(false)
  const [learningProgress, setLearningProgress] = useState<LearningProgress>({ ...emptyLearningProgress, stepByLessonId: {} })
  const [learningProgressMessage, setLearningProgressMessage] = useState('')
  const finishedGuidedLessons = guidedLessons.filter((lesson) => learningProgress.completedLessonIds.includes(lesson.id)).length
  const [selectedLesson, setSelectedLesson] = useState<GuidedLesson>(guidedLessons[0])
  const [savedAlignment, setSavedAlignment] = useState<TraceAlignment | null>(null)
  const [setupCoachOpen, setSetupCoachOpen] = useState(false)
  const [parentHelpOpen, setParentHelpOpen] = useState(false)
  const [cameraPromptAllowed, setCameraPromptAllowed] = useState(false)
  const [setupChecks, setSetupChecks] = useState({ stable: false, page: false, light: false })
  const [parentSetupHydrated, setParentSetupHydrated] = useState(false)
  const [childTraceMode, setChildTraceMode] = useState(false)
  const [arSupported] = useState(() => Platform.OS === 'ios' && isTraceBuddyARSupported())
  const activityInteractionRef = useRef(false)
  const [activityStorageMessage, setActivityStorageMessage] = useState('')
  const [selectedActivityId, setSelectedActivityId] = useState(familyActivities[0].id)
  const [secondaryActionsOpen, setSecondaryActionsOpen] = useState(false)
  const [modeHydrated, setModeHydrated] = useState(false)
  const modeInteractionRef = useRef(false)
  const [traceSurface, setTraceSurfaceState] = useState<TraceSurface>('camera')
  const [customText, setCustomText] = useState('')
  const [previousWorkSessions, setPreviousWorkSessions] = useState<SavedPracticeSession[]>([])
  // Why the gallery is incomplete: never shown as an empty library. `reason` names unfinished library work.
  const [previousWorkProblem, setPreviousWorkProblem] = useState<LegacyGalleryProblem | null>(null)
  const [activePracticeSession, setActivePracticeSession] = useState<SavedPracticeSession | null>(null)
  const [transform, setTransform] = useState<OverlayTransform>(defaultTransform)
  const [overlayLocked, setOverlayLocked] = useState(false)
  const [controlsOpen, setControlsOpen] = useState(true)
  const [isPickingImage, setIsPickingImage] = useState(false)
  const parentHelpCloseRef = useRef<View | null>(null)
  const cameraPromptedRef = useRef(false)
  const overlayLockedRef = useRef(false)
  const overlayDraggingRef = useRef(false)
  const dragStartRef = useRef({ x: defaultTransform.x, y: defaultTransform.y, pageX: 0, pageY: 0 })
  const transformRef = useRef(defaultTransform)
  const legacyMigrationCompleteRef = useRef(false)
  const drawingPreferencesRef = useRef(drawingPreferences)
  const learningProgressRef = useRef(learningProgress)
  const parentSetupSeenRef = useRef(false)
  const drawingPreferencesClearInProgressRef = useRef(false)
  const previousWorkOperationGenerationRef = useRef(0)
  const [workOperationGeneration, setWorkOperationGeneration] = useState(0)
  const resumePersistenceEnabledRef = useRef(true)
  // Set while the screen shows the recovery My drawings that a stopped Clear all opened by itself. That gallery and
  // its Back to the picker were not chosen, so they never become the saved resume context. A deliberate session ends it.
  const resumeRecoveryRef = useRef(false)
  // Favorites, recents and lesson steps replace whole records. Never write launch or recovery placeholders.
  type ListStatus = 'loading' | 'failed' | 'ready'
  const householdStatusRef = useRef<{ preferences: ListStatus; progress: ListStatus }>({ preferences: 'loading', progress: 'loading' })
  const galleryRequestRef = useRef(0)
  const isWorkOperationCurrent = useCallback((generation: number) => generation === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current, [])
  const captureWorkOperation = useCallback(() => {
    const allowed = !drawingPreferencesClearInProgressRef.current
    return operationGuard(previousWorkOperationGenerationRef.current, () => previousWorkOperationGenerationRef.current, () => allowed && !drawingPreferencesClearInProgressRef.current)
  }, [])
  const setTraceSurface = useCallback((surface: TraceSurface) => {
    if (drawingPreferencesClearInProgressRef.current) return
    const next = normalizeModePreference(surface, arSupported)
    modeInteractionRef.current = true
    setTraceSurfaceState(next)
    const isCurrent = captureWorkOperation()
    void writeLocalSetting(modePreferenceKey, () => serializeModePreference(next), isCurrent)
      .then(() => { if (isCurrent()) setTraceModeMessage('') })
      .catch(() => { if (isCurrent()) setTraceModeMessage('This tracing mode will last for this visit only.') })
  }, [arSupported, captureWorkOperation])
  const worksheetActionInProgressRef = useRef(false)
  const legacyMigrationCanvasSizeRef = useRef({
    width: Math.max(1, width - 20),
    height: Math.max(430, height - 280),
  })

  const navigateBack = useCallback(() => {
    // A confirmed Clear all is running: the cached drawing is stale, so Back waits rather than mount it.
    if (!cachedWorkReachable(drawingPreferencesClearInProgressRef.current)) return
    const next = goBack(navigationRef.current)
    navigationRef.current = next
    if (next.current === 'practice' && latestPracticeSessionRef.current) {
      const session = latestPracticeSessionRef.current
      const source = drawingFromPracticeSource(session.source)
      setSelectedDrawing(source.drawing)
      setUploadedImage(source.uploadedImage)
      setActivePracticeSession(session)
    }
    setMode(next.current)
  }, [])

  useEffect(() => {
    if (mode === 'practice') return // Practice owns Back so it can await save protection.
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (parentHelpOpen) { setParentHelpOpen(false); return true }
      if (setupCoachOpen) { setSetupCoachOpen(false); return true }
      if (childTraceMode) {
        Alert.alert('Exit child mode?', 'Parent controls will become available.', [{ text: 'Stay', style: 'cancel' }, { text: 'Exit', onPress: () => setChildTraceMode(false) }])
        return true
      }
      if (mode === 'picker') return false
      navigateBack()
      return true
    })
    return () => subscription.remove()
  }, [childTraceMode, mode, navigateBack, parentHelpOpen, setupCoachOpen])


  const refreshPreviousWork = useCallback(() => {
    const request = ++galleryRequestRef.current
    const operationGeneration = previousWorkOperationGenerationRef.current
    const isCurrent = () => request === galleryRequestRef.current
      && operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current
    let problem: LegacyGalleryProblem | null = null
    const report = (area: 'drawingsFailed' | 'settingsFailed', reason?: LibraryReplayRepairReason) => {
      const priority = reason === 'corrupt-clear-marker' ? reason : problem?.reason ?? reason
      problem = { ...problem, [area]: true, reason: priority }
    }
    const onUnreadable = (reason?: UnreadableReportCause) =>
      report('drawingsFailed', reason === 'unreadable-record' ? undefined : reason)
    const loadTask = legacyMigrationCompleteRef.current
      ? loadPreviousWorkSessions(isCurrent, onUnreadable)
      : loadPreviousWorkSessionsWithLegacyMigration(legacyMigrationCanvasSizeRef.current, isCurrent, onUnreadable).then((sessions) => {
          if (isCurrent() && !problem) legacyMigrationCompleteRef.current = true
          return sessions
        })

    // Queue these reads after the library's marker check. Keep each list independent: a failed read
    // must not block edits to the other list or overwrite those edits on Try again.
    async function loadList<T>(
      list: 'preferences' | 'progress', read: () => Promise<T>, apply: (value: T) => void, message: (text: string) => void,
    ) {
      if (householdStatusRef.current[list] === 'ready') return
      householdStatusRef.current[list] = 'loading'
      try {
        const saved = await read()
        if (!isCurrent()) return
        apply(saved)
        message('')
        householdStatusRef.current[list] = 'ready'
      } catch (error) {
        if (!isCurrent()) return
        report('settingsFailed', isLibraryReplayRepairError(error) ? error.reason : undefined)
        householdStatusRef.current[list] = 'failed'
        message('Open My drawings and tap Try again before saving changes.')
      }
    }
    void Promise.all([
      loadTask.catch(() => { onUnreadable(); return [] }),
      loadList('preferences', () => readLocalSetting(drawingPreferencesKey).then(parseDrawingPreferences), (preferences) => {
        drawingPreferencesRef.current = preferences
        setDrawingPreferences(preferences)
      }, setDrawingPreferencesMessage),
      loadList('progress', () => readLocalSetting(learningProgressKey).then(parseLearningProgress), (progress) => {
        learningProgressRef.current = progress
        setLearningProgress(progress)
      }, setLearningProgressMessage),
    ]).then(([sessions]) => {
      if (!isCurrent()) return
      setPreviousWorkSessions(sessions)
      setPreviousWorkProblem(problem)
      if ((problem as LegacyGalleryProblem | null)?.reason === 'lesson-conflict') previousWorkStorage.noteLessonConflictShown()
      // Unfinished or unreadable work may still reference images: sweep only a complete library.
      if (!problem) void cleanupOrphanedStoredImages()
    })
  }, [])

  useEffect(() => {
    refreshPreviousWork()
  }, [refreshPreviousWork])

  const recentlyDeletedOpenRef = useRef(false)
  useFocusEffect(useCallback(() => {
    if (!recentlyDeletedOpenRef.current) return
    recentlyDeletedOpenRef.current = false
    refreshPreviousWork()
  }, [refreshPreviousWork]))

  useEffect(() => {
    let cancelled = false
    const isCurrent = captureWorkOperation()
    void Promise.all([
      readLocalSetting(parentSetupSeenKey),
      readLocalSetting(savedAlignmentKey),
    ]).then(([setupSeen, rawAlignment]) => {
      if (cancelled || !isCurrent()) return
      parentSetupSeenRef.current = parseParentSetupSeen(setupSeen)
      setSavedAlignment(parseSavedAlignment(rawAlignment))
    }).catch(() => undefined).finally(() => {
      if (!cancelled) setParentSetupHydrated(true)
    })
    return () => {
      cancelled = true
    }
  }, [captureWorkOperation])

  useEffect(() => {
    let cancelled = false
    const isCurrent = captureWorkOperation()
    void readLocalSetting(familyActivityKey).then((activityId) => {
      if (cancelled || !isCurrent() || activityInteractionRef.current) return
      setSelectedActivityId(parseFamilyActivity(activityId))
    }).catch(() => { if (!cancelled && isCurrent()) setActivityStorageMessage('The last activity could not be restored. You can choose one below.') })
    return () => { cancelled = true }
  }, [captureWorkOperation])

  useEffect(() => {
    let cancelled = false
    const isCurrent = captureWorkOperation()
    void readLocalSetting(modePreferenceKey).then((preferredMode) => {
      if (cancelled || !isCurrent() || modeInteractionRef.current) return
      setTraceSurfaceState(parseModePreference(preferredMode, arSupported))
    }).catch(() => { if (!cancelled && isCurrent() && !modeInteractionRef.current) setTraceModeMessage('The tracing mode could not be restored. Choose a mode above.') }).finally(() => { if (!cancelled) setModeHydrated(true) })
    return () => { cancelled = true }
  }, [arSupported, captureWorkOperation])

  const chooseFamilyActivity = useCallback((id: string) => {
    if (drawingPreferencesClearInProgressRef.current) return
    const next = parseFamilyActivity(id)
    activityInteractionRef.current = true
    setSelectedActivityId(next)
    void writeLocalSetting(familyActivityKey, () => next, captureWorkOperation()).then(() => setActivityStorageMessage('')).catch(() => setActivityStorageMessage('This activity choice will last for this visit only.'))
  }, [captureWorkOperation])

  const saveDrawingPreferences = useCallback((nextPreferences: DrawingPreferences) => {
    if (drawingPreferencesClearInProgressRef.current) return
    if (householdStatusRef.current.preferences !== 'ready') {
      setDrawingPreferencesMessage(householdStatusRef.current.preferences === 'loading'
        ? 'Checking saved favorites and lessons. Try again in a moment.'
        : 'Open My drawings and tap Try again before saving changes.')
      return
    }
    const normalizedPreferences = normalizeDrawingPreferences(nextPreferences)
    drawingPreferencesRef.current = normalizedPreferences
    setDrawingPreferences(normalizedPreferences)
    void writeLocalSetting(drawingPreferencesKey, () => JSON.stringify(normalizedPreferences), captureWorkOperation())
      .then(() => setDrawingPreferencesMessage(''))
      .catch(() => setDrawingPreferencesMessage('Favorites and recent picks will last for this visit only.'))
  }, [captureWorkOperation])

  const saveLearningProgress = useCallback((nextProgress: LearningProgress) => {
    if (drawingPreferencesClearInProgressRef.current) return
    if (householdStatusRef.current.progress !== 'ready') {
      setLearningProgressMessage(householdStatusRef.current.progress === 'loading'
        ? 'Checking saved favorites and lessons. Try again in a moment.'
        : 'Open My drawings and tap Try again before saving changes.')
      return
    }
    const normalizedProgress = normalizeLearningProgress(nextProgress)
    learningProgressRef.current = normalizedProgress
    setLearningProgress(normalizedProgress)
    void writeLocalSetting(learningProgressKey, () => JSON.stringify(normalizedProgress), captureWorkOperation())
      .then(() => setLearningProgressMessage(''))
      .catch(() => setLearningProgressMessage('Lesson progress will last for this visit only.'))
  }, [captureWorkOperation])

  const categoryCounts = useMemo(() => {
    const counts: Partial<Record<PickerCategoryId, number>> = { all: drawings.length }
    for (const drawing of drawings) {
      counts[drawing.category] = (counts[drawing.category] ?? 0) + 1
      if (drawing.collection) counts[drawing.collection] = (counts[drawing.collection] ?? 0) + 1
    }
    return counts
  }, [])

  const visibleDrawings = useMemo(() => filterDrawings({
    category: activeCategory,
    difficulty,
    query: drawingQuery,
    favoriteIds: drawingPreferences.favoriteIds,
    favoritesOnly,
  }), [activeCategory, difficulty, drawingPreferences.favoriteIds, drawingQuery, favoritesOnly])
  const recentDrawings = useMemo(() => drawingsFromIds(drawingPreferences.recentIds), [drawingPreferences.recentIds])
  const favoriteIds = useMemo(() => new Set(drawingPreferences.favoriteIds), [drawingPreferences.favoriteIds])

  const orderedSessions = useMemo(() => newestDrawings(previousWorkSessions), [previousWorkSessions])
  const continueTarget = useMemo(() => continueDrawing(previousWorkSessions), [previousWorkSessions])
  const pictureName = uploadedImage?.name ?? selectedDrawing.name
  const pictureTheme = uploadedImage ? 'Local image' : selectedDrawing.theme
  const overlayBaseSize = Math.min(width * 0.78, height * 0.44, 430)
  const uploadedAspect = uploadedImage?.width && uploadedImage.height ? uploadedImage.width / uploadedImage.height : 1
  const overlayWidth = uploadedImage ? overlayBaseSize * clamp(uploadedAspect, 0.65, 1.35) : overlayBaseSize
  const overlayHeight = uploadedImage ? overlayBaseSize / clamp(uploadedAspect, 0.65, 1.35) : overlayBaseSize

  const setOverlayTransform = useCallback((update: OverlayTransform | ((current: OverlayTransform) => OverlayTransform)) => {
    const next = typeof update === 'function' ? update(transformRef.current) : update
    transformRef.current = next
    setTransform(next)
  }, [])

  useEffect(() => {
    overlayLockedRef.current = overlayLocked
  }, [overlayLocked])

  useEffect(() => {
    if (mode !== 'trace' && mode !== 'ar' && mode !== 'practice') return undefined

    activateKeepAwakeAsync('tracebuddy-trace').catch(() => {
      // Keep awake is a convenience, not a blocker for tracing.
    })

    return () => {
      deactivateKeepAwake('tracebuddy-trace')
    }
  }, [mode])

  useEffect(() => {
    if (mode !== 'trace' || !cameraPromptAllowed || permission?.granted || cameraPromptedRef.current) return
    cameraPromptedRef.current = true
    requestPermission().catch(() => {
      // The trace screen renders a retry action if permission fails.
    })
  }, [cameraPromptAllowed, mode, permission?.granted, requestPermission])

  const resetOverlay = useCallback(() => {
    dragStartRef.current = { x: defaultTransform.x, y: defaultTransform.y, pageX: 0, pageY: 0 }
    transformRef.current = defaultTransform
    setOverlayTransform(defaultTransform)
    setOverlayLocked(false)
  }, [setOverlayTransform])

  const maybeOpenParentSetup = useCallback(() => {
    if (!parentSetupHydrated) return
    if (!parentSetupSeenRef.current) {
      setCameraPromptAllowed(false)
      setSetupCoachOpen(true)
      return
    }
    setCameraPromptAllowed(true)
  }, [parentSetupHydrated])

  useEffect(() => {
    if (mode === 'trace' && traceSurface === 'camera') maybeOpenParentSetup()
  }, [maybeOpenParentSetup, mode, traceSurface])

  const finishParentSetup = useCallback(() => {
    parentSetupSeenRef.current = true
    setSetupCoachOpen(false)
    setCameraPromptAllowed(true)
    void writeLocalSetting(parentSetupSeenKey, () => parentSetupSeenValue, captureWorkOperation()).catch(() => undefined)
  }, [captureWorkOperation])

  const dismissParentSetup = useCallback(() => {
    setSetupCoachOpen(false)
    setCameraPromptAllowed(true)
  }, [])

  const saveCurrentAlignment = useCallback(() => {
    const alignment = normalizeTraceAlignment({ version: 1, ...transformRef.current })
    if (!alignment) return
    setSavedAlignment(alignment)
    void writeLocalSetting(savedAlignmentKey, () => JSON.stringify(alignment), captureWorkOperation())
      .catch(() => Alert.alert('Alignment not saved', 'You can keep tracing with the current setup, but TraceBuddy could not remember it for next time.'))
  }, [captureWorkOperation])

  const restoreSavedAlignment = useCallback(() => {
    if (!savedAlignment || overlayLockedRef.current) return
    const { x, y, scale, rotation, opacity } = savedAlignment
    setOverlayTransform({ x, y, scale, rotation, opacity })
    setOverlayLocked(false)
  }, [savedAlignment, setOverlayTransform])

  const startChildTraceMode = useCallback(() => {
    setOverlayLocked(true)
    setControlsOpen(false)
    setChildTraceMode(true)
  }, [])

  const applyPagePreset = useCallback((orientation: 'portrait' | 'landscape') => {
    if (overlayLockedRef.current) return
    setOverlayTransform((current) => ({ ...current, x: 0, y: 0, rotation: orientation === 'portrait' ? 0 : 90, scale: orientation === 'portrait' ? 0.82 : 0.72 }))
  }, [setOverlayTransform])

  const openTraceWithDrawing = useCallback((drawing: Drawing) => {
    const abandonedUploadUri = uploadedImage?.uri
    const nextPreferences = addRecentDrawing(drawingPreferencesRef.current, drawing.id)
    if (nextPreferences !== drawingPreferencesRef.current) saveDrawingPreferences(nextPreferences)
    setSelectedDrawing(drawing)
    setUploadedImage(null)
    if (abandonedUploadUri) cleanupStoredImageUrisIfUnusedBestEffort([abandonedUploadUri])
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    setMode(traceSurface === 'screen' ? 'practice' : traceSurface === 'ar' ? 'ar' : 'trace')
    if (traceSurface === 'camera') maybeOpenParentSetup()
    setControlsOpen(true)
    resetOverlay()
  }, [maybeOpenParentSetup, resetOverlay, saveDrawingPreferences, traceSurface, uploadedImage])

  const toggleFavorite = useCallback((drawingId: string) => {
    saveDrawingPreferences(toggleFavoriteDrawing(drawingPreferencesRef.current, drawingId))
  }, [saveDrawingPreferences])

  const clearDrawingFilters = useCallback(() => {
    setActiveCategory('all')
    setDifficulty('all')
    setDrawingQuery('')
    setFavoritesOnly(false)
  }, [])

  const openTraceWithCustomText = useCallback(() => {
    const safeText = sanitizeTraceText(customText)
    if (!safeText) {
      Alert.alert('Add words to trace', 'Type a name, word, number, or short phrase first.')
      return
    }

    openTraceWithDrawing(createTextDrawing(safeText))
  }, [customText, openTraceWithDrawing])

  const pickLocalImage = useCallback(async () => {
    try {
      setIsPickingImage(true)
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
      if (!photoAccessAllowed(permission)) {
        showPhotosPermissionRecovery(permission.canAskAgain, 'Allow photo access to choose a local image for tracing. Your current drawing is kept.')
        return
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
        allowsMultipleSelection: false,
      })

      if (!result.canceled && result.assets.length > 0) {
        const asset = result.assets[0]
        const persistedUri = await persistUploadedImage(asset.uri, asset.fileName ?? 'local-image.jpg')
        if (!persistedUri) {
          Alert.alert('Could not save image', 'TraceBuddy could not copy this image into local app storage. Try choosing it again or use a built-in template.')
          return
        }

        const abandonedUploadUri = uploadedImage?.uri
        setUploadedImage({
          uri: persistedUri,
          name: asset.fileName ?? 'Local image',
          width: asset.width,
          height: asset.height,
        })
        if (abandonedUploadUri && abandonedUploadUri !== persistedUri) cleanupStoredImageUrisIfUnusedBestEffort([abandonedUploadUri])
        latestPracticeSessionRef.current = null
        setActivePracticeSession(null)
        setMode(traceSurface === 'screen' ? 'practice' : traceSurface === 'ar' ? 'ar' : 'trace')
        if (traceSurface === 'camera') maybeOpenParentSetup()
        setControlsOpen(true)
        resetOverlay()
      }
    } catch {
      Alert.alert('Could not open photos', 'Try again or choose a built-in tracing template.')
    } finally {
      setIsPickingImage(false)
    }
  }, [maybeOpenParentSetup, resetOverlay, traceSurface, uploadedImage])

  const adjustOpacity = useCallback((delta: number) => {
    setOverlayTransform((current) => adjustUnlocked(overlayLockedRef.current, current, (value) => ({ ...value, opacity: clamp(value.opacity + delta, 0.18, 1) })))
  }, [setOverlayTransform])

  const adjustScale = useCallback((delta: number) => {
    setOverlayTransform((current) => adjustUnlocked(overlayLockedRef.current, current, (value) => ({ ...value, scale: clamp(value.scale + delta, 0.42, 2.2) })))
  }, [setOverlayTransform])

  const adjustRotation = useCallback((delta: number) => {
    setOverlayTransform((current) => adjustUnlocked(overlayLockedRef.current, current, (value) => ({ ...value, rotation: value.rotation + delta })))
  }, [setOverlayTransform])

  const decreaseOpacity = useCallback(() => adjustOpacity(-0.08), [adjustOpacity])
  const increaseOpacity = useCallback(() => adjustOpacity(0.08), [adjustOpacity])
  const decreaseScale = useCallback(() => adjustScale(-0.08), [adjustScale])
  const increaseScale = useCallback(() => adjustScale(0.08), [adjustScale])
  const rotateLeft = useCallback(() => adjustRotation(-5), [adjustRotation])
  const rotateRight = useCallback(() => adjustRotation(5), [adjustRotation])

  const nudgeOverlay = useCallback((x: number, y: number) => {
    setOverlayTransform((current) => adjustUnlocked(overlayLockedRef.current, current, (value) => ({ ...value, x: value.x + x, y: value.y + y })))
  }, [setOverlayTransform])

  const nudgeUp = useCallback(() => nudgeOverlay(0, -8), [nudgeOverlay])
  const nudgeLeft = useCallback(() => nudgeOverlay(-8, 0), [nudgeOverlay])
  const nudgeDown = useCallback(() => nudgeOverlay(0, 8), [nudgeOverlay])
  const nudgeRight = useCallback(() => nudgeOverlay(8, 0), [nudgeOverlay])

  const openCameraTrace = useCallback(() => {
    setTraceSurface('camera')
    setActivePracticeSession(null)
    setMode('trace')
    setControlsOpen(true)
    resetOverlay()
    maybeOpenParentSetup()
  }, [setTraceSurface, maybeOpenParentSetup, resetOverlay])

  const openScreenPractice = useCallback(() => {
    setTraceSurface('screen')
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    setMode('practice')
  }, [setTraceSurface])

  const shouldStartOverlayDrag = useCallback(() => !overlayLockedRef.current, [])

  const startOverlayDrag = useCallback((event: GestureResponderEvent) => {
    if (overlayLockedRef.current) return
    overlayDraggingRef.current = true
    dragStartRef.current = {
      x: transformRef.current.x,
      y: transformRef.current.y,
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
    }
  }, [])

  const moveOverlayDrag = useCallback((event: GestureResponderEvent) => {
    if (!overlayDraggingRef.current || overlayLockedRef.current) return
    const nextX = dragStartRef.current.x + event.nativeEvent.pageX - dragStartRef.current.pageX
    const nextY = dragStartRef.current.y + event.nativeEvent.pageY - dragStartRef.current.pageY
    setOverlayTransform((current) => ({ ...current, x: nextX, y: nextY }))
  }, [setOverlayTransform])

  const endOverlayDrag = useCallback(() => {
    overlayDraggingRef.current = false
  }, [])

  const practiceImageFileExists = useCallback(async (uri?: string) => {
    if (!uri) return false
    try {
      const info = await FileSystem.getInfoAsync(uri)
      return info.exists
    } catch {
      return false
    }
  }, [])

  const preparePracticeSourceForOpen = useCallback(async (source: PracticeSource) => {
    if (source.kind !== 'upload') return source
    const uploadedImageUri = source.uploadedImage?.uri
    const imageExists = await practiceImageFileExists(uploadedImageUri)
    if (imageExists) return source

    Alert.alert('Image missing', 'TraceBuddy could not find the uploaded image for this saved work. The saved card remains on this phone, but it cannot be reopened until the image file is available.')
    return null
  }, [practiceImageFileExists])

  const preparePracticeSessionForOpen = useCallback(async (session: SavedPracticeSession) => {
    const source = await preparePracticeSourceForOpen(session.source)
    if (!source) return null

    const checkedStickers = await Promise.all(session.stickers.map(async (sticker) => {
      if (sticker.kind !== 'image') return { sticker, keep: true }
      return { sticker, keep: await practiceImageFileExists(sticker.uri) }
    }))
    const availableStickers = checkedStickers.filter(({ keep }) => keep).map(({ sticker }) => sticker)
    if (availableStickers.length !== session.stickers.length) {
      Alert.alert('Some added images are missing', 'This work will open without one or more added photo pieces that are no longer available on this phone.')
    }

    return { ...session, source, stickers: availableStickers }
  }, [practiceImageFileExists, preparePracticeSourceForOpen])

  const applyPracticeSource = useCallback((source: PracticeSource) => {
    const { drawing, uploadedImage: savedUploadedImage } = drawingFromPracticeSource(source)
    setSelectedDrawing(drawing)
    setUploadedImage(savedUploadedImage)
    resetOverlay()
  }, [resetOverlay])

  useEffect(() => {
    let cancelled = false
    const isCurrent = captureWorkOperation()
    void readLocalSetting(resumeContextKey).then(async (raw) => {
      const context = parseResumeContext(raw)
      if (!context || cancelled || !isCurrent()) return
      setSelectedLesson(guidedLessons.find((lesson) => lesson.id === context.lessonId) ?? guidedLessons[0])
      if (context.mode === 'practice') {
        const sessions = await loadPreviousWorkSessions(() => !cancelled && isCurrent())
        const saved = sessions.find((session) => session.sessionId === context.sessionId)
        const source = normalizePracticeSource(context.source)
        if (saved) {
          const ready = await preparePracticeSessionForOpen(saved)
          if (!ready || cancelled || !isCurrent()) return
          applyPracticeSource(ready.source)
          setActivePracticeSession(ready)
          resumeSessionIdRef.current = ready.sessionId
          latestPracticeSessionRef.current = ready
        } else if (source) {
          const ready = await preparePracticeSourceForOpen(source)
          if (!ready || cancelled || !isCurrent()) return
          applyPracticeSource(ready)
        } else return
        if (!cancelled && isCurrent()) {
          navigationRef.current = { current: 'practice', history: context.history?.length ? context.history : ['picker'] }
          setMode('practice')
        }
      } else if (!cancelled && isCurrent() && ['learn', 'together', 'gallery'].includes(context.mode)) {
        navigationRef.current = { current: context.mode, history: context.history?.length ? context.history : ['picker'] }
        setMode(context.mode)
      }
    }).catch(() => undefined).finally(() => { if (!cancelled) setResumeHydrated(true) })
    return () => { cancelled = true }
  }, [applyPracticeSource, captureWorkOperation, preparePracticeSessionForOpen, preparePracticeSourceForOpen])

  useEffect(() => {
    resumeContextRef.current = { mode, lessonId: selectedLesson.id }
    activeSourceRef.current = makePracticeSource(selectedDrawing, uploadedImage)
    if (resumeRecoveryRef.current) {
      if (mode === 'gallery' || mode === 'picker') return
      resumeRecoveryRef.current = false
    }
    if (!resumeHydrated || !shouldPersistResume(resumePersistenceEnabledRef.current, mode, drawingPreferencesClearInProgressRef.current)) return
    resumePersistenceEnabledRef.current = true
    resumeSessionIdRef.current = activePracticeSession?.sessionId ?? null
    const serialized = serializeResumeContext({ mode, lessonId: selectedLesson.id, sessionId: mode === 'practice' ? resumeSessionIdRef.current : null, source: mode === 'practice' ? activeSourceRef.current : undefined, history: navigationRef.current.history })
    void writeLocalSetting(resumeContextKey, () => serialized, captureWorkOperation()).catch(() => undefined)
  }, [activePracticeSession?.sessionId, captureWorkOperation, mode, resumeHydrated, selectedDrawing, selectedLesson.id, uploadedImage])

  // A tile belongs to the render that showed it. A delayed press must never borrow the generation
  // of a later Clear all, even if the clear failed and the automatic refresh is still running.
  const openPreviousWorkSession = useCallback((session: SavedPracticeSession) => {
    const operationGeneration = workOperationGeneration
    if (!isWorkOperationCurrent(operationGeneration)) return
    void preparePracticeSessionForOpen(session).then((readySession) => {
      if (!readySession || operationGeneration !== previousWorkOperationGenerationRef.current || drawingPreferencesClearInProgressRef.current) return
      applyPracticeSource(readySession.source)
      latestPracticeSessionRef.current = readySession
      setActivePracticeSession(readySession)
      setMode('practice')
    })
  }, [applyPracticeSource, isWorkOperationCurrent, preparePracticeSessionForOpen, workOperationGeneration])

  const startFreshFromPreviousWork = useCallback((session: SavedPracticeSession) => {
    const operationGeneration = workOperationGeneration
    if (!isWorkOperationCurrent(operationGeneration)) return
    void preparePracticeSourceForOpen(session.source).then((source) => {
      if (!source || operationGeneration !== previousWorkOperationGenerationRef.current || drawingPreferencesClearInProgressRef.current) return
      applyPracticeSource(source)
      latestPracticeSessionRef.current = null
      setActivePracticeSession(null)
      setMode('practice')
    })
  }, [applyPracticeSource, isWorkOperationCurrent, preparePracticeSourceForOpen, workOperationGeneration])

  const duplicatePreviousWorkSession = useCallback((session: SavedPracticeSession) => {
    const operationGeneration = workOperationGeneration
    if (!isWorkOperationCurrent(operationGeneration)) return
    const now = new Date().toISOString()
    const copiedSession: SavedPracticeSession = {
      ...session,
      sessionId: createPracticeSessionId(),
      title: `${session.title} copy`,
      createdAt: now,
      updatedAt: now,
      strokes: session.strokes.map((stroke) => ({ ...stroke, dasharray: stroke.dasharray ? [...stroke.dasharray] : undefined })),
      stickers: session.stickers.map((sticker) => ({ ...sticker })),
    }

    void savePreviousWorkSession(copiedSession, () => isWorkOperationCurrent(operationGeneration))
      .then(() => {
        if (operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current) {
          setPreviousWorkSessions((current) => [copiedSession, ...current.filter((item) => item.sessionId !== copiedSession.sessionId)])
        }
      })
      .catch(() => {
        if (operationGeneration === previousWorkOperationGenerationRef.current && !drawingPreferencesClearInProgressRef.current) Alert.alert('Could not duplicate work', 'Try again in a moment.')
      })
  }, [isWorkOperationCurrent, workOperationGeneration])

  // A Clear all in between makes the work behind an open check obsolete.
  const removal = useRemovalCheck(`${mode}-${workOperationGeneration}`)
  const { open: openRemoval } = removal
  const openRecentlyDeleted = useCallback(() => {
    // A restored lesson brings its step back, so the copy kept here is read again afterwards.
    householdStatusRef.current.progress = 'failed'
    recentlyDeletedOpenRef.current = true
    router.push('/recently-deleted')
  }, [])

  const deletePreviousWork = useCallback((session: SavedPracticeSession) => {
    const operationGeneration = workOperationGeneration
    if (!isWorkOperationCurrent(operationGeneration)) return
    openRemoval(async () => ({
      title: session.title,
      kept: isWorthKeeping(session, 'delete'),
      async remove(isCurrent) {
        const stillCurrent = () => isCurrent() && isWorkOperationCurrent(operationGeneration)
        if (!stillCurrent()) return 'failed'
        const preservedGuideUris = [uploadedImage?.uri].filter((uri): uri is string => Boolean(uri))
        try {
          const { imageCleanupPending } = await deletePreviousWorkSession(session.sessionId, preservedGuideUris, stillCurrent, {
            session, reason: 'delete', isApproved: (stored) => stored !== null && drawingSignature(stored) === drawingSignature(session),
          })
          if (!isWorkOperationCurrent(operationGeneration)) return 'done'
          setPreviousWorkSessions((current) => current.filter((item) => item.sessionId !== session.sessionId))
          if (activePracticeSession?.sessionId === session.sessionId) setActivePracticeSession(null)
          if (latestPracticeSessionRef.current?.sessionId === session.sessionId) latestPracticeSessionRef.current = null
          if (imageCleanupPending) Alert.alert('Work deleted', 'The saved drawing was removed, but TraceBuddy could not finish deleting one or more private image files. Use Clear local work to retry cleanup.')
          return 'done'
        } catch (error) {
          return removalProblem(error)
        }
      },
    }))
  }, [activePracticeSession, isWorkOperationCurrent, openRemoval, uploadedImage?.uri, workOperationGeneration])

  const deleteAllPreviousWork = useCallback(() => {
    Alert.alert('Clear all local work?', 'This removes all drawings, stamps, favorites, recent picks, lesson progress, stored TraceBuddy images, and tracing preferences on this device. Images already saved to Photos stay there.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Clear all',
        style: 'destructive',
        onPress: () => {
          if (drawingPreferencesClearInProgressRef.current) return
          drawingPreferencesClearInProgressRef.current = true
          setDrawingPreferencesClearInProgress(true)
          previousWorkOperationGenerationRef.current += 1
          setWorkOperationGeneration(previousWorkOperationGenerationRef.current)
          const resumePersistenceWasEnabled = resumePersistenceEnabledRef.current
          resumePersistenceEnabledRef.current = false
          resumeRecoveryRef.current = false
          // The cached editor drawing is stale from here on. Only a proven precommit failure gives it back.
          const cachedEditor = beginLegacyClear(latestPracticeSessionRef)
          setPreviousWorkSessions([])
          setPreviousWorkProblem(null)
          setActivePracticeSession(null)
          let clearFailed = false
          // Once the marker is durable the clear will finish (now or on the next read), so everything this screen
          // still holds from before it is stale: favorites, recents, progress, lesson, picture, setup and Back.
          const resetHousehold = () => {
            latestPracticeSessionRef.current = null
            setActivePracticeSession(null)
            setUploadedImage(null)
            setSelectedDrawing(drawings[0])
            drawingPreferencesRef.current = { ...emptyDrawingPreferences }
            setDrawingPreferences({ ...emptyDrawingPreferences })
            setDrawingPreferencesMessage('')
            learningProgressRef.current = { ...emptyLearningProgress, stepByLessonId: {} }
            setLearningProgress({ ...emptyLearningProgress, stepByLessonId: {} })
            setLearningProgressMessage('')
            setSelectedLesson(guidedLessons[0])
            activityInteractionRef.current = true
            setSelectedActivityId(familyActivities[0].id)
            setActivityStorageMessage('')
            modeInteractionRef.current = true
            setTraceSurfaceState('camera')
            setTraceModeMessage('')
            resumeSessionIdRef.current = null
            navigationRef.current = { current: 'picker', history: [] }
            parentSetupSeenRef.current = false
            setCameraPromptAllowed(false)
            setSavedAlignment(null)
            setChildTraceMode(false)
            setMode('picker')
          }
          void deleteAllPreviousWorkSessions()
            .then(({ imageCleanupPending }) => {
              householdStatusRef.current = { preferences: 'ready', progress: 'ready' }
              resetHousehold()
              if (imageCleanupPending) Alert.alert('Drawings cleared', 'Saved drawings were removed, but TraceBuddy could not finish deleting one or more private image files. Use Clear local work again to retry cleanup.')
            })
            .catch((error: unknown) => {
              clearFailed = true
              // A damaged earlier marker that couldn't be replaced keeps its own reason through every retry.
              const damagedMarker = isLibraryReplayRepairError(error) && error.reason === 'corrupt-clear-marker'
              setPreviousWorkProblem({ reason: damagedMarker ? 'corrupt-clear-marker' : 'pending-operation' })
              setActivePracticeSession(cachedEditor.settle(error))
              if (clearRemovedNothing(error)) {
                // Nothing was removed: keep saving the current work as before.
                resumePersistenceEnabledRef.current = resumePersistenceWasEnabled
                Alert.alert('Could not clear local work', isLibraryReplayRepairError(error) && error.reason === 'clear-unreadable-drawing'
                  ? 'A drawing couldn’t be read, so nothing was removed. Try Clear all again. If it keeps happening, restart this device and try once more.'
                  : 'Nothing was removed. Check that there’s space on this device, then try Clear all again.')
              } else {
                // Empty lists are authoritative only after confirmation. If the marker is damaged or
                // unverified, wait for a fresh read before editing either list, even after Back.
                const needsRead = damagedMarker || (isLibraryReplayRepairError(error) && error.reason === 'clear-unverified')
                const status = needsRead ? 'loading' : 'ready'
                householdStatusRef.current = { preferences: status, progress: status }
                resetHousehold()
                resumeRecoveryRef.current = true
                navigationRef.current = { current: 'gallery', history: ['picker'] }
                setMode('gallery')
                Alert.alert('Could not clear local work', damagedMarker
                  ? 'TraceBuddy can’t tell how far an earlier Clear all got on this device, so your drawings stay on hold. Nothing more was removed.'
                  : 'TraceBuddy couldn’t confirm whether Clear all finished. Check My drawings again to see what’s still on this device.')
              }
            })
            .finally(() => {
              drawingPreferencesClearInProgressRef.current = false
              setDrawingPreferencesClearInProgress(false)
              if (clearFailed) refreshPreviousWork()
            })
        },
      },
    ])
  }, [refreshPreviousWork])

  const handlePracticeSessionSaved = useCallback((session: SavedPracticeSession, operationGeneration: number) => {
    const isCurrent = () => isWorkOperationCurrent(operationGeneration)
    if (!isCurrent()) return
    setPreviousWorkSessions((current) => [session, ...current.filter((item) => item.sessionId !== session.sessionId)])
    resumeSessionIdRef.current = session.sessionId
    latestPracticeSessionRef.current = session
    const serialized = serializeResumeContext({ ...resumeContextRef.current, sessionId: session.sessionId, source: session.source, history: navigationRef.current.history })
    void writeLocalSetting(resumeContextKey, () => serialized, isCurrent).catch(() => undefined)
  }, [isWorkOperationCurrent])

  const handlePracticeSessionDeleted = useCallback((sessionId: string) => {
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    resumeSessionIdRef.current = null
    setPreviousWorkSessions((current) => current.filter((item) => item.sessionId !== sessionId))
  }, [])

  const openGuidedLesson = useCallback((lesson: GuidedLesson) => {
    setSelectedLesson(lesson)
    setMode('learn')
  }, [])

  const changeGuidedLessonStep = useCallback((stepIndex: number) => {
    saveLearningProgress(updateLearningStep(learningProgressRef.current, selectedLesson, stepIndex))
  }, [saveLearningProgress, selectedLesson])

  const finishGuidedLesson = useCallback(() => {
    saveLearningProgress(completeGuidedLesson(learningProgressRef.current, selectedLesson))
  }, [saveLearningProgress, selectedLesson])

  const openGuidedLessonStep = useCallback((surface: TraceSurface) => {
    const stepIndex = learningProgressRef.current.stepByLessonId[selectedLesson.id] ?? 0
    const drawing = guidedLessonStepDrawing(selectedLesson, stepIndex)
    const abandonedUploadUri = uploadedImage?.uri
    setSelectedDrawing(drawing)
    setUploadedImage(null)
    if (abandonedUploadUri) cleanupStoredImageUrisIfUnusedBestEffort([abandonedUploadUri])
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    setTraceSurface(surface)
    setMode(surface === 'screen' ? 'practice' : 'trace')
    if (surface === 'camera') maybeOpenParentSetup()
    setControlsOpen(true)
    resetOverlay()
  }, [setTraceSurface, maybeOpenParentSetup, resetOverlay, selectedLesson, uploadedImage])

  const openGuidedWords = useCallback((value: string) => {
    const safeText = sanitizeTraceText(value)
    if (!safeText) {
      Alert.alert('Add words to practice', 'Type a name, word, number, or short phrase first.')
      return
    }
    const drawing = createTextDrawing(safeText)
    const abandonedUploadUri = uploadedImage?.uri
    setSelectedDrawing(drawing)
    setUploadedImage(null)
    if (abandonedUploadUri) cleanupStoredImageUrisIfUnusedBestEffort([abandonedUploadUri])
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    setTraceSurface('screen')
    setMode('practice')
    resetOverlay()
  }, [setTraceSurface, resetOverlay, uploadedImage])

  const openFamilyActivity = useCallback((activity: FamilyActivity, surface: TraceSurface) => {
    const drawing = drawingForFamilyActivity(activity)
    const abandonedUploadUri = uploadedImage?.uri
    const nextPreferences = addRecentDrawing(drawingPreferencesRef.current, drawing.id)
    if (nextPreferences !== drawingPreferencesRef.current) saveDrawingPreferences(nextPreferences)
    setSelectedDrawing(drawing)
    setUploadedImage(null)
    if (abandonedUploadUri) cleanupStoredImageUrisIfUnusedBestEffort([abandonedUploadUri])
    latestPracticeSessionRef.current = null
    setActivePracticeSession(null)
    setTraceSurface(surface)
    setMode(surface === 'screen' ? 'practice' : 'trace')
    if (surface === 'camera') maybeOpenParentSetup()
    setControlsOpen(true)
    resetOverlay()
  }, [setTraceSurface, maybeOpenParentSetup, resetOverlay, saveDrawingPreferences, uploadedImage])

  const printDrawingWorksheet = useCallback(
    /** Opens the native print sheet while treating an explicit iOS dismissal as cancellation. */
    async (drawing: Drawing, options: WorksheetOptions = {}) => {
      if (worksheetActionInProgressRef.current) return
      worksheetActionInProgressRef.current = true
      try {
        await Print.printAsync({ html: buildWorksheetHtml(drawing, options) })
      } catch (error) {
        if (isDismissedPrintSheet(error, Platform.OS)) return
        Alert.alert('Could not print worksheet', 'Try again in a moment or share the PDF instead.')
      } finally {
        worksheetActionInProgressRef.current = false
      }
    },
    [],
  )

  const shareDrawingWorksheet = useCallback(async (drawing: Drawing, options: WorksheetOptions = {}) => {
    if (worksheetActionInProgressRef.current) return
    worksheetActionInProgressRef.current = true
    try {
      const available = await Sharing.isAvailableAsync()
      if (!available) {
        Alert.alert('Sharing is unavailable', 'This device cannot open the share sheet right now. Try Print instead.')
        return
      }
      const file = await Print.printToFileAsync({ html: buildWorksheetHtml(drawing, options) })
      await Sharing.shareAsync(file.uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: `Share ${options.title ?? drawing.name} worksheet` })
    } catch {
      Alert.alert('Could not share worksheet', 'Try again in a moment.')
    } finally {
      worksheetActionInProgressRef.current = false
    }
  }, [])

  const openInfoPage = useCallback(async (url: string, label: string) => {
    try {
      await Linking.openURL(url)
    } catch {
      Alert.alert(`Could not open ${label}`, 'Check your internet connection and try again.')
    }
  }, [])

  const focusParentHelpClose = useCallback(() => {
    requestAnimationFrame(() => {
      const closeButtonHandle = findNodeHandle(parentHelpCloseRef.current)
      if (closeButtonHandle) AccessibilityInfo.setAccessibilityFocus(closeButtonHandle)
    })
  }, [])

  useEffect(() => {
    const labels: Record<ScreenMode, string> = {
      picker: 'Picture picker',
      gallery: 'My drawings',
      together: 'Together activities',
      learn: 'Guided learning',
      trace: 'Camera tracing',
      ar: 'Paper Lock tracing',
      practice: 'On-screen practice',
    }
    AccessibilityInfo.announceForAccessibility(labels[mode])
    const closeTask = requestAnimationFrame(() => setParentHelpOpen(false))
    return () => cancelAnimationFrame(closeTask)
  }, [mode])

  if (!resumeHydrated || !modeHydrated) return <View style={[styles.appShell, { justifyContent: 'center', alignItems: 'center' }]}><Text style={{ color: palette.ink }}>Opening your drawing…</Text></View>

  if (mode === 'gallery') return <View style={[styles.appShell, { paddingTop: insets.top + 8, paddingBottom: insets.bottom, paddingLeft: insets.left + 12, paddingRight: insets.right + 12 }]}>
    <StatusBar style="dark" />
    <Pressable style={styles.familyBackButton} onPress={navigateBack} accessibilityRole="button"><Text style={styles.familyBackButtonText}>‹ Back</Text></Pressable>
    {previousWorkProblem && <View style={{ padding: 16, gap: 12 }} accessibilityLiveRegion="polite">
      <Text style={styles.previousWorkEmpty}>{legacyGalleryProblemText(previousWorkProblem, orderedSessions.length > 0)}</Text>
      <Pressable style={styles.familyPrimaryAction} disabled={drawingPreferencesClearInProgress} onPress={refreshPreviousWork} accessibilityRole="button"><Text style={styles.familyPrimaryActionText}>Try again</Text></Pressable>
    </View>}
    {orderedSessions.length === 0 && !previousWorkProblem && !drawingPreferencesClearInProgress && <View style={{ padding: 16, gap: 12 }}><Text style={styles.previousWorkEmpty}>Your drawings will appear here</Text><Pressable style={styles.familyPrimaryAction} onPress={() => setMode('picker')} accessibilityRole="button"><Text style={styles.familyPrimaryActionText}>Pictures</Text></Pressable></View>}
    <PreviousWorkSection grid sessions={orderedSessions} disabled={drawingPreferencesClearInProgress} onResume={openPreviousWorkSession} onStartFresh={startFreshFromPreviousWork} onDuplicate={duplicatePreviousWorkSession} onDelete={deletePreviousWork} onDeleteAll={deleteAllPreviousWork} onRecentlyDeleted={openRecentlyDeleted} />
    <RemovalSheet check={removal} action="delete" />
  </View>

  if (mode === 'picker') {
    return (
      <View style={styles.appShell}>
        <StatusBar style="dark" />
        <Modal visible={parentHelpOpen} transparent animationType="fade" onShow={focusParentHelpClose} onRequestClose={() => setParentHelpOpen(false)}>
          <Pressable style={styles.parentHelpBackdrop} onPress={() => setParentHelpOpen(false)} accessible={false} accessibilityViewIsModal>
            <ScrollView contentContainerStyle={[styles.parentHelpScroll, { paddingBottom: insets.bottom + 8 }]}>
              <Pressable style={styles.parentHelpCard} onPress={(event) => event.stopPropagation()} accessible={false}>
                <View style={styles.parentHelpHeading}>
                  <View style={styles.parentHelpHeadingCopy}>
                    <Text style={styles.parentHelpEyebrow}>PARENT HELP</Text>
                    <Text style={styles.parentHelpTitle}>Choose the simplest path for today.</Text>
                  </View>
                  <Pressable ref={parentHelpCloseRef} style={styles.parentHelpClose} onPress={() => setParentHelpOpen(false)} accessibilityRole="button" accessibilityLabel="Close parent help">
                    <Text style={styles.parentHelpCloseText}>×</Text>
                  </Pressable>
                </View>
                <Text style={styles.parentHelpIntro}>There are no scores or wrong answers. Use a stand for paper, or draw with a finger or stylus on this device.</Text>
                <View style={styles.parentHelpSteps}>
                  <View style={styles.parentHelpStep}><Text style={styles.parentHelpStepNumber}>1</Text><Text style={styles.parentHelpStepText}>{parentModeHelp(arSupported)}</Text></View>
                  <View style={styles.parentHelpStep}><Text style={styles.parentHelpStepNumber}>2</Text><Text style={styles.parentHelpStepText}>Pick any picture, word, or local image.</Text></View>
                  <View style={styles.parentHelpStep}><Text style={styles.parentHelpStepNumber}>3</Text><Text style={styles.parentHelpStepText}>Align and lock the guide, then draw at your own pace.</Text></View>
                </View>
                <View style={styles.parentHelpPrivacy}>
                  <Text style={styles.parentHelpPrivacyTitle}>Your family’s work stays on this device.</Text>
                  <Text style={styles.parentHelpPrivacyText}>TraceBuddy has no account, ads, analytics, or cloud upload.</Text>
                </View>
                <View style={styles.parentHelpLinks}>
                  <Pressable style={styles.parentHelpLink} onPress={() => { void openInfoPage(supportUrl, 'support') }} accessibilityRole="link"><Text style={styles.parentHelpLinkText}>Support & tips</Text></Pressable>
                  <Pressable style={styles.parentHelpLink} onPress={() => { void openInfoPage(privacyUrl, 'privacy policy') }} accessibilityRole="link"><Text style={styles.parentHelpLinkText}>Privacy policy</Text></Pressable>
                </View>
              </Pressable>
            </ScrollView>
          </Pressable>
        </Modal>
        <FlatList
          ref={pickerListRef}
          onContentSizeChange={() => { pickerListRef.current?.scrollToOffset({ offset: pickerScrollRef.current, animated: false }) }}
          onScroll={(event) => { pickerScrollRef.current = event.nativeEvent.contentOffset.y }}
          scrollEventThrottle={16}
          data={visibleDrawings}
          numColumns={2}
          keyExtractor={(item) => item.id}
          columnWrapperStyle={styles.cardRow}
          contentContainerStyle={[styles.pickerContent, { paddingTop: insets.top + 18, paddingBottom: insets.bottom + 32 }]}
          ListHeaderComponent={(
            <View>
              {continueTarget && <View style={[styles.heroCard, { flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'center' }]}>
                <View style={{ width: 104, height: 104 }}><SavedDrawingPreview session={continueTarget} /></View>
                <View style={{ flex: 1, minWidth: 160, gap: 6 }}><Text style={styles.previousWorkName}>{continueTarget.title}</Text><Pressable style={[styles.familyPrimaryAction, { minHeight: 56 }]} onPress={() => openPreviousWorkSession(continueTarget)} accessibilityRole="button" accessibilityLabel={`Continue ${continueTarget.title}`}><Text style={styles.familyPrimaryActionText}>Continue</Text></Pressable><Pressable style={styles.familySecondaryAction} onPress={() => setMode('gallery')} accessibilityRole="button"><Text style={styles.familySecondaryActionText}>My drawings</Text></Pressable></View>
              </View>}
              <View style={[styles.heroCard, { padding: 12 }]}>
                <View style={[styles.heroBadgeRow, { flexWrap: 'wrap' }]}>
                  <View style={styles.brandMark}>
                    <TraceIcon />
                  </View>
                  <Text style={[styles.eyebrow, styles.heroBadgeEyebrow]}>TraceBuddy</Text>
                  <Pressable style={styles.parentHelpButton} onPress={() => setMode('gallery')} accessibilityRole="button"><Text style={styles.parentHelpButtonText}>My drawings</Text></Pressable>
                  <Pressable style={styles.parentHelpButton} onPress={() => setParentHelpOpen(true)} accessibilityRole="button">
                    <Text style={styles.parentHelpButtonText}>Parent help</Text>
                  </Pressable>
                </View>
                <Text style={styles.heroTitle}>Pictures</Text>

                <ARTraceSurfaceSelector value={traceSurface} onChange={setTraceSurface} />
                {traceModeMessage ? <Text style={styles.preferenceMessage} accessibilityLiveRegion="polite">{traceModeMessage}</Text> : null}
                <Pressable style={styles.familySecondaryAction} onPress={() => setSecondaryActionsOpen((open) => !open)} accessibilityRole="button" accessibilityState={{ expanded: secondaryActionsOpen }}><Text style={styles.familySecondaryActionText}>Write a name · Use a photo {secondaryActionsOpen ? '−' : '+'}</Text></Pressable>
                {secondaryActionsOpen && <View>
                <View style={styles.customTextCard}>
                  <View style={styles.customTextCopy}>
                    <Text style={styles.customTextTitle}>Write your own words</Text>
                    <Text style={styles.customTextSmall}>Names, ABCs, numbers, or short phrases.</Text>
                  </View>
                  <TextInput
                    value={customText}
                    onChangeText={setCustomText}
                    placeholder="Stassie, ABC, I love Guam"
                    placeholderTextColor={palette.placeholder}
                    style={styles.customTextInput}
                    returnKeyType="done"
                    maxLength={48}
                  />
                  <Pressable style={styles.customTextButton} onPress={openTraceWithCustomText} accessibilityRole="button">
                    <Text style={styles.customTextButtonText}>Trace words</Text>
                  </Pressable>
                </View>
                <Pressable style={styles.uploadPill} onPress={pickLocalImage} disabled={isPickingImage} accessibilityRole="button" accessibilityLabel="Upload a local photo or drawing">
                  <ImageIcon />
                  <View style={styles.uploadCopy}>
                    <Text style={styles.uploadTitle}>{isPickingImage ? 'Opening photos' : 'Upload your own'}</Text>
                    <Text style={styles.uploadSmall}>Local photo or drawing</Text>
                  </View>
                </Pressable>
                </View>}
              </View>

              {orderedSessions.length > 0 && <View style={{ marginBottom: 12, gap: 8 }}>
                <Pressable style={[styles.familySecondaryAction, { flexDirection: 'row', justifyContent: 'space-between' }]} onPress={() => setMode('gallery')} accessibilityRole="button"><Text style={styles.familySecondaryActionText}>My drawings</Text><Text style={styles.familySecondaryActionText}>See all ›</Text></Pressable>
                <FlatList horizontal data={orderedSessions.slice(0, 10)} keyExtractor={(session) => session.sessionId} showsHorizontalScrollIndicator contentContainerStyle={{ gap: 8, paddingBottom: 8 }} renderItem={({ item: session }) => <Pressable style={{ width: 112, gap: 4 }} onPress={() => openPreviousWorkSession(session)} accessibilityRole="button" accessibilityLabel={`Resume ${session.title}`}><View style={{ height: 112 }}><SavedDrawingPreview session={session} /></View><Text style={styles.previousWorkMeta} numberOfLines={2}>{session.title}</Text></Pressable>} />
              </View>}

              <View style={styles.discoveryPanel}>
                <View style={styles.discoveryHeading}>
                  <View style={styles.discoveryHeadingCopy}>


                  </View>
                  <Pressable
                    style={[styles.favoritesFilter, favoritesOnly && styles.favoritesFilterActive]}
                    onPress={() => setFavoritesOnly((current) => !current)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: favoritesOnly }}
                    accessibilityLabel={`Show favorites only. ${drawingPreferences.favoriteIds.length} favorites.`}
                  >
                    <Text style={[styles.favoritesHeart, favoritesOnly && styles.favoritesFilterTextActive]}>♥</Text>
                    <Text style={[styles.favoritesFilterText, favoritesOnly && styles.favoritesFilterTextActive]}>Favorites</Text>
                    <View style={styles.favoritesCount}><Text style={styles.favoritesCountText}>{drawingPreferences.favoriteIds.length}</Text></View>
                  </Pressable>
                </View>

                <Text style={styles.searchLabel}>Search pictures</Text>
                <TextInput
                  value={drawingQuery}
                  onChangeText={setDrawingQuery}
                  placeholder="Search car, crab, Guam..."
                  placeholderTextColor={palette.placeholder}
                  style={styles.drawingSearchInput}
                  returnKeyType="search"
                  accessibilityLabel="Search pictures"
                />

                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.difficultyStrip}>
                  {drawingDifficultyFilters.map((filter) => {
                    const active = difficulty === filter.id
                    return (
                      <Pressable
                        key={filter.id}
                        onPress={() => setDifficulty(filter.id)}
                        style={[styles.difficultyChip, active && styles.difficultyChipActive]}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                      >
                        <Text style={[styles.difficultyChipText, active && styles.difficultyChipTextActive]}>{filter.label}</Text>
                      </Pressable>
                    )
                  })}
                </ScrollView>

                {recentDrawings.length > 0 && (
                  <View style={styles.recentPicks}>
                    <Text style={styles.recentPicksLabel}>RECENT</Text>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.recentPicksStrip}>
                      {recentDrawings.map((drawing) => (
                        <Pressable key={drawing.id} style={styles.recentPick} disabled={drawingPreferencesClearInProgress} onPress={() => openTraceWithDrawing(drawing)} accessibilityRole="button" accessibilityLabel={`Trace recent picture ${drawing.name}`}>
                          <Text style={styles.recentPickText}>{drawing.name}</Text>
                        </Pressable>
                      ))}
                    </ScrollView>
                  </View>
                )}
                {drawingPreferencesMessage ? <Text style={styles.preferenceMessage} accessibilityLiveRegion="polite">{drawingPreferencesMessage}</Text> : null}
              </View>

              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.categoryStrip}>
                {drawingCategories.map((category) => {
                  const active = activeCategory === category.id
                  return (
                    <Pressable
                      key={category.id}
                      onPress={() => setActiveCategory(category.id)}
                      style={[styles.categoryChip, active && styles.categoryChipActive]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${category.label}, ${categoryCounts[category.id] ?? 0} templates`}
                    >
                      <Text style={[styles.categoryText, active && styles.categoryTextActive]}>{category.label}</Text>
                      <View style={[styles.categoryCount, active && styles.categoryCountActive]}>
                        <Text style={styles.categoryCountText}>{categoryCounts[category.id] ?? 0}</Text>
                      </View>
                    </Pressable>
                  )
                })}
              </ScrollView>

              <Text style={styles.templateCount}>Showing {visibleDrawings.length} of {drawings.length} {visibleDrawings.length === 1 ? 'template' : 'templates'}.</Text>
            </View>
          )}
          ListEmptyComponent={(
            <View style={styles.drawingEmptyState}>
              <Text style={styles.drawingEmptyTitle}>No pictures match those choices yet.</Text>
              <Text style={styles.drawingEmptyCopy}>Try a different word or open up the level and category.</Text>
              <Pressable style={styles.drawingEmptyButton} onPress={clearDrawingFilters} accessibilityRole="button">
                <Text style={styles.drawingEmptyButtonText}>Show all pictures</Text>
              </Pressable>
            </View>
          )}
          ListFooterComponent={(
            <View style={styles.pickerMore} accessibilityLabel="More ways to create">
              <View style={styles.learningCallout}>
                <Text style={styles.learningEyebrow}>LEARN, DON’T JUST COPY</Text>
                <Text style={styles.learningCalloutTitle}>Build a drawing one friendly step at a time.</Text>
                <Text style={styles.learningCalloutCopy}>Eight short lessons teach lines, curves, and picture-building. There are no scores or wrong answers.</Text>
                <View style={styles.learningProgressTrack} accessibilityLabel={`${finishedGuidedLessons} of ${guidedLessons.length} lessons finished`}>
                  <View style={[styles.learningProgressFill, { width: `${(finishedGuidedLessons / guidedLessons.length) * 100}%` }]} />
                </View>
                <Text style={styles.learningProgressText}>{finishedGuidedLessons} of {guidedLessons.length} finished on this phone</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.learningQuickList}>
                  {guidedLessons.slice(0, 4).map((lesson) => (
                    <Pressable key={lesson.id} style={styles.learningQuickCard} onPress={() => openGuidedLesson(lesson)} accessibilityRole="button" accessibilityLabel={`Learn ${lesson.title}, ${lesson.steps.length} steps`}>
                      <View style={styles.learningQuickPreview}><SvgXml xml={guidedLessonPreviewDrawing(lesson).svg} width="100%" height="100%" /></View>
                      <Text style={styles.learningQuickTitle} numberOfLines={2}>{lesson.title}</Text>
                      <Text style={styles.learningQuickMeta}>{lesson.steps.length} steps · {lesson.estimatedMinutes} min</Text>
                      {learningProgress.completedLessonIds.includes(lesson.id) ? <View style={styles.learningCompleteMark}><Text style={styles.learningCompleteMarkText}>✓</Text></View> : null}
                    </Pressable>
                  ))}
                </ScrollView>
                <Pressable style={styles.learningAllButton} onPress={() => openGuidedLesson(guidedLessons[0])} accessibilityRole="button">
                  <Text style={styles.learningAllButtonText}>See all guided lessons</Text>
                </Pressable>
              </View>

              <View style={styles.familyCallout}>
                <Text style={styles.familyCalloutEyebrow}>MAKE SOMETHING TOGETHER</Text>
                <Text style={styles.familyCalloutTitle}>Twelve no-score activities for kids and grown-ups.</Text>
                <Text style={styles.familyCalloutCopy}>Pass the page, invent a story, map a family memory, or make a small gift. Use paper or the screen.</Text>
                <Pressable style={styles.familyCalloutButton} onPress={() => setMode('together')} accessibilityRole="button">
                  <Text style={styles.familyCalloutButtonText}>Open family activities</Text>
                </Pressable>
              </View>

              <View style={styles.localDataFooter}>
                <Text style={styles.localDataFooterText}>Favorites, progress, uploads, and drawings stay on this phone.</Text>
                <Pressable style={styles.localDataFooterButton} disabled={drawingPreferencesClearInProgress} onPress={deleteAllPreviousWork} accessibilityRole="button" accessibilityLabel="Clear all local TraceBuddy work and preferences">
                  <Text style={styles.localDataFooterButtonText}>{drawingPreferencesClearInProgress ? 'Clearing...' : 'Clear local work'}</Text>
                </Pressable>
              </View>

            </View>
          )}
          renderItem={({ item }) => (
            <View
              style={[styles.drawingCard, selectedDrawing.id === item.id && !uploadedImage && styles.drawingCardSelected]}
            >
              <Pressable
                style={styles.drawingCardAction}
                onPress={() => openTraceWithDrawing(item)}
                accessibilityRole="button"
                accessibilityLabel={`${traceSurface === 'screen' ? 'Draw on screen' : traceSurface === 'ar' ? 'Paper Lock Beta' : 'Trace on paper'}: ${item.name}. ${item.difficulty} difficulty. ${item.theme}.`}
              >
                <View style={styles.drawingPreview}>
                  <SvgXml xml={item.svg} width="100%" height="100%" />
                </View>
                <View style={styles.drawingMeta}>
                  <Text style={styles.drawingName} numberOfLines={1}>{item.name}</Text>
                  <Text style={styles.drawingTheme} numberOfLines={1}>{item.theme}</Text>
                </View>
                <Text style={styles.difficultyBadge}>{traceSurface === 'screen' ? 'On screen' : traceSurface === 'ar' ? 'Paper Lock (Beta)' : 'On paper'}</Text>
                <Text style={styles.drawingTheme}>{item.difficulty}</Text>
              </Pressable>
              <View style={styles.drawingExportRow} accessibilityLabel={`${item.name} actions`}>
                <Pressable style={styles.drawingExportButton} onPress={() => { void printDrawingWorksheet(item) }} accessibilityRole="button" accessibilityLabel={`Print ${item.name} worksheet`}>
                  <Text style={styles.drawingExportButtonText}>Print</Text>
                </Pressable>
                <Pressable style={styles.drawingExportButton} onPress={() => { void shareDrawingWorksheet(item) }} accessibilityRole="button" accessibilityLabel={`Share ${item.name} worksheet PDF`}>
                  <Text style={styles.drawingExportButtonText}>PDF</Text>
                </Pressable>
                <Pressable
                  style={[styles.favoriteButton, favoriteIds.has(item.id) && styles.favoriteButtonActive]}
                  disabled={drawingPreferencesClearInProgress}
                  onPress={() => toggleFavorite(item.id)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: favoriteIds.has(item.id) }}
                  accessibilityLabel={`${favoriteIds.has(item.id) ? 'Remove' : 'Add'} ${item.name} ${favoriteIds.has(item.id) ? 'from' : 'to'} favorites`}
                >
                  <Text style={[styles.favoriteButtonText, favoriteIds.has(item.id) && styles.favoriteButtonTextActive]}>♥</Text>
                </Pressable>
              </View>
            </View>
          )}
        />
      </View>
    )
  }

  if (mode === 'together') {
    return (
      <FamilyActivitiesScreen
        insetsTop={insets.top}
        insetsBottom={insets.bottom}
        storageMessage={activityStorageMessage}
        selectedId={selectedActivityId}
        onSelect={chooseFamilyActivity}
        onPractice={(activity) => openFamilyActivity(activity, 'screen')}
        onPaper={(activity) => openFamilyActivity(activity, 'camera')}
        onPrint={(activity) => { void printDrawingWorksheet(drawingForFamilyActivity(activity), familyWorksheetOptions(activity)) }}
        onShare={(activity) => { void shareDrawingWorksheet(drawingForFamilyActivity(activity), familyWorksheetOptions(activity)) }}
        onPicker={navigateBack}
      />
    )
  }

  if (mode === 'learn') {
    return (
      <GuidedLearningScreen
        insetsTop={insets.top}
        insetsBottom={insets.bottom}
        lesson={selectedLesson}
        learningProgress={learningProgress}
        storageMessage={learningProgressMessage}
        onSelectLesson={openGuidedLesson}
        onStepChange={changeGuidedLessonStep}
        onComplete={finishGuidedLesson}
        onPractice={() => openGuidedLessonStep('screen')}
        onPaper={() => openGuidedLessonStep('camera')}
        onPracticeWords={openGuidedWords}
        onPicker={navigateBack}
      />
    )
  }

  if (mode === 'practice') {
    return (
      <PracticeScreen
        insetsTop={insets.top}
        insetsBottom={insets.bottom}
        pictureName={pictureName}
        pictureTheme={pictureTheme}
        selectedDrawing={selectedDrawing}
        uploadedImage={uploadedImage}
        initialSession={activePracticeSession}
        workOperationGeneration={workOperationGeneration}
        isWorkOperationCurrent={isWorkOperationCurrent}
        onSessionSaved={handlePracticeSessionSaved}
        onSessionDeleted={handlePracticeSessionDeleted}
        onPicker={navigateBack}
        onCameraTrace={openCameraTrace}
        onGallery={() => setMode('gallery')}
      />
    )
  }

  if (mode === 'ar') {
    return (
      <ARTraceScreen
        insetsTop={insets.top}
        insetsBottom={insets.bottom}
        pictureName={pictureName}
        pictureTheme={pictureTheme}
        selectedDrawing={selectedDrawing}
        uploadedImage={uploadedImage}
        permissionGranted={Boolean(permission?.granted)}
        canAskPermissionAgain={permission?.canAskAgain !== false}
        requestPermission={requestPermission}
        onPicker={() => setMode('picker')}
        onCameraFallback={openCameraTrace}
        onScreenPractice={openScreenPractice}
      />
    )
  }

  const cameraReady = Boolean(permission?.granted)
  const setupReady = Object.values(setupChecks).every(Boolean)

  return (
    <View style={styles.traceShell}>
      <StatusBar style="light" hidden={childTraceMode} />
      <Modal visible={setupCoachOpen} transparent animationType="fade" onRequestClose={dismissParentSetup}>
        <Pressable style={styles.setupCoachBackdrop} onPress={dismissParentSetup} accessible={false}>
          <ScrollView contentContainerStyle={styles.setupCoachScroll}>
            <Pressable style={styles.setupCoachCard} onPress={(event) => event.stopPropagation()} accessible={false}>
              <Text style={styles.setupCoachTime}>30-SECOND PARENT SETUP</Text>
              <Text style={styles.setupCoachTitle}>Make the tracing space safe and easy.</Text>
              <Text style={styles.setupCoachCopy}>Check these three things before handing the pencil to your child.</Text>
              <View style={styles.setupChecklist}>
                <Pressable style={[styles.setupCheck, setupChecks.stable && styles.setupCheckComplete]} onPress={() => setSetupChecks((current) => ({ ...current, stable: !current.stable }))} accessibilityRole="button" accessibilityState={{ selected: setupChecks.stable }}>
                  <View style={[styles.setupCheckNumber, setupChecks.stable && styles.setupCheckNumberComplete]}><Text style={styles.setupCheckNumberText}>{setupChecks.stable ? '✓' : '1'}</Text></View>
                  <Text style={styles.setupCheckTitle}>Stand is stable</Text>
                  <Text style={styles.setupCheckCopy}>The device cannot tip or fall into the drawing area.</Text>
                </Pressable>
                <Pressable style={[styles.setupCheck, setupChecks.page && styles.setupCheckComplete]} onPress={() => setSetupChecks((current) => ({ ...current, page: !current.page }))} accessibilityRole="button" accessibilityState={{ selected: setupChecks.page }}>
                  <View style={[styles.setupCheckNumber, setupChecks.page && styles.setupCheckNumberComplete]}><Text style={styles.setupCheckNumberText}>{setupChecks.page ? '✓' : '2'}</Text></View>
                  <Text style={styles.setupCheckTitle}>Whole page is visible</Text>
                  <Text style={styles.setupCheckCopy}>Move the device higher until all four paper edges are in view.</Text>
                </Pressable>
                <Pressable style={[styles.setupCheck, setupChecks.light && styles.setupCheckComplete]} onPress={() => setSetupChecks((current) => ({ ...current, light: !current.light }))} accessibilityRole="button" accessibilityState={{ selected: setupChecks.light }}>
                  <View style={[styles.setupCheckNumber, setupChecks.light && styles.setupCheckNumberComplete]}><Text style={styles.setupCheckNumberText}>{setupChecks.light ? '✓' : '3'}</Text></View>
                  <Text style={styles.setupCheckTitle}>Light is even</Text>
                  <Text style={styles.setupCheckCopy}>Avoid dark shadows, glare, and a bright window behind the page.</Text>
                </Pressable>
              </View>
              <View style={styles.setupCoachActions}>
                <Pressable style={styles.setupCoachSecondary} onPress={dismissParentSetup} accessibilityRole="button"><Text style={styles.setupCoachSecondaryText}>Close for now</Text></Pressable>
                <Pressable style={[styles.setupCoachPrimary, !setupReady && styles.lessonButtonDisabled]} disabled={!setupReady} onPress={finishParentSetup} accessibilityRole="button"><Text style={styles.setupCoachPrimaryText}>Ready to align</Text></Pressable>
              </View>
            </Pressable>
          </ScrollView>
        </Pressable>
      </Modal>

      {childTraceMode ? (
        <HoldToExit insetsTop={insets.top} insetsRight={insets.right} onExit={() => setChildTraceMode(false)} />
      ) : null}
      {cameraReady ? (
        <CameraView style={StyleSheet.absoluteFill} facing="back" autofocus="on" />
      ) : (
        <View style={styles.cameraFallback}>
          <View style={styles.fakePaper} />
          <Text style={styles.cameraFallbackTitle}>Camera permission needed</Text>
          <Text style={styles.cameraFallbackCopy}>TraceBuddy uses the camera only to show your paper under the overlay.</Text>
          <Pressable style={styles.cameraRetryButton} onPress={() => requestPermission()} accessibilityRole="button">
            <Text style={styles.cameraRetryText}>Start camera</Text>
          </Pressable>
        </View>
      )}

      {!childTraceMode ? <View style={[styles.traceHeader, styles.pointerBoxNone, { paddingTop: insets.top + 12 }]}>
        <Pressable style={styles.headerButton} onPress={navigateBack} accessibilityRole="button" accessibilityLabel="Go back">
          <BackIcon />
          <Text style={styles.headerButtonText}>‹ Back</Text>
        </Pressable>
        <View style={styles.traceTitleCard}>
          <Text style={styles.traceTitle} numberOfLines={1}>{pictureName}</Text>
          <Text style={styles.traceSubtitle} numberOfLines={1}>{pictureTheme} · {overlayLocked ? 'Locked' : 'Drag to move'}</Text>
        </View>
        <Pressable style={styles.iconButton} onPress={() => { setOverlayLocked((locked) => !locked) }} accessibilityRole="button" accessibilityLabel={overlayLocked ? 'Unlock overlay' : 'Lock overlay'}>
          {overlayLocked ? <LockIcon /> : <UnlockIcon />}
        </Pressable>
      </View> : null}

      <View
        style={[
          styles.overlayWrap,
          {
            left: (width - overlayWidth) / 2,
            top: (height - overlayHeight) / 2 - 24,
            width: overlayWidth,
            height: overlayHeight,
            opacity: transform.opacity,
            transform: [
              { translateX: transform.x },
              { translateY: transform.y },
              { scale: transform.scale },
              { rotate: `${transform.rotation}deg` },
            ],
          },
          overlayLocked && styles.overlayWrapLocked,
          styles.pointerBoxOnly,
        ]}
        onStartShouldSetResponder={shouldStartOverlayDrag}
        onMoveShouldSetResponder={shouldStartOverlayDrag}
        onResponderGrant={startOverlayDrag}
        onResponderMove={moveOverlayDrag}
        onResponderRelease={endOverlayDrag}
        onResponderTerminate={endOverlayDrag}
      >
        {uploadedImage ? (
          <Image source={{ uri: uploadedImage.uri }} style={styles.uploadedOverlayImage} resizeMode="contain" />
        ) : (
          <SvgXml xml={selectedDrawing.svg} width="100%" height="100%" />
        )}
      </View>

      {!childTraceMode ? <View style={[styles.traceControls, styles.pointerBoxNone, { paddingBottom: insets.bottom + 12 }]}>
        {!controlsOpen ? (
          <Pressable style={styles.openControlsButton} onPress={() => setControlsOpen(true)} accessibilityRole="button">
            <Text style={styles.openControlsText}>Adjust drawing</Text>
          </Pressable>
        ) : (
          <ScrollView style={[styles.controlsSheet, { maxHeight: Math.min(650, height * 0.78) }]} contentContainerStyle={styles.controlsSheetContent} showsVerticalScrollIndicator={false}>
            <View style={styles.sheetHandle} />
            <View style={styles.controlsHeader}>
              <View>
                <Text style={styles.controlsTitle}>Adjust drawing</Text>
                <Text style={styles.controlsStatus}>{overlayLocked ? 'Locked. Unlock to change the guide.' : 'Drag the overlay or use precise nudges.'}</Text>
              </View>
              <View style={styles.controlsHeaderActions}>
                <Pressable style={styles.hideButton} onPress={() => setSetupCoachOpen(true)} accessibilityRole="button">
                  <Text style={styles.hideButtonText}>Setup</Text>
                </Pressable>
                <Pressable style={styles.hideButton} onPress={() => setControlsOpen(false)} accessibilityRole="button">
                  <Text style={styles.hideButtonText}>Hide</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.traceSetupTools}>
              <Text style={styles.controlLabel}>Page orientation</Text>
              <View style={styles.controlRow}>
                <Pressable style={styles.controlButton} disabled={overlayLocked} onPress={() => applyPagePreset('portrait')} accessibilityRole="button"><Text style={styles.controlButtonText}>Portrait</Text></Pressable>
                <Pressable style={styles.controlButton} disabled={overlayLocked} onPress={() => applyPagePreset('landscape')} accessibilityRole="button"><Text style={styles.controlButtonText}>Landscape</Text></Pressable>
              </View>
            </View>

            <View style={styles.controlGrid}>
              <ControlGroup label="Opacity">
                <ControlButton disabled={overlayLocked} label="Less" onPress={decreaseOpacity} />
                <ControlValue value={`${Math.round(transform.opacity * 100)}%`} />
                <ControlButton disabled={overlayLocked} label="More" onPress={increaseOpacity} />
              </ControlGroup>

              <ControlGroup label="Size">
                <ControlButton disabled={overlayLocked} label="Smaller" onPress={decreaseScale} />
                <ControlValue value={`${Math.round(transform.scale * 100)}%`} />
                <ControlButton disabled={overlayLocked} label="Larger" onPress={increaseScale} />
              </ControlGroup>

              <ControlGroup label="Rotate">
                <ControlButton disabled={overlayLocked} label="Left" onPress={rotateLeft} />
                <ControlValue value={`${Math.round(transform.rotation)}°`} />
                <ControlButton disabled={overlayLocked} label="Right" onPress={rotateRight} />
              </ControlGroup>
            </View>

            <View style={styles.nudgePanel}>
              <Text style={styles.nudgeTitle}>Nudge</Text>
              <View style={styles.nudgeRowCenter}>
                <ControlButton disabled={overlayLocked} label="Up" onPress={nudgeUp} />
              </View>
              <View style={styles.nudgeRow}>
                <ControlButton disabled={overlayLocked} label="Left" onPress={nudgeLeft} />
                <ControlButton disabled={overlayLocked} label="Down" onPress={nudgeDown} />
                <ControlButton disabled={overlayLocked} label="Right" onPress={nudgeRight} />
              </View>
            </View>

            <View style={styles.alignmentMemoryCard}>
              <View style={styles.alignmentMemoryCopy}>
                <Text style={styles.alignmentMemoryTitle}>Use this setup again</Text>
                <Text style={styles.alignmentMemoryText}>Remember size, position, rotation, and opacity on this phone.</Text>
              </View>
              <View style={styles.alignmentMemoryActions}>
                <Pressable style={styles.alignmentMemoryButton} onPress={saveCurrentAlignment} accessibilityRole="button"><Text style={styles.alignmentMemoryButtonText}>Save</Text></Pressable>
                <Pressable style={[styles.alignmentMemoryButton, !savedAlignment && styles.lessonButtonDisabled]} disabled={!savedAlignment || overlayLocked} onPress={restoreSavedAlignment} accessibilityRole="button"><Text style={styles.alignmentMemoryButtonText}>Resume</Text></Pressable>
              </View>
            </View>

            <View style={styles.actionRow}>
              <Pressable style={[styles.actionButton, overlayLocked && styles.actionButtonActive]} onPress={() => { setOverlayLocked((locked) => !locked) }} accessibilityRole="button">
                <Text style={[styles.actionButtonText, overlayLocked && styles.actionButtonTextActive]}>{overlayLocked ? 'Unlock overlay' : 'Lock overlay'}</Text>
              </Pressable>
              <Pressable style={[styles.actionButton, overlayLocked && styles.lessonButtonDisabled]} disabled={overlayLocked} onPress={resetOverlay} accessibilityRole="button">
                <Text style={styles.actionButtonText}>Reset</Text>
              </Pressable>
              <Pressable style={styles.actionButton} onPress={openScreenPractice} accessibilityRole="button">
                <Text style={styles.actionButtonText}>Screen</Text>
              </Pressable>
            </View>
            <Pressable style={styles.childTraceButton} onPress={startChildTraceMode} accessibilityRole="button">
              <Text style={styles.childTraceButtonText}>Lock and start child trace</Text>
            </Pressable>
          </ScrollView>
        )}
      </View> : null}
    </View>
  )
}

function FamilyActivitiesScreen({
  insetsTop,
  insetsBottom,
  storageMessage,
  selectedId,
  onSelect,
  onPractice,
  onPaper,
  onPrint,
  onShare,
  onPicker,
}: {
  insetsTop: number
  insetsBottom: number
  storageMessage: string
  selectedId: string
  onSelect: (id: string) => void
  onPractice: (activity: FamilyActivity) => void
  onPaper: (activity: FamilyActivity) => void
  onPrint: (activity: FamilyActivity) => void
  onShare: (activity: FamilyActivity) => void
  onPicker: () => void
}) {
  const reduceMotion = useReduceMotion()
  const [featureOffset, setFeatureOffset] = useState(0)
  const scrollRef = useRef<ScrollView | null>(null)
  const activity = familyActivities.find((candidate) => candidate.id === selectedId) ?? familyActivities[0]
  const drawing = drawingForFamilyActivity(activity)
  const toneStyle = activity.tone === 'coral' ? styles.familyToneCoral : activity.tone === 'sky' ? styles.familyToneSky : activity.tone === 'mint' ? styles.familyToneMint : styles.familyToneSun

  return (
    <View style={styles.familyScreen}>
      <StatusBar style="dark" />
      <ScrollView ref={scrollRef} contentContainerStyle={[styles.familyScreenContent, { paddingTop: insetsTop + 18, paddingBottom: insetsBottom + 32 }]}>
        <View style={styles.familyScreenHeader}>
          <Pressable style={styles.familyBackButton} onPress={onPicker} accessibilityRole="button"><Text style={styles.familyBackButtonText}>‹ Back</Text></Pressable>
          <Text style={styles.familyScreenEyebrow}>TOGETHER TIME</Text>
          <Text style={styles.familyScreenTitle}>Draw, talk, and make a memory together.</Text>
          <Text style={styles.familyScreenCopy}>Twelve short invitations for kids, siblings, grandparents, and anyone who wants to join. No scores or wrong answers.</Text>
        </View>

        {storageMessage ? <Text style={styles.preferenceMessage} accessibilityLiveRegion="polite">{storageMessage}</Text> : null}
        <Text style={styles.familyChooseLabel}>CHOOSE AN ACTIVITY</Text>
        <Text style={styles.familyChooseHint}>Swipe to find one that feels fun today.</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.familyActivityGrid} accessibilityLabel="Family activities">
          {familyActivities.map((candidate) => {
            const starter = drawingForFamilyActivity(candidate)
            const selected = candidate.id === activity.id
            return (
              <Pressable key={candidate.id} style={[styles.familyActivityCard, selected && styles.familyActivityCardSelected]} onPress={() => { onSelect(candidate.id); requestAnimationFrame(() => scrollRef.current?.scrollTo({ y: Math.max(0, featureOffset - 8), animated: !reduceMotion })) }} accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={`${candidate.title}, ${candidate.minutes} minutes, ${candidate.people}`}>
                <View style={styles.familyActivityPreview}><SvgXml xml={starter.svg} width="100%" height="100%" /></View>
                <View style={styles.familyActivityCopy}><Text style={styles.familyActivityTitle}>{candidate.title}</Text><Text style={styles.familyActivityMeta}>{candidate.minutes} min · {candidate.people}</Text></View>
              </Pressable>
            )
          })}
        </ScrollView>

        <View style={[styles.familyFeature, toneStyle]} onLayout={(event) => setFeatureOffset(event.nativeEvent.layout.y)}>
          <View style={styles.familyFeaturePreview}><SvgXml xml={drawing.svg} width="100%" height="100%" /></View>
          <Text style={styles.familyInvitation}>{activity.invitation.toUpperCase()}</Text>
          <Text style={styles.familyFeatureTitle}>{activity.title}</Text>
          <Text style={styles.familyFeatureCopy}>{activity.description}</Text>
          <View style={styles.familyMetaRow}><Text style={styles.familyMetaText}>{activity.minutes} min</Text><Text style={styles.familyMetaText}>{activity.people}</Text><Text style={styles.familyMetaText}>{drawing.name}</Text></View>
          <View style={styles.familySteps}>
            {activity.steps.map((step, index) => <View key={step} style={styles.familyStep}><View style={styles.familyStepNumber}><Text style={styles.familyStepNumberText}>{index + 1}</Text></View><Text style={styles.familyStepText}>{step}</Text></View>)}
          </View>
          <View style={styles.familyActionGrid}>
            <Pressable style={styles.familyPrimaryAction} onPress={() => onPractice(activity)} accessibilityRole="button"><Text style={styles.familyPrimaryActionText}>Practice together</Text></Pressable>
            <Pressable style={styles.familySecondaryAction} onPress={() => onPaper(activity)} accessibilityRole="button"><Text style={styles.familySecondaryActionText}>Trace on paper</Text></Pressable>
            <Pressable style={styles.familySecondaryAction} onPress={() => onPrint(activity)} accessibilityRole="button"><Text style={styles.familySecondaryActionText}>Print worksheet</Text></Pressable>
            <Pressable style={styles.familySecondaryAction} onPress={() => onShare(activity)} accessibilityRole="button"><Text style={styles.familySecondaryActionText}>Share PDF</Text></Pressable>
          </View>
        </View>
      </ScrollView>
    </View>
  )
}

function formatPreviousWorkDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Saved work'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function PracticeStickerView({ sticker, selected, frameStyle, onImageLoad, onImageError }: { sticker: PracticeSticker; selected?: boolean; frameStyle: object; onImageLoad?: () => void; onImageError?: () => void }) {
  return (
    <View style={[styles.practiceStickerFrame, frameStyle, { opacity: sticker.opacity, transform: [{ rotate: `${sticker.rotation}deg` }] }, selected && styles.practiceStickerFrameSelected]} pointerEvents="none">
      {sticker.kind === 'image' && sticker.uri ? (
        <Image source={{ uri: sticker.uri }} style={styles.practiceStickerImage} resizeMode="contain" onLoad={onImageLoad} onError={onImageError} />
      ) : sticker.svg ? (
        <SvgXml xml={sticker.svg} width="100%" height="100%" />
      ) : null}
    </View>
  )
}

function percentageStickerFrame(sticker: PracticeSticker) {
  return {
    left: `${sticker.x / 10}%`,
    top: `${sticker.y / 10}%`,
    width: `${sticker.width / 10}%`,
    height: `${sticker.height / 10}%`,
  }
}

function sizedStickerFrame(sticker: PracticeSticker, canvasSize: { width: number; height: number }) {
  return {
    left: (sticker.x / 1000) * canvasSize.width,
    top: (sticker.y / 1000) * canvasSize.height,
    width: (sticker.width / 1000) * canvasSize.width,
    height: (sticker.height / 1000) * canvasSize.height,
  }
}

function GuidedLearningScreen({
  insetsTop,
  insetsBottom,
  lesson,
  learningProgress,
  storageMessage,
  onSelectLesson,
  onStepChange,
  onComplete,
  onPractice,
  onPaper,
  onPracticeWords,
  onPicker,
}: {
  insetsTop: number
  insetsBottom: number
  lesson: GuidedLesson
  learningProgress: LearningProgress
  storageMessage: string
  onSelectLesson: (lesson: GuidedLesson) => void
  onStepChange: (stepIndex: number) => void
  onComplete: () => void
  onPractice: () => void
  onPaper: () => void
  onPracticeWords: (value: string) => void
  onPicker: () => void
}) {
  const [practiceWords, setPracticeWords] = useState('')
  const stepIndex = learningProgress.stepByLessonId[lesson.id] ?? 0
  const step = lesson.steps[stepIndex]
  const lessonFinished = learningProgress.completedLessonIds.includes(lesson.id)
  const stepDrawing = guidedLessonStepDrawing(lesson, stepIndex)

  return (
    <View style={styles.learningScreen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={[styles.learningScreenContent, { paddingTop: insetsTop + 16, paddingBottom: insetsBottom + 36 }]}>
        <View style={styles.learningScreenHeader}>
          <View style={styles.learningHeaderCopy}>
            <Text style={styles.learningEyebrow}>GENTLE GUIDED DRAWING</Text>
            <Text style={styles.learningScreenTitle}>Learn the shapes behind the picture.</Text>
            <Text style={styles.learningScreenLead}>Follow one prompt at a time, then practice that exact step on screen or over real paper.</Text>
          </View>
          <Pressable style={styles.learningBackButton} onPress={onPicker} accessibilityRole="button">
            <Text style={styles.learningBackButtonText}>‹ Back</Text>
          </Pressable>
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.lessonPickerStrip} accessibilityLabel="Guided lessons">
          {guidedLessons.map((candidate) => {
            const selected = candidate.id === lesson.id
            const finished = learningProgress.completedLessonIds.includes(candidate.id)
            return (
              <Pressable key={candidate.id} style={[styles.lessonPickerCard, selected && styles.lessonPickerCardActive]} onPress={() => onSelectLesson(candidate)} accessibilityRole="button" accessibilityState={{ selected }}>
                <View style={styles.lessonPickerPreview}><SvgXml xml={guidedLessonPreviewDrawing(candidate).svg} width="100%" height="100%" /></View>
                <Text style={styles.lessonPickerTitle} numberOfLines={2}>{candidate.title}</Text>
                <Text style={styles.lessonPickerMeta}>{candidate.steps.length} steps · {candidate.estimatedMinutes} min</Text>
                {finished ? <View style={styles.learningCompleteMark}><Text style={styles.learningCompleteMarkText}>✓</Text></View> : null}
              </Pressable>
            )
          })}
        </ScrollView>

        <View style={styles.lessonStageCard}>
          <View style={styles.lessonMetaRow}>
            <Text style={styles.lessonMetaChip}>{lesson.difficulty}</Text>
            <Text style={styles.lessonMetaChip}>{lesson.estimatedMinutes} minutes</Text>
            <Text style={styles.lessonMetaChip}>{lesson.steps.length} steps</Text>
          </View>
          <Text style={styles.learningEyebrow}>{lessonFinished ? 'FINISHED — REVISIT ANYTIME' : `STEP ${stepIndex + 1} OF ${lesson.steps.length}`}</Text>
          <Text style={styles.lessonStageTitle}>{lesson.title}</Text>
          <Text style={styles.lessonStageDescription}>{lesson.description}</Text>
          {lessonFinished ? <View style={styles.lessonFinishedBadge}><Text style={styles.lessonFinishedText}>Finished ✓</Text></View> : null}

          <View style={styles.lessonStepRow} accessibilityLabel={`Step ${stepIndex + 1} of ${lesson.steps.length}`}>
            {lesson.steps.map((candidateStep, index) => (
              <Pressable key={candidateStep.title} style={[styles.lessonStepButton, index < stepIndex && styles.lessonStepButtonVisited, index === stepIndex && styles.lessonStepButtonActive]} onPress={() => onStepChange(index)} accessibilityRole="button" accessibilityState={{ selected: index === stepIndex }} accessibilityLabel={`Go to step ${index + 1}: ${candidateStep.title}`}>
                <Text style={[styles.lessonStepButtonText, index === stepIndex && styles.lessonStepButtonTextActive]}>{index + 1}</Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.lessonPictureCard}>
            <SvgXml xml={stepDrawing.svg} width="100%" height="100%" />
          </View>
          <Text style={styles.lessonPictureNote}>New lines are coral. Earlier lines stay faint.</Text>

          <View style={styles.lessonInstructionCard} accessibilityLiveRegion="polite">
            <View style={styles.lessonInstructionNumber}><Text style={styles.lessonInstructionNumberText}>{stepIndex + 1}</Text></View>
            <Text style={styles.learningEyebrow}>{step.title.toUpperCase()}</Text>
            <Text style={styles.lessonInstructionTitle}>{step.instruction}</Text>
            <Text style={styles.lessonInstructionCopy}>Try the motion in the air first, then make it your own. It does not need to be perfect.</Text>
          </View>

          <View style={styles.lessonActionRow}>
            <Pressable style={[styles.lessonSecondaryButton, stepIndex === 0 && styles.lessonButtonDisabled]} disabled={stepIndex === 0} onPress={() => onStepChange(stepIndex - 1)} accessibilityRole="button">
              <Text style={styles.lessonSecondaryButtonText}>Back</Text>
            </Pressable>
            {stepIndex < lesson.steps.length - 1 ? (
              <Pressable style={styles.lessonPrimaryButton} onPress={() => onStepChange(stepIndex + 1)} accessibilityRole="button">
                <Text style={styles.lessonPrimaryButtonText}>Next step</Text>
              </Pressable>
            ) : (
              <Pressable style={styles.lessonPrimaryButton} onPress={onComplete} accessibilityRole="button">
                <Text style={styles.lessonPrimaryButtonText}>{lessonFinished ? 'Finished' : 'Finish lesson'}</Text>
              </Pressable>
            )}
          </View>
          <Pressable style={styles.lessonWideButton} onPress={onPractice} accessibilityRole="button"><Text style={styles.lessonWideButtonText}>Practice this step on screen</Text></Pressable>
          <Pressable style={styles.lessonWideButton} onPress={onPaper} accessibilityRole="button"><Text style={styles.lessonWideButtonText}>Trace this step on paper</Text></Pressable>
          {storageMessage ? <Text style={styles.preferenceMessage} accessibilityLiveRegion="polite">{storageMessage}</Text> : null}
        </View>

        <View style={styles.handwritingCard}>
          <Text style={styles.learningEyebrow}>HANDWRITING STUDIO</Text>
          <Text style={styles.handwritingTitle}>Practice a name, word, or family message.</Text>
          <Text style={styles.handwritingCopy}>TraceBuddy turns the words into a large local guide. Nothing is uploaded.</Text>
          <TextInput value={practiceWords} onChangeText={setPracticeWords} placeholder="Stassie, Grandma, I love Guam" placeholderTextColor={palette.placeholder} style={styles.handwritingInput} maxLength={48} returnKeyType="done" />
          <Pressable style={styles.lessonPrimaryButton} onPress={() => onPracticeWords(practiceWords)} accessibilityRole="button">
            <Text style={styles.lessonPrimaryButtonText}>Practice these words</Text>
          </Pressable>
        </View>
      </ScrollView>
    </View>
  )
}

function SavedDrawingPreview({ session }: { session: SavedPracticeSession }) {
  return (
              <View style={styles.previousWorkPreviewContent} pointerEvents="none">
                <View style={styles.practiceGuide}>
                {session.source.kind === 'upload' && session.source.uploadedImage ? (
                  <Image source={{ uri: session.source.uploadedImage.uri }} style={styles.previousWorkGuideImage} resizeMode="contain" />
                ) : (
                  <SvgXml xml={session.source.drawingSvg ?? drawingFromPracticeSource(session.source).drawing.svg} width="100%" height="100%" />
                )}
                </View>
                {session.stickers.map((sticker) => (
                  <PracticeStickerView key={`${session.sessionId}-${sticker.stickerId}`} sticker={sticker} frameStyle={percentageStickerFrame(sticker)} />
                ))}
                <PracticeInkThumbnail key={practicePreviewCache.key(session.sessionId, session.strokes)} session={session} />
                <KeepsakeStampBadge stamp={session.stamp} />
              </View>
  )
}

function PreviousWorkSection({
  grid = false,
  sessions,
  disabled,
  onResume,
  onStartFresh,
  onDuplicate,
  onDelete,
  onDeleteAll,
  onRecentlyDeleted,
}: {
  grid?: boolean
  sessions: SavedPracticeSession[]
  disabled: boolean
  onResume: (session: SavedPracticeSession) => void
  onStartFresh: (session: SavedPracticeSession) => void
  onDuplicate: (session: SavedPracticeSession) => void
  onDelete: (session: SavedPracticeSession) => void
  onDeleteAll: () => void
  onRecentlyDeleted: () => void
}) {
  const { width, fontScale } = useWindowDimensions()
  const columns = width < 600 && fontScale >= 1.5 ? 1 : 2
  return (
    <View style={[styles.previousWorkSection, grid && { flex: 1 }]}>
      <View style={[styles.previousWorkHeader, { flexWrap: 'wrap' }]}>
        <View>
          <Text style={styles.previousWorkEyebrow}>Saved on this device</Text>
          <Text style={styles.previousWorkTitle}>My drawings</Text>
        </View>
        <View style={styles.previousWorkHeaderActions}>
          <View style={styles.previousWorkCount}>
            <Text style={styles.previousWorkCountText}>{sessions.length}</Text>
          </View>
          <Pressable style={[styles.previousWorkClear, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={onRecentlyDeleted} accessibilityRole="button" accessibilityState={{ disabled }}>
            <Text style={styles.previousWorkClearText}>Recently Deleted</Text>
          </Pressable>
          <Pressable style={[styles.previousWorkClear, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={onDeleteAll} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel="Clear all local Previous Work">
            <Text style={styles.previousWorkClearText}>{disabled ? 'Clearing...' : 'Clear local work'}</Text>
          </Pressable>
        </View>
      </View>
      {sessions.length === 0 && !grid && (
        <Text style={styles.previousWorkEmpty}>No saved drawings yet. Clear local work can also remove favorites, recent picks, and stored TraceBuddy images.</Text>
      )}
      <FlatList
        key={grid ? `grid-${columns}` : 'rail'}
        horizontal={!grid}
        numColumns={grid ? columns : undefined}
        columnWrapperStyle={grid && columns > 1 ? { gap: 10 } : undefined}
        data={sessions}
        keyExtractor={(session) => session.sessionId}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={grid ? { gap: 12, paddingBottom: 16 } : styles.previousWorkRail}
        initialNumToRender={2}
        maxToRenderPerBatch={2}
        windowSize={3}
        getItemLayout={grid ? undefined : (_, index) => ({ length: 220, offset: 220 * index, index })}
        renderItem={({ item: session }) => (
          <View key={session.sessionId} style={[styles.previousWorkCard, grid && { width: columns === 1 ? '100%' : '48%', minWidth: 0, flex: 1 }]}>
            <Pressable style={[styles.previousWorkPreview, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={() => onResume(session)} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel={`Resume ${session.title}`}>
              <SavedDrawingPreview session={session} />
            </Pressable>
            <Text style={styles.previousWorkName}>{session.title}</Text>
            <Text style={styles.previousWorkMeta} numberOfLines={1}>{formatPreviousWorkDate(session.updatedAt)} · {session.strokes.length} strokes{session.stickers.length > 0 ? ` · ${session.stickers.length} pieces` : ''}</Text>
            <View style={[styles.previousWorkActions, { flexWrap: 'wrap' }]}>
              <Pressable style={[styles.previousWorkAction, styles.previousWorkActionPrimary, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={() => onResume(session)} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel={`Resume ${session.title}`}>
                <Text style={[styles.previousWorkActionText, styles.previousWorkActionTextPrimary]}>Resume</Text>
              </Pressable>
              <Pressable style={[styles.previousWorkAction, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={() => onStartFresh(session)} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel={`Start fresh from ${session.title}`}>
                <Text style={styles.previousWorkActionText}>Fresh</Text>
              </Pressable>
            </View>
            <View style={[styles.previousWorkActions, { flexWrap: 'wrap' }]}>
              <Pressable style={[styles.previousWorkAction, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onPress={() => onDuplicate(session)} accessibilityRole="button" accessibilityState={{ disabled }} accessibilityLabel={`Copy ${session.title}`}>
                <Text style={styles.previousWorkActionText}>Copy</Text>
              </Pressable>
              <RemovalHold style={[styles.previousWorkAction, disabled && styles.previousWorkActionDisabled]} disabled={disabled} onOpen={() => onDelete(session)} accessibilityLabel={`Delete ${session.title}`}>
                <Text style={styles.previousWorkActionText}>Hold to delete</Text>
              </RemovalHold>
            </View>
          </View>
        )}
      />
    </View>
  )
}

// Virtualized cards flatten their full ink history once, then mount one small image.
// Never truncate strokes: later erasers must still mask earlier marks.
const PracticeInkThumbnail = memo(function PracticeInkThumbnail({ session }: { session: SavedPracticeSession }) {
  const [uri, setUri] = useState(() => practicePreviewCache.get(session.sessionId, session.strokes))
  const svgRef = useRef<Svg | null>(null)
  const requestedRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const flatten = useCallback(() => {
    if (requestedRef.current || !svgRef.current) return
    requestedRef.current = true
    svgRef.current.toDataURL((base64) => {
      if (!mountedRef.current || !base64) return
      const nextUri = `data:image/png;base64,${base64}`
      practicePreviewCache.set(session.sessionId, session.strokes, nextUri)
      setUri(nextUri)
    }, { width: 256, height: 256 })
  }, [session.sessionId, session.strokes])
  if (uri) return <Image source={{ uri }} style={styles.previousWorkInk} resizeMode="contain" />
  return (
    <Svg ref={svgRef} onLayout={flatten} pointerEvents="none" width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="xMidYMid meet" style={styles.previousWorkInk}>
      <PracticeInkHistory strokes={session.strokes} idPrefix={`preview-${session.sessionId}`} />
    </Svg>
  )
})

// The immutable history tree and its committed erase masks never depend on activePath.
const PracticeInkHistory = memo(function PracticeInkHistory({ strokes, idPrefix }: { strokes: PracticeStroke[]; idPrefix: string }) {
  return useMemo(() => {
    const eraserStrokes = strokes.map((stroke, index) => ({ stroke, index })).filter(({ stroke }) => stroke.mode === 'erase')
    const drawGroups: Array<{ strokes: Array<{ stroke: PracticeStroke; index: number }>; endIndex: number }> = []
    let currentGroup: Array<{ stroke: PracticeStroke; index: number }> = []

    const flushDrawGroup = () => {
      if (currentGroup.length === 0) return
      drawGroups.push({ strokes: currentGroup, endIndex: currentGroup[currentGroup.length - 1].index })
      currentGroup = []
    }

    strokes.forEach((stroke, index) => {
      if (stroke.mode === 'erase') {
        flushDrawGroup()
        return
      }

      currentGroup.push({ stroke, index })
    })
    flushDrawGroup()

    const maskStrokesByGroup = drawGroups.map((group) => [
      ...eraserStrokes.filter(({ index }) => index > group.endIndex).map(({ stroke }) => stroke),
    ])

    return (
      <>
        {maskStrokesByGroup.some((maskStrokes) => maskStrokes.length > 0) && (
          <Defs>
            {maskStrokesByGroup.map((maskStrokes, groupIndex) => maskStrokes.length > 0 && (
              <Mask key={`mask-${groupIndex}`} id={`${idPrefix}-${groupIndex}`} x={0} y={0} width={1000} height={1000} maskUnits="userSpaceOnUse">
                <Rect x={0} y={0} width={1000} height={1000} fill="#FFFFFF" />
                {maskStrokes.map((stroke, maskIndex) => (
                  <Path key={`mask-stroke-${groupIndex}-${maskIndex}`} d={stroke.path} stroke="#000000" strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round" fill="none" />
                ))}
              </Mask>
            ))}
          </Defs>
        )}
        {drawGroups.map((group, groupIndex) => {
          const maskStrokes = maskStrokesByGroup[groupIndex]
          const groupPaths = group.strokes.map(({ stroke, index }) => (
            <Path key={`stroke-${index}`} d={stroke.path} stroke={stroke.color} strokeWidth={stroke.width} strokeOpacity={stroke.opacity} strokeDasharray={stroke.dasharray} strokeLinecap="round" strokeLinejoin="round" fill="none" />
          ))

          return maskStrokes.length > 0 ? (
            <G key={`draw-group-${groupIndex}`} mask={`url(#${idPrefix}-${groupIndex})`}>
              {groupPaths}
            </G>
          ) : (
            <G key={`draw-group-${groupIndex}`}>{groupPaths}</G>
          )
        })}
      </>
    )
  }, [idPrefix, strokes])

})

/** The decision preview for the 1.x drawing: ready once every image in it has loaded. */
function LegacyApprovalPreview({ events, keys, render }: {
  events: PhotoPreviewEvents
  keys: readonly string[]
  render: (onImageLoad: (key: string) => void, onImageError: (key: string) => void) => ReactNode
}) {
  const readiness = usePreviewReadiness(keys, events)
  return <>{render(readiness.loaded, readiness.failed)}</>
}

function PracticeDocument({ side, uploadedImage, selectedDrawing, guideOpacity, guideOnTop, stickers, selectedStickerId = null, practiceStrokes, activePath = '', activeStrokeRender = null, stamp, idPrefix, onImageLoad, onImageError }: {
  side: number; uploadedImage: UploadedImage | null; selectedDrawing: Drawing; guideOpacity: number; guideOnTop: boolean; stickers: PracticeSticker[]; selectedStickerId?: string | null; practiceStrokes: PracticeStroke[]; activePath?: string; activeStrokeRender?: PracticeStroke | null; stamp?: KeepsakeStamp; idPrefix: string; onImageLoad?: (key: string) => void; onImageError?: (key: string) => void
}) {
  const topGuideOpacity = Math.max(guideOpacity, 0.48)
  return (
            <View style={{ width: side, height: side, overflow: 'hidden', backgroundColor: '#FFFDF7' }}>
            <View style={[styles.practiceGuide, { opacity: guideOpacity }]} pointerEvents="none">
              {uploadedImage ? (
                <Image source={{ uri: uploadedImage.uri }} style={styles.practiceGuideImage} resizeMode="contain" onLoad={() => onImageLoad?.('guide-base')} onError={() => onImageError?.('guide-base')} />
              ) : (
                <SvgXml xml={selectedDrawing.svg} width="100%" height="100%" />
              )}
            </View>
            {stickers.map((sticker) => (
              <PracticeStickerView key={sticker.stickerId} sticker={sticker} selected={selectedStickerId === sticker.stickerId} onImageLoad={() => onImageLoad?.(`sticker-${sticker.stickerId}`)} onImageError={() => onImageError?.(`sticker-${sticker.stickerId}`)} frameStyle={sizedStickerFrame(sticker, { width: side, height: side })} />
            ))}
            <Svg
              pointerEvents="none"
              width={side}
              height={side}
              viewBox="0 0 1000 1000"
              preserveAspectRatio="xMidYMid meet"
              style={styles.practiceInkLayer}
            >
              {activePath && activeStrokeRender?.mode === 'erase' && <Defs><Mask id={`${idPrefix}-active-eraser`} x={0} y={0} width={1000} height={1000} maskUnits="userSpaceOnUse"><Rect x={0} y={0} width={1000} height={1000} fill="#FFFFFF" /><Path d={activePath} stroke="#000000" strokeWidth={activeStrokeRender.width} strokeLinecap="round" strokeLinejoin="round" fill="none" /></Mask></Defs>}
              <G mask={activePath && activeStrokeRender?.mode === 'erase' ? `url(#${idPrefix}-active-eraser)` : undefined}><PracticeInkHistory strokes={practiceStrokes} idPrefix={idPrefix} /></G>
              {activePath && activeStrokeRender?.mode === 'draw' && (
                <Path d={activePath} stroke={activeStrokeRender.color} strokeWidth={activeStrokeRender.width} strokeOpacity={activeStrokeRender.opacity} strokeDasharray={activeStrokeRender.dasharray} strokeLinecap="round" strokeLinejoin="round" fill="none" />
              )}
            </Svg>
            {guideOnTop && (
              <View style={[styles.practiceGuide, { opacity: topGuideOpacity }]} pointerEvents="none">
                {uploadedImage ? (
                  <Image source={{ uri: uploadedImage.uri }} style={styles.practiceGuideImage} resizeMode="contain" onLoad={() => onImageLoad?.('guide-top')} onError={() => onImageError?.('guide-top')} />
                ) : (
                  <SvgXml xml={selectedDrawing.svg} width="100%" height="100%" />
                )}
              </View>
            )}
            <KeepsakeStampBadge stamp={stamp} size={side * 0.12} />
            </View>
  )
}

function PracticeScreen({
  insetsTop,
  insetsBottom,
  pictureName,
  pictureTheme,
  selectedDrawing,
  uploadedImage,
  initialSession,
  workOperationGeneration,
  isWorkOperationCurrent,
  onSessionSaved,
  onSessionDeleted,
  onPicker,
  onCameraTrace,
  onGallery,
}: {
  insetsTop: number
  insetsBottom: number
  pictureName: string
  pictureTheme: string
  selectedDrawing: Drawing
  uploadedImage: UploadedImage | null
  initialSession: SavedPracticeSession | null
  workOperationGeneration: number
  isWorkOperationCurrent: (generation: number) => boolean
  onSessionSaved: (session: SavedPracticeSession, generation: number) => void
  onSessionDeleted: (sessionId: string) => void
  onPicker: () => void
  onCameraTrace: () => void
  onGallery: () => void
}) {
  const safeInsets = useSafeAreaInsets()
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions()
  const compact = windowHeight < 600
  const childTarget = Math.min(windowWidth, windowHeight) >= 600 ? 56 : 48
  const reduceMotion = useReduceMotion()
  const [keepsakeOpen, setKeepsakeOpen] = useState(false)
  // The keepsake's close animation has started: its Save picture no longer counts.
  const [keepsakeClosing, setKeepsakeClosing] = useState(false)
  const [keepsakeDate, setKeepsakeDate] = useState(() => formatPreviousWorkDate(initialSession?.finishedAt ?? new Date().toISOString()))
  const [completing, setCompleting] = useState(false)
  const completingRef = useRef(false)
  const finishLifetimeRef = useRef({ mounted: true, token: 0 })
  useEffect(() => {
    finishLifetimeRef.current.mounted = true
    return () => { finishLifetimeRef.current.mounted = false; finishLifetimeRef.current.token += 1 }
  }, [])
  const doneButtonRef = useRef<View | null>(null)
  const [stamp, setStamp] = useState<KeepsakeStamp | undefined>(initialSession?.stamp)
  const stampRef = useRef(stamp)
  const finishedAtRef = useRef(initialSession?.finishedAt)
  const touchOwnerRef = useRef<string | number | null>(null)
  const leaveInProgressRef = useRef(false)
  const [parentActionsOpen, setParentActionsOpen] = useState(false)
  const [canvasSize, setCanvasSize] = useState({ width: 1, height: 1 })
  const [practiceStrokes, setPracticeStrokes] = useState<PracticeStroke[]>(initialSession?.strokes ?? [])
  const [stickers, setStickers] = useState<PracticeSticker[]>(initialSession?.stickers ?? [])
  const [selectedStickerId, setSelectedStickerId] = useState<string | null>(null)
  const [activePath, setActivePath] = useState('')
  const [activeStrokeRender, setActiveStrokeRender] = useState<PracticeStroke | null>(null)
  const [sessionTitle, setSessionTitle] = useState(initialSession?.title ?? makePracticeSessionTitle(makePracticeSource(selectedDrawing, uploadedImage)))
  const [markerColor, setMarkerColor] = useState<string>(initialSession?.markerColor ?? markerColors[0])
  const [markerWidth, setMarkerWidth] = useState(initialSession?.markerWidth ?? 9)
  const [brushToolId, setBrushToolId] = useState<BrushToolId>(initialSession?.brushToolId ?? 'marker')
  const [guideOpacity, setGuideOpacity] = useState(initialSession?.guideOpacity ?? 0.24)
  const [guideOnTop, setGuideOnTop] = useState(initialSession?.guideOnTop ?? true)
  const [saveStatus, setSaveStatus] = useState<LocalSaveStatus>('saved')
  const [activePanel, setActivePanel] = useState<PracticePanelId | null>(null)
  const [practiceRibbonHeight, setPracticeRibbonHeight] = useState(0)
  const [isSavingImage, setIsSavingImage] = useState(false)
  const imageExportRef = useRef<{ token: number; readiness: ReturnType<typeof createCaptureReadiness> | null }>({ token: 0, readiness: null })
  useEffect(() => () => {
    imageExportRef.current.token += 1
    imageExportRef.current.readiness?.dispose()
    imageExportRef.current.readiness = null
  }, [])
  const [exportReadiness, setExportReadiness] = useState<ReturnType<typeof createCaptureReadiness> | null>(null)
  // Ends any reserved or open Save to Photos flow (set below, once the flow exists).
  const endPracticePhotosRef = useRef<() => void>(() => undefined)
  const photoSheetPresentRef = useRef(false)
  const [viewportLocked, setViewportLocked] = useState(true)
  const [viewport, setViewport] = useState<PracticeViewport>(defaultPracticeViewport)
  const canvasSizeRef = useRef(canvasSize)
  const exportDocumentRef = useRef<View | null>(null)
  const viewportRef = useRef<PracticeViewport>(defaultPracticeViewport)
  const activePathRef = useRef('')
  const activePointsRef = useRef<PracticePoint[]>([])
  const activePointCountRef = useRef(0)
  const activePathFrameRef = useRef<number | null>(null)
  const autosaveReadyRef = useRef(false)
  const lastSavedSignatureRef = useRef('')
  const practiceStrokesRef = useRef(practiceStrokes)
  const [initialPracticeSessionId] = useState(() => initialSession?.sessionId ?? createPracticeSessionId())
  const sessionIdRef = useRef(initialPracticeSessionId)
  const [photoSessionId, setPhotoSessionId] = useState(initialPracticeSessionId)
  const sessionCreatedAtRef = useRef(initialSession?.createdAt ?? new Date().toISOString())
  const persistedSessionRef = useRef(Boolean(initialSession))
  const saveGenerationRef = useRef(0)
  const saveRequestRef = useRef(0)
  const appStateRef = useRef(AppState.currentState)
  const pendingImageCleanupUrisRef = useRef<string[]>([])
  const activeStrokeStyleRef = useRef<PracticeStroke>({ path: '', color: markerColor, width: markerWidth, opacity: 0.9, mode: 'draw' })
  const lastPointRef = useRef<PracticePoint | null>(null)
  const drawingActiveRef = useRef(false)
  const viewportGestureRef = useRef<
    | { mode: 'pan'; startPoint: PracticePoint; startViewport: PracticeViewport }
    | { mode: 'pinch'; startDistance: number; startCenter: PracticePoint; startViewport: PracticeViewport }
    | null
  >(null)

  const brushTool = useMemo(() => brushTools.find((tool) => tool.id === brushToolId) ?? brushTools[1], [brushToolId])
  const activeStrokeWidth = documentStrokeWidth(markerWidth, brushTool.widthMultiplier, Math.min(canvasSize.width, canvasSize.height), viewport.scale)
  const pageFrame = documentFrame(canvasSize)
  const practiceSource = useMemo(() => makePracticeSource(selectedDrawing, uploadedImage), [selectedDrawing, uploadedImage])
  const sourceResetKey = `${initialSession?.sessionId ?? 'fresh'}|${practiceSource.kind}|${practiceSource.drawingId}|${practiceSource.uploadedImage?.uri ?? ''}`
  const selectedSticker = useMemo(() => stickers.find((sticker) => sticker.stickerId === selectedStickerId) ?? null, [selectedStickerId, stickers])
  const selectedStickerIdRef = useRef<string | null>(selectedStickerId)
  const savedStickerUrisRef = useRef(storedUploadedImageUrisFromStickers(initialSession?.stickers ?? []))
  const stickersRef = useRef(stickers)
  const previousSaveStatusRef = useRef(saveStatus)

  const cleanupUnsavedStickerUris = useCallback(() => {
    const savedUris = savedStickerUrisRef.current
    const unsavedUris = storedUploadedImageUrisFromStickers(stickersRef.current).filter((uri) => !savedUris.includes(uri))
    if (unsavedUris.length > 0) cleanupStoredImageUrisIfUnusedBestEffort(unsavedUris)
  }, [])

  useEffect(() => {
    selectedStickerIdRef.current = selectedStickerId
  }, [selectedStickerId])

  useEffect(() => {
    stickersRef.current = stickers
  }, [stickers])

  useEffect(() => {
    const previousStatus = previousSaveStatusRef.current
    previousSaveStatusRef.current = saveStatus
    if (Platform.OS !== 'ios' || previousStatus === saveStatus) return
    if (saveStatus === 'saved' && previousStatus === 'saving') AccessibilityInfo.announceForAccessibility('Drawing saved locally.')
    if (saveStatus === 'error') AccessibilityInfo.announceForAccessibility('Drawing not saved. Retry available.')
  }, [saveStatus])

  useEffect(() => {
    canvasSizeRef.current = canvasSize
  }, [canvasSize])

  useEffect(() => {
    viewportRef.current = viewport
  }, [viewport])

  useEffect(() => {
    let cancelled = false
    autosaveReadyRef.current = false

    async function resetPracticeSession() {
      await Promise.resolve()
      if (cancelled) return

      activePathRef.current = ''
      activePointsRef.current = []
      activePointCountRef.current = 0
      lastPointRef.current = null
      drawingActiveRef.current = false
      touchOwnerRef.current = null
      const nextStrokes = initialSession?.strokes ?? []
      const nextStickers = initialSession?.stickers ?? []
      const nextGuideOpacity = initialSession?.guideOpacity ?? 0.24
      const nextGuideOnTop = initialSession?.guideOnTop ?? true
      const nextMarkerColor = initialSession?.markerColor ?? markerColors[0]
      const nextMarkerWidth = initialSession?.markerWidth ?? 9
      const nextBrushToolId = initialSession?.brushToolId ?? 'marker'
      const nextSessionId = initialSession?.sessionId ?? createPracticeSessionId()
      const nextCreatedAt = initialSession?.createdAt ?? new Date().toISOString()

      saveGenerationRef.current += 1
      saveRequestRef.current += 1
      practiceStrokesRef.current = nextStrokes
      stickersRef.current = nextStickers
      sessionIdRef.current = nextSessionId
      setPhotoSessionId(nextSessionId)
      sessionCreatedAtRef.current = nextCreatedAt
      persistedSessionRef.current = Boolean(initialSession)
      setActivePath('')
      setActiveStrokeRender(null)
      setPracticeStrokes(nextStrokes)
      setStickers(nextStickers)
      stampRef.current = initialSession?.stamp
      setStamp(initialSession?.stamp)
      finishedAtRef.current = initialSession?.finishedAt
      setSelectedStickerId(null)
      setSessionTitle(initialSession?.title ?? makePracticeSessionTitle(practiceSource))
      setGuideOpacity(nextGuideOpacity)
      setGuideOnTop(nextGuideOnTop)
      setMarkerColor(nextMarkerColor)
      setMarkerWidth(nextMarkerWidth)
      setBrushToolId(nextBrushToolId)
      setActivePanel(null)
      setSaveStatus('saved')
      savedStickerUrisRef.current = storedUploadedImageUrisFromStickers(nextStickers)
      lastSavedSignatureRef.current = makePracticeSaveSignature({
        source: practiceSource,
        strokes: nextStrokes,
        stickers: nextStickers,
        canvasWidth: initialSession?.canvasWidth ?? 1000,
        canvasHeight: initialSession?.canvasHeight ?? 1000,
        guideOpacity: nextGuideOpacity,
        guideOnTop: nextGuideOnTop,
        markerColor: nextMarkerColor,
        markerWidth: nextMarkerWidth,
        brushToolId: nextBrushToolId,
        stamp: initialSession?.stamp,
        finishedAt: initialSession?.finishedAt,
      })
      autosaveReadyRef.current = true
    }

    void resetPracticeSession()

    return () => {
      cancelled = true
      cleanupUnsavedStickerUris()
    }
  }, [cleanupUnsavedStickerUris, initialSession, practiceSource, sourceResetKey])

  const materializeActivePracticeStroke = useCallback((): PracticeStroke | null => {
    if (!drawingActiveRef.current) return null
    const { color, width, opacity, mode, dasharray } = activeStrokeStyleRef.current
    const simplifiedPoints = simplifyPracticePoints(activePointsRef.current, clamp(width * 0.18, 1.25, 5))
    let path = pointsToSvgPath(simplifiedPoints)
    if (path && simplifiedPoints.length === 1) path = `${path} l 0.1 0`
    return path ? { path, color, width, opacity, mode, dasharray } : null
  }, [])

  const rememberPendingImageCleanup = useCallback((uris: string[]) => {
    pendingImageCleanupUrisRef.current = Array.from(new Set([...pendingImageCleanupUrisRef.current, ...uris.filter(isStoredUploadedImageUri)]))
  }, [])

  const retryPendingImageCleanup = useCallback(async () => {
    const pendingUris = pendingImageCleanupUrisRef.current
    if (pendingUris.length === 0) return

    try {
      await cleanupStoredImageUrisIfUnused(pendingUris)
      pendingImageCleanupUrisRef.current = pendingImageCleanupUrisRef.current.filter((uri) => !pendingUris.includes(uri))
    } catch {
      // Keep the URIs so a later save or Clear local work can retry cleanup.
    }
  }, [])

  /** The page as it is now, as it would be saved. */
  const snapshotPracticeSession = useCallback((strokes: PracticeStroke[], pieces: PracticeSticker[]): SavedPracticeSession => ({
    version: 2,
    sessionId: sessionIdRef.current,
    title: sessionTitle,
    source: practiceSource,
    createdAt: sessionCreatedAtRef.current,
    updatedAt: new Date().toISOString(),
    strokes,
    stickers: pieces,
    canvasWidth: 1000,
    canvasHeight: 1000,
    guideOpacity,
    guideOnTop,
    markerColor,
    markerWidth,
    brushToolId,
    stamp: stampRef.current,
    finishedAt: finishedAtRef.current,
  }), [brushToolId, guideOnTop, guideOpacity, markerColor, markerWidth, practiceSource, sessionTitle])

  const attemptPracticeSave = useCallback(async () => {
    if (!autosaveReadyRef.current) return false
    const requestId = saveRequestRef.current + 1
    saveRequestRef.current = requestId
    const generation = saveGenerationRef.current
    // This parent-owned generation survives unmount. Ordinary leave/background
    // saves may finish; Clear permanently revokes their storage permission.
    const isCurrent = () => isWorkOperationCurrent(workOperationGeneration) && generation === saveGenerationRef.current
    if (!isCurrent() || requestId !== saveRequestRef.current) return false
    setSaveStatus('saving')
    await retryPendingImageCleanup()
    if (!isCurrent() || requestId !== saveRequestRef.current) return false
    const activeStroke = materializeActivePracticeStroke()
    const snapshotStrokes = activeStroke ? [...practiceStrokesRef.current, activeStroke] : practiceStrokesRef.current
    const snapshotStickers = stickersRef.current

    if (!hasKeepsakeContent(snapshotStrokes.length, snapshotStickers.length, stampRef.current, finishedAtRef.current)) {
      if (!persistedSessionRef.current) {
        setSaveStatus('saved')
        return true
      }

      try {
        const deletedSessionId = sessionIdRef.current
        const preservedGuideUris = [practiceSource.uploadedImage?.uri].filter((uri): uri is string => Boolean(uri))
        const { imageCleanupPending, pendingImageUris } = await deletePreviousWorkSession(deletedSessionId, preservedGuideUris, isCurrent)
        if (imageCleanupPending) {
          rememberPendingImageCleanup(pendingImageUris)
          Alert.alert('Drawing cleared', 'The saved drawing was removed, but TraceBuddy could not finish deleting one or more private image files. Use Clear local work in the picker to retry cleanup.')
        }
        if (!isCurrent() || requestId !== saveRequestRef.current) return false
        lastSavedSignatureRef.current = ''
        persistedSessionRef.current = false
        sessionIdRef.current = createPracticeSessionId()
        setPhotoSessionId(sessionIdRef.current)
        sessionCreatedAtRef.current = new Date().toISOString()
        savedStickerUrisRef.current = []
        setSaveStatus('saved')
        onSessionDeleted(deletedSessionId)
        return true
      } catch {
        if (isCurrent() && requestId === saveRequestRef.current) setSaveStatus('error')
        return false
      }
    }

    const savedSession = snapshotPracticeSession(snapshotStrokes, snapshotStickers)
    const nextSignature = makePracticeSaveSignature(savedSession)
    if (nextSignature === lastSavedSignatureRef.current) {
      setSaveStatus('saved')
      return true
    }

    try {
      await savePreviousWorkSession(savedSession, isCurrent)
      if (!isCurrent() || requestId !== saveRequestRef.current) return false
      persistedSessionRef.current = true
      const nextStickerUris = storedUploadedImageUrisFromStickers(snapshotStickers)
      const removedStickerUris = savedStickerUrisRef.current.filter((uri) => !nextStickerUris.includes(uri))
      savedStickerUrisRef.current = nextStickerUris
      if (removedStickerUris.length > 0) {
        try {
          await cleanupStoredImageUrisIfUnused(removedStickerUris)
        } catch {
          rememberPendingImageCleanup(removedStickerUris)
          Alert.alert('Work saved', 'Your drawing was saved, but TraceBuddy could not finish deleting one or more private image files. Use Clear local work in the picker to retry cleanup.')
        }
      }
      if (!isCurrent() || requestId !== saveRequestRef.current) return false
      lastSavedSignatureRef.current = nextSignature
      setSaveStatus('saved')
      onSessionSaved(savedSession, workOperationGeneration)
      return true
    } catch {
      if (isCurrent() && requestId === saveRequestRef.current) setSaveStatus('error')
      return false
    }
  }, [isWorkOperationCurrent, workOperationGeneration, materializeActivePracticeStroke, onSessionDeleted, onSessionSaved, practiceSource, rememberPendingImageCleanup, retryPendingImageCleanup, snapshotPracticeSession])

  // Leave and Done need the newest snapshot's outcome, not a superseded attempt's.
  const latestSaveRef = useRef<Promise<boolean> | null>(null)
  const savePracticeSessionNow = useCallback(async () => {
    const generation = saveGenerationRef.current
    const stillCurrent = () => isWorkOperationCurrent(workOperationGeneration) && generation === saveGenerationRef.current
    const attempt = attemptPracticeSave()
    latestSaveRef.current = attempt
    return followLatestSave(attempt, () => latestSaveRef.current, stillCurrent)
  }, [attemptPracticeSave, isWorkOperationCurrent, workOperationGeneration])

  const stickerRevision = useMemo(() => JSON.stringify(stickers), [stickers])

  useEffect(() => {
    if (!autosaveReadyRef.current || (practiceStrokes.length === 0 && stickers.length === 0 && !persistedSessionRef.current)) return
    setSaveStatus('saving')
    const timeout = setTimeout(() => void savePracticeSessionNow(), practiceAutosaveDelayMs)

    return () => clearTimeout(timeout)
  }, [practiceStrokes.length, savePracticeSessionNow, stickerRevision, stickers.length])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const previousState = appStateRef.current
      appStateRef.current = nextState
      if (previousState === 'active' && nextState !== 'active') void savePracticeSessionNow()
    })
    return () => subscription.remove()
  }, [savePracticeSessionNow])

  const leavePractice = useCallback((action: () => void) => {
    // Leaving ends a pending Photos flow first; its cleanup releases any export so leaving isn't blocked.
    endPracticePhotosRef.current()
    if (leaveInProgressRef.current || imageExportRef.current.readiness) return
    leaveInProgressRef.current = true
    finishLifetimeRef.current.token += 1
    void savePracticeSessionNow().then((saved) => {
      if (saved) {
        leaveInProgressRef.current = false
        action()
        return
      }
      Alert.alert('Latest changes are not saved', 'Leave this drawing without saving them?', [
        { text: 'Stay', style: 'cancel', onPress: () => { leaveInProgressRef.current = false } },
        { text: 'Leave', style: 'destructive', onPress: () => { leaveInProgressRef.current = false; action() } },
      ])
    })
  }, [savePracticeSessionNow])

  const closeKeepsake = useCallback(() => {
    endPracticePhotosRef.current()
    setKeepsakeOpen(false)
    setKeepsakeClosing(false)
    requestAnimationFrame(() => {
      const handle = findNodeHandle(doneButtonRef.current)
      if (handle) AccessibilityInfo.setAccessibilityFocus(handle)
    })
  }, [])

  const beginCloseKeepsake = useCallback(() => {
    endPracticePhotosRef.current()
    setKeepsakeClosing(true)
  }, [])

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      // The grown-up sheet owns Back until it is actually gone.
      if (photoSheetPresentRef.current) return true
      if (keepsakeOpen) { closeKeepsake(); return true }
      if (activePanel) { setActivePanel(null); return true }
      if (parentActionsOpen) { setParentActionsOpen(false); return true }
      leavePractice(onPicker)
      return true
    })
    return () => subscription.remove()
  }, [activePanel, closeKeepsake, keepsakeOpen, leavePractice, onPicker, parentActionsOpen])

  const scheduleActivePathUpdate = useCallback(() => {
    if (activePathFrameRef.current !== null) return

    activePathFrameRef.current = requestAnimationFrame(() => {
      activePathFrameRef.current = null
      setActivePath(activePathRef.current)
    })
  }, [])

  const cancelActivePathUpdate = useCallback(() => {
    if (activePathFrameRef.current === null) return
    cancelAnimationFrame(activePathFrameRef.current)
    activePathFrameRef.current = null
  }, [])

  useEffect(() => () => cancelActivePathUpdate(), [cancelActivePathUpdate])

  const clampPracticeViewport = useCallback((next: PracticeViewport) => {
    const { width, height } = canvasSizeRef.current
    const scale = clamp(next.scale, 1, 5)
    const extraX = Math.max(0, (scale - 1) * width)
    const extraY = Math.max(0, (scale - 1) * height)
    const overscroll = 90

    return {
      x: clamp(next.x, -extraX - overscroll, overscroll),
      y: clamp(next.y, -extraY - overscroll, overscroll),
      scale,
    }
  }, [])

  const setPracticeViewport = useCallback((update: PracticeViewport | ((current: PracticeViewport) => PracticeViewport)) => {
    const next = typeof update === 'function' ? update(viewportRef.current) : update
    const clamped = clampPracticeViewport(next)
    viewportRef.current = clamped
    setViewport(clamped)
  }, [clampPracticeViewport])

  const handleCanvasLayout = useCallback((event: LayoutChangeEvent) => {
    if (drawingActiveRef.current) {
      const stroke = materializeActivePracticeStroke()
      if (stroke) { practiceStrokesRef.current = [...practiceStrokesRef.current, stroke]; setPracticeStrokes(practiceStrokesRef.current) }
      drawingActiveRef.current = false
      touchOwnerRef.current = null
      activePathRef.current = ''
      activePointsRef.current = []
      setActivePath('')
      setActiveStrokeRender(null)
      cancelActivePathUpdate()
    }
    const { width, height } = event.nativeEvent.layout
    const nextSize = { width: Math.max(1, width), height: Math.max(1, height) }
    canvasSizeRef.current = nextSize
    setCanvasSize(nextSize)
    setPracticeViewport((current) => clampPracticeViewport(current))
  }, [cancelActivePathUpdate, clampPracticeViewport, materializeActivePracticeStroke, setPracticeViewport])

  const handlePracticeRibbonLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height)
    setPracticeRibbonHeight((current) => (current === nextHeight ? current : nextHeight))
  }, [])

  const pointFromLocation = useCallback((point: PracticePoint) => documentPoint(point, canvasSizeRef.current, viewportRef.current), [])

  const touchPointsFromEvent = useCallback((event: GestureResponderEvent): PracticePoint[] => {
    type NativeTouchPoint = { locationX?: number; locationY?: number }
    const nativeEvent = event.nativeEvent as typeof event.nativeEvent & NativeTouchPoint & { touches?: NativeTouchPoint[] }
    const fallbackPoint = { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY }
    const toCanvasPoint = (touch: NativeTouchPoint): PracticePoint => {
      if (typeof touch.locationX === 'number' && typeof touch.locationY === 'number') {
        return { x: touch.locationX, y: touch.locationY }
      }
      return fallbackPoint
    }

    const touches = nativeEvent.touches ?? []
    if (touches.length > 0) return touches.map(toCanvasPoint)
    return [toCanvasPoint(nativeEvent)]
  }, [])

  const statsFromPoints = useCallback((points: PracticePoint[]) => {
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

  const startViewportGesture = useCallback((points: PracticePoint[]) => {
    const stats = statsFromPoints(points)
    if (stats) {
      viewportGestureRef.current = {
        mode: 'pinch',
        startDistance: stats.distance,
        startCenter: stats.center,
        startViewport: viewportRef.current,
      }
      return
    }

    viewportGestureRef.current = {
      mode: 'pan',
      startPoint: points[0] ?? { x: 0, y: 0 },
      startViewport: viewportRef.current,
    }
  }, [statsFromPoints])

  const finishPracticeStroke = useCallback(() => {
    if (!drawingActiveRef.current) {
      touchOwnerRef.current = null
      return
    }

    const completedStroke = materializeActivePracticeStroke()
    if (completedStroke) {
      const nextStrokes = [...practiceStrokesRef.current, completedStroke]
      practiceStrokesRef.current = nextStrokes
      setPracticeStrokes(nextStrokes)
    }

    cancelActivePathUpdate()
    activePathRef.current = ''
    activePointsRef.current = []
    activePointCountRef.current = 0
    lastPointRef.current = null
    drawingActiveRef.current = false
    touchOwnerRef.current = null
    setActivePath('')
    setActiveStrokeRender(null)
  }, [cancelActivePathUpdate, materializeActivePracticeStroke])

  const resetViewportGestureState = useCallback(() => {
    viewportGestureRef.current = null
  }, [])

  const toggleViewportMode = useCallback(() => {
    finishPracticeStroke()
    resetViewportGestureState()
    setViewportLocked((locked) => !locked)
  }, [finishPracticeStroke, resetViewportGestureState])

  const startPracticeStroke = useCallback((event: GestureResponderEvent) => {
    setActivePanel(null)
    const touches = touchPointsFromEvent(event)
    if (!viewportLocked) {
      startViewportGesture(touches)
      return
    }

    if (touchOwnerRef.current !== null) return
    const touch = event.nativeEvent.touches?.[0] ?? event.nativeEvent
    const point = pointFromLocation({ x: touch.locationX, y: touch.locationY })
    if (!point) return
    touchOwnerRef.current = touch.identifier
    const path = `M ${point.x} ${point.y}`
    activePathRef.current = path
    activePointCountRef.current = 1
    lastPointRef.current = point
    drawingActiveRef.current = true
    activePointsRef.current = [point]
    const strokeStyle: PracticeStroke = {
      path,
      color: brushTool.mode === 'erase' ? '#000000' : markerColor,
      width: activeStrokeWidth,
      opacity: brushTool.opacity,
      mode: brushTool.mode,
      dasharray: brushTool.dasharray,
    }
    activeStrokeStyleRef.current = strokeStyle
    setActiveStrokeRender(strokeStyle)
    setActivePath(path)
  }, [activeStrokeWidth, brushTool.dasharray, brushTool.mode, brushTool.opacity, markerColor, pointFromLocation, startViewportGesture, touchPointsFromEvent, viewportLocked])

  const movePracticeStroke = useCallback((event: GestureResponderEvent) => {
    const touches = touchPointsFromEvent(event)

    if (!viewportLocked) {
      const gesture = viewportGestureRef.current
      if (!gesture) {
        startViewportGesture(touches)
        return
      }

      const stats = statsFromPoints(touches)
      if (stats) {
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
        setPracticeViewport({
          x: stats.center.x - contentAtStartCenterX * nextScale,
          y: stats.center.y - contentAtStartCenterY * nextScale,
          scale: nextScale,
        })
        return
      }

      if (gesture.mode !== 'pan') {
        startViewportGesture(touches)
        return
      }

      const currentPoint = touches[0]
      if (!currentPoint) return
      setPracticeViewport({
        x: gesture.startViewport.x + currentPoint.x - gesture.startPoint.x,
        y: gesture.startViewport.y + currentPoint.y - gesture.startPoint.y,
        scale: gesture.startViewport.scale,
      })
      return
    }

    const touch = ownedTouch(event.nativeEvent.touches, touchOwnerRef.current)
    if (!touch) return
    const point = pointFromLocation({ x: touch.locationX, y: touch.locationY })
    const action = strokePointAction(drawingActiveRef.current, point)
    if (action === 'finish') {
      const owner = touchOwnerRef.current
      finishPracticeStroke()
      // Keep the same finger across the gap; other touches still cannot draw.
      touchOwnerRef.current = owner
      return
    }
    if (!point) return
    if (action === 'start') {
      activePointsRef.current = [point]
      activePathRef.current = `M ${point.x} ${point.y}`
      activePointCountRef.current = 1
      lastPointRef.current = point
      drawingActiveRef.current = true
      setActiveStrokeRender(activeStrokeStyleRef.current)
      setActivePath(activePathRef.current)
      return
    }
    const lastPoint = lastPointRef.current
    const minPointDistance = clamp(activeStrokeStyleRef.current.width * 0.2, 1.25, 6)
    if (lastPoint && Math.hypot(point.x - lastPoint.x, point.y - lastPoint.y) < minPointDistance) return

    activePointsRef.current.push(point)
    activePathRef.current = `${activePathRef.current} L ${point.x} ${point.y}`
    activePointCountRef.current += 1
    lastPointRef.current = point
    scheduleActivePathUpdate()
  }, [finishPracticeStroke, pointFromLocation, scheduleActivePathUpdate, setPracticeViewport, startViewportGesture, statsFromPoints, touchPointsFromEvent, viewportLocked])

  const finishPracticeGesture = useCallback((event: GestureResponderEvent) => {
    if (viewportLocked) {
      if (ownedTouch(event.nativeEvent.touches, touchOwnerRef.current)) return
      finishPracticeStroke()
      return
    }

    resetViewportGestureState()
  }, [finishPracticeStroke, resetViewportGestureState, viewportLocked])

  const undoPracticeStroke = useCallback(() => {
    const nextStrokes = practiceStrokesRef.current.slice(0, -1)
    practiceStrokesRef.current = nextStrokes
    setPracticeStrokes(nextStrokes)
  }, [])

  /**
   * The approved Clear drawing. `page` goes to Recently Deleted, then its saved copy goes, and only then does the screen
   * change. Anything that fails leaves the page and its saved copy as they were.
   */
  const clearPracticeStrokes = useCallback(async (page: SavedPracticeSession, stored: SavedPracticeSession | null, approved: () => boolean): Promise<'done' | RemovalProblem> => {
    if (!approved()) return 'failed'
    saveRequestRef.current += 1
    const generation = saveGenerationRef.current += 1
    const isCurrent = () => approved() && isWorkOperationCurrent(workOperationGeneration) && generation === saveGenerationRef.current
    // What was on the page and what was stored when the grown-up was asked. Saving that same page meanwhile is no change.
    const isSamePage = () => !drawingActiveRef.current
      && approvedWorkSignature(snapshotPracticeSession(practiceStrokesRef.current, stickersRef.current)) === approvedWorkSignature(page)
    const isApproved = (now: SavedPracticeSession | null) => isSamePage() && [null, stored, page].some((known) => approvedWorkSignature(now) === approvedWorkSignature(known))
    const removedStickerUris = storedUploadedImageUrisFromStickers(page.stickers)
    const preservedGuideUris = [practiceSource.uploadedImage?.uri].filter((uri): uri is string => Boolean(uri))
    let removed: { imageCleanupPending: boolean; pendingImageUris: string[] }
    try {
      removed = await deletePreviousWorkSession(page.sessionId, preservedGuideUris, isCurrent, { session: page, reason: 'start-over', isApproved })
    } catch (error) {
      // This clear stopped any save that was waiting, so the marks on the page are saved again. Not over a stored drawing
      // that someone else changed: that stays until the next edit here, and the page says it isn't saved.
      if (generation === saveGenerationRef.current) {
        if (error instanceof ApprovedWorkChangedError && isSamePage()) setSaveStatus('error')
        else void savePracticeSessionNow()
      }
      return removalProblem(error)
    }
    if (generation !== saveGenerationRef.current) return 'done'
    if (removed.imageCleanupPending) rememberPendingImageCleanup(removed.pendingImageUris)
    if (removedStickerUris.length > 0) cleanupStoredImageUrisIfUnusedBestEffort(removedStickerUris)
    practiceStrokesRef.current = []
    stickersRef.current = []
    setPracticeStrokes([])
    setStickers([])
    stampRef.current = undefined
    setStamp(undefined)
    finishedAtRef.current = undefined
    setSelectedStickerId(null)
    persistedSessionRef.current = false
    sessionIdRef.current = createPracticeSessionId()
    setPhotoSessionId(sessionIdRef.current)
    sessionCreatedAtRef.current = new Date().toISOString()
    savedStickerUrisRef.current = []
    lastSavedSignatureRef.current = ''
    setSaveStatus('saved')
    onSessionDeleted(page.sessionId)
    return 'done'
  }, [isWorkOperationCurrent, onSessionDeleted, practiceSource.uploadedImage?.uri, rememberPendingImageCleanup, savePracticeSessionNow, snapshotPracticeSession, workOperationGeneration])

  /** Clear drawing's grown-up check. The stroke in progress is finished first, so it is part of what goes. */
  const readClear = useCallback(async () => {
    finishPracticeStroke()
    const page = snapshotPracticeSession(practiceStrokesRef.current, stickersRef.current)
    if (page.strokes.length === 0 && page.stickers.length === 0 && !page.stamp) return null
    const stored = await queuePreviousWorkWrite(() => previousWorkStorage.readSessionInQueue(page.sessionId))
    return { title: page.title, kept: isWorthKeeping(page, 'start-over'), remove: (isCurrent: () => boolean) => clearPracticeStrokes(page, stored, isCurrent) }
  }, [clearPracticeStrokes, finishPracticeStroke, snapshotPracticeSession])
  const clearCheck = useRemovalCheck(`clear-${photoSessionId}-${workOperationGeneration}`)

  const lightenGuide = useCallback(() => {
    setGuideOpacity((current) => clamp(current - 0.06, 0.08, 0.66))
  }, [])

  const darkenGuide = useCallback(() => {
    setGuideOpacity((current) => clamp(current + 0.06, 0.08, 0.66))
  }, [])

  const zoomPractice = useCallback((amount: number) => {
    const { width, height } = canvasSizeRef.current
    const center = { x: width / 2, y: height / 2 }
    const startViewport = viewportRef.current
    const nextScale = clamp(startViewport.scale + amount, 1, 5)
    const contentX = (center.x - startViewport.x) / startViewport.scale
    const contentY = (center.y - startViewport.y) / startViewport.scale
    setPracticeViewport({
      x: center.x - contentX * nextScale,
      y: center.y - contentY * nextScale,
      scale: nextScale,
    })
  }, [setPracticeViewport])

  const resetPracticeViewport = useCallback(() => {
    resetViewportGestureState()
    setPracticeViewport(defaultPracticeViewport)
  }, [resetViewportGestureState, setPracticeViewport])

  const togglePracticePanel = useCallback((panel: PracticePanelId) => {
    setActivePanel((current) => (current === panel ? null : panel))
  }, [])

  const addSticker = useCallback((sticker: PracticeSticker) => {
    const nextStickers = [...stickersRef.current, sticker]
    stickersRef.current = nextStickers
    setStickers(nextStickers)
    setSelectedStickerId(sticker.stickerId)
    setActivePanel('add')
  }, [])

  const addShapeSticker = useCallback((shape: (typeof practiceStickerShapes)[number]) => {
    addSticker({
      stickerId: createPracticeSessionId(),
      kind: 'shape',
      label: shape.label,
      svg: shape.svg,
      x: 350,
      y: 350,
      width: 300,
      height: 300,
      rotation: 0,
      opacity: 0.9,
    })
  }, [addSticker])

  const addImageSticker = useCallback(async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
      if (!photoAccessAllowed(permission)) {
        showPhotosPermissionRecovery(permission.canAskAgain, 'Allow photo access to add a local image. Your current drawing is kept.')
        return
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
        allowsMultipleSelection: false,
      })

      if (result.canceled || result.assets.length === 0) return
      const asset = result.assets[0]
      const storedUri = await persistUploadedImage(asset.uri, asset.fileName ?? 'Added image')
      if (!storedUri) {
        Alert.alert('Could not add image', 'TraceBuddy could not copy this image into local app storage. Try choosing it again.')
        return
      }

      const aspectRatio = asset.width && asset.height ? asset.width / Math.max(asset.height, 1) : 1
      const width = aspectRatio >= 1 ? 360 : Math.max(180, 300 * aspectRatio)
      const height = aspectRatio >= 1 ? Math.max(180, 300 / aspectRatio) : 360
      addSticker({
        stickerId: createPracticeSessionId(),
        kind: 'image',
        label: asset.fileName ?? 'Added image',
        uri: storedUri,
        x: clamp(500 - width / 2, 40, 760),
        y: clamp(500 - height / 2, 40, 760),
        width,
        height,
        rotation: 0,
        opacity: 0.92,
      })
    } catch {
      Alert.alert('Could not open photos', 'Try again or add a built-in shape instead.')
    }
  }, [addSticker])

  const updateSelectedSticker = useCallback((update: (sticker: PracticeSticker) => PracticeSticker) => {
    if (!selectedStickerId) return
    const nextStickers = stickersRef.current.map((sticker) => (sticker.stickerId === selectedStickerId ? update(sticker) : sticker))
    stickersRef.current = nextStickers
    setStickers(nextStickers)
  }, [selectedStickerId])

  const moveSelectedSticker = useCallback((dx: number, dy: number) => {
    updateSelectedSticker((sticker) => ({ ...sticker, x: clamp(sticker.x + dx, -120, 1020), y: clamp(sticker.y + dy, -120, 1020) }))
  }, [updateSelectedSticker])

  const resizeSelectedSticker = useCallback((factor: number) => {
    updateSelectedSticker((sticker) => {
      const nextWidth = clamp(sticker.width * factor, 48, 900)
      const nextHeight = clamp(sticker.height * factor, 48, 900)
      return {
        ...sticker,
        x: sticker.x + (sticker.width - nextWidth) / 2,
        y: sticker.y + (sticker.height - nextHeight) / 2,
        width: nextWidth,
        height: nextHeight,
      }
    })
  }, [updateSelectedSticker])

  const rotateSelectedSticker = useCallback((degrees: number) => {
    updateSelectedSticker((sticker) => ({ ...sticker, rotation: sticker.rotation + degrees }))
  }, [updateSelectedSticker])

  const removeSelectedSticker = useCallback(() => {
    if (!selectedStickerId) return
    const removedSticker = stickers.find((sticker) => sticker.stickerId === selectedStickerId)
    const nextStickers = stickersRef.current.filter((sticker) => sticker.stickerId !== selectedStickerId)
    stickersRef.current = nextStickers
    setStickers(nextStickers)
    setSelectedStickerId(null)
    if (removedSticker?.kind === 'image' && removedSticker.uri && !savedStickerUrisRef.current.includes(removedSticker.uri)) cleanupStoredImageUrisIfUnusedBestEffort([removedSticker.uri])
  }, [selectedStickerId, stickers])

  // Save to Photos goes through the shared grown-up decision (src/features/photos). The picture is bound to this
  // drawing and to a revision that changes with anything the export shows, so any change ends an open save.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the listed state is what the export shows; each change is a new revision.
  const photoRevision = useMemo(() => nextLegacyPhotoRevision(), [practiceStrokes, stickers, stamp, guideOpacity, guideOnTop, uploadedImage, selectedDrawing, sessionTitle, photoSessionId])
  const stagePracticeImage = useCallback<PhotoStage>(async ({ isCurrent, onEnd, handOff }) => {
    if (imageExportRef.current.readiness || leaveInProgressRef.current || !isCurrent()) return
    const token = ++imageExportRef.current.token
    const isLive = () => imageExportRef.current.token === token && isCurrent()
    const readiness = createCaptureReadiness(captureImageKeys(uploadedImage?.uri, guideOnTop, stickers))
    imageExportRef.current.readiness = readiness
    setExportReadiness(readiness)
    const restoreStickerId = selectedStickerIdRef.current
    // Releases the export the moment the flow ends (Cancel, leaving, a change), so Back and Camera work at once
    // instead of waiting for a slow image. It runs again, harmlessly, when staging returns.
    const release = () => {
      readiness.dispose()
      if (imageExportRef.current.token !== token) return
      imageExportRef.current.token += 1
      imageExportRef.current.readiness = null
      if (restoreStickerId) setSelectedStickerId(restoreStickerId)
      setExportReadiness(null)
      setIsSavingImage(false)
    }
    onEnd(release)
    try {
      setIsSavingImage(true)
      setSelectedStickerId(null)
      await readiness.ready
      if (!isLive()) return
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (!isLive()) return
      await saveTemporaryCapture(
        () => captureRef(exportDocumentRef, { width: documentCapture.width, height: documentCapture.height, useRenderInContext: true, format: 'png', quality: 1, result: photoCaptureResult(Platform.OS) }),
        async (uri) => { if (isLive()) await handOff(uri) },
        releaseFileCapture(releaseCapture),
      )
    } finally {
      release()
    }
  }, [guideOnTop, stickers, uploadedImage])
  // The hold (or accessible activate) reserves a flow, settles and saves the drawing, then opens the grown-up
  // question. A result that arrives after Cancel, Keep drawing, leaving or a newer request is ignored by the flow.
  const settlePracticeImage = useCallback(async (isCurrent: () => boolean) => {
    if (imageExportRef.current.readiness || leaveInProgressRef.current) return false
    finishPracticeStroke()
    const saved = await savePracticeSessionNow()
    if (!isCurrent()) return false
    if (!saved) {
      Alert.alert('Could not save image', 'Your latest changes are not saved yet. Try again in a moment.')
      return false
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    return isCurrent()
  }, [finishPracticeStroke, savePracticeSessionNow])
  const practicePhotoSurface = keepsakeOpen ? (keepsakeClosing ? 'none' : 'keepsake') : parentActionsOpen ? 'tools' : 'none'
  // Leaving the drawing or Done under way disarms at once, before any render (an old hold or a delayed activation).
  const practicePhotoCanStart = useCallback(() => !leaveInProgressRef.current && !completingRef.current, [])
  const practicePhotos = usePhotoSave({
    item: { itemId: photoSessionId, revision: photoRevision },
    stage: stagePracticeImage,
    beforeStart: settlePracticeImage,
    // Two buttons share this flow: the tools row while Parent actions shows it, and the keepsake once it covers the
    // drawing, until its close starts. With neither showing, no hold or activation starts anything.
    surface: practicePhotoSurface,
    enabled: !isSavingImage,
    canStart: practicePhotoCanStart,
    title: sessionTitle,
    renderPreview: (side, events) => <LegacyApprovalPreview events={events} keys={captureImageKeys(uploadedImage?.uri, guideOnTop, stickers)}
      render={(onImageLoad, onImageError) => <PracticeDocument side={side} uploadedImage={uploadedImage} selectedDrawing={selectedDrawing} guideOpacity={guideOpacity} guideOnTop={guideOnTop} stickers={stickers} practiceStrokes={practiceStrokes} stamp={stamp} idPrefix="approval" onImageLoad={onImageLoad} onImageError={onImageError} />} />,
  })
  // Leaving the drawing or closing the keepsake (Keep drawing, Back, Escape) ends any reserved or open flow first,
  // and so does the sheet moving between the drawing and the keepsake.
  const endPracticePhotos = practicePhotos.end
  useEffect(() => { endPracticePhotosRef.current = endPracticePhotos }, [endPracticePhotos])
  const photoSheetPresent = practicePhotos.sheetPresent
  useLayoutEffect(() => { photoSheetPresentRef.current = photoSheetPresent }, [photoSheetPresent])
  // In the commit that hides the button (Parent actions closing, the keepsake opening or starting to close).
  useLayoutEffect(() => endPracticePhotos, [endPracticePhotos, practicePhotoSurface])
  const { holdFor: practicePhotoHoldFor } = practicePhotos
  const toolsPhotoHold = useMemo(() => practicePhotoHoldFor('tools'), [practicePhotoHoldFor])
  const keepsakePhotoHold = useMemo(() => practicePhotoHoldFor('keepsake'), [practicePhotoHoldFor])
  const practicePhotoHold = photoSaveHoldWhen(toolsPhotoHold, !(practicePhotos.busy || isSavingImage))
  const practicePhotoBusy = practicePhotos.busy || isSavingImage
  const practicePhotosActive = practicePhotos.active

  const finishDrawing = useCallback(async () => {
    // Done and Save to Photos exclude each other: a reserved or open flow, or its sheet until actually dismissed,
    // refuses Done, and Done under way refuses a Photos start (practicePhotoCanStart).
    if (completingRef.current || leaveInProgressRef.current || imageExportRef.current.readiness || practicePhotosActive()) return
    const token = ++finishLifetimeRef.current.token
    const sessionId = sessionIdRef.current
    const generation = saveGenerationRef.current
    const isCurrent = () => finishLifetimeRef.current.mounted
      && finishLifetimeRef.current.token === token
      && sessionIdRef.current === sessionId
      && saveGenerationRef.current === generation
      && isWorkOperationCurrent(workOperationGeneration)
    completingRef.current = true
    setCompleting(true)
    finishPracticeStroke()
    const finishedAt = new Date().toISOString()
    finishedAtRef.current = finishedAt
    setKeepsakeDate(formatPreviousWorkDate(finishedAt))
    try {
      await finishAfterSave(savePracticeSessionNow, () => {
        setActivePanel(null)
        milestoneHaptic()
        setKeepsakeOpen(true)
      }, isCurrent)
    } finally {
      completingRef.current = false
      if (finishLifetimeRef.current.mounted) setCompleting(false)
    }
  }, [finishPracticeStroke, isWorkOperationCurrent, practicePhotosActive, savePracticeSessionNow, workOperationGeneration])

  const chooseStamp = useCallback((next: KeepsakeStamp) => {
    stampRef.current = toggleStamp(stampRef.current, next)
    setStamp(stampRef.current)
    void savePracticeSessionNow()
  }, [savePracticeSessionNow])

  const practiceRibbonPanelTop = practiceRibbonHeight + 12

  return (
    <View style={[styles.practiceShell, { paddingLeft: safeInsets.left, paddingRight: safeInsets.right }]}>
      {isSavingImage && <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ position: 'absolute', left: -2000, top: 0 }}>
        <View ref={exportDocumentRef} collapsable={false}>
          {/* The settled picture only, exactly as the approval preview shows it: never a stroke still in progress. */}
          <PracticeDocument side={documentCapture.side} uploadedImage={uploadedImage} selectedDrawing={selectedDrawing} guideOpacity={guideOpacity} guideOnTop={guideOnTop} stickers={stickers} practiceStrokes={practiceStrokes} stamp={stamp} idPrefix="export" onImageLoad={exportReadiness?.loaded} onImageError={exportReadiness?.failed} />
        </View>
      </View>}
      {!keepsakeOpen && practicePhotos.sheet}
      <RemovalSheet check={clearCheck} action="clear" />
      {keepsakeOpen && <KeepsakeView title={sessionTitle} date={keepsakeDate} stamp={stamp} reduceMotion={reduceMotion} saving={practicePhotoBusy} saveFailed={saveStatus === 'error'} onClose={closeKeepsake} onClosing={beginCloseKeepsake} saveHold={keepsakePhotoHold} saveRef={practicePhotos.returnFocus} photoSheet={practicePhotos.sheet} photoSheetOpen={practicePhotos.sheetPresent} onGallery={() => leavePractice(onGallery)} onStamp={chooseStamp} onRetry={() => void savePracticeSessionNow()} renderDocument={(side) => <PracticeDocument side={side} uploadedImage={uploadedImage} selectedDrawing={selectedDrawing} guideOpacity={guideOpacity} guideOnTop={guideOnTop} stickers={stickers} practiceStrokes={practiceStrokes} stamp={stamp} idPrefix="keepsake" />} />}
      <StatusBar style="dark" />
      <View style={[styles.practiceHeader, { paddingTop: insetsTop + (compact ? 2 : 8) }]}>
        <Pressable style={[styles.practiceHeaderButton, { minHeight: childTarget }]} onPress={() => leavePractice(onPicker)} disabled={isSavingImage} accessibilityState={{ disabled: isSavingImage, busy: isSavingImage }} accessibilityRole="button" accessibilityLabel={isSavingImage ? 'Saving picture. Please wait' : 'Go back'}>
          <Text style={styles.practiceHeaderButtonText}>{isSavingImage ? 'Saving…' : '‹ Back'}</Text>
        </Pressable>
        <View style={styles.practiceTitleCard}>
          <Text style={styles.practiceTitle} numberOfLines={1}>{pictureName}</Text>
          <Text style={styles.practiceSubtitle} numberOfLines={1}>{pictureTheme} · {viewportLocked ? 'Draw' : 'Move page'}</Text>
        </View>
        <Pressable style={[styles.practiceHeaderButton, { minHeight: childTarget }]} onPress={() => setParentActionsOpen((open) => !open)} accessibilityRole="button" accessibilityState={{ expanded: parentActionsOpen }} accessibilityLabel="Parent actions">
          <Text style={styles.practiceHeaderButtonText}>Parent</Text>
        </Pressable>
      </View>

      <View style={styles.practiceStageCard}>
        <View style={[styles.practiceRibbon, { flexDirection: 'row', flexWrap: 'wrap', gap: 6 }]} onLayout={handlePracticeRibbonLayout}>
          <Pressable
            style={[styles.practiceModeButton, { minHeight: childTarget, paddingVertical: 4, paddingHorizontal: 10 }, viewportLocked && styles.practiceModeButtonActive]}
            onPress={toggleViewportMode}
            accessibilityRole="button"
            accessibilityState={{ selected: viewportLocked }}
            accessibilityLabel={viewportLocked ? 'Draw. Switch to Move page' : 'Move page. Switch to Draw'}
          >
            <View style={styles.practiceModeCopy}>
              <Text style={[styles.practiceModeButtonText, viewportLocked && styles.practiceModeButtonTextActive]}>{viewportLocked ? 'Draw' : 'Move page'}</Text>
            </View>
          </Pressable>

          <View style={[styles.practiceToolGrid, { flexWrap: 'wrap', flex: 1 }]}>
            <Pressable
              style={[styles.practiceRibbonButton, { minHeight: childTarget, minWidth: childTarget, flexDirection: 'row', paddingHorizontal: 10 }, activePanel === 'tool' && styles.practiceRibbonButtonActive]}
              onPress={() => togglePracticePanel('tool')}
              accessibilityRole="button"
              accessibilityState={{ expanded: activePanel === 'tool' }}
              accessibilityLabel={`Open color and brush tools. Current brush ${brushTool.label}.`}
            >
              <PracticeRibbonIcon kind="tool" color={activePanel === 'tool' ? '#FFFFFF' : palette.ink} markerColor={markerColor} />
              {fontScale < 1.5 && <Text style={[styles.practiceRibbonLabel, activePanel === 'tool' && styles.practiceRibbonLabelActive]}>Tools</Text>}
            </Pressable>

            {parentActionsOpen && <Pressable
              style={[styles.practiceRibbonButton, { minHeight: childTarget, minWidth: childTarget, flexDirection: 'row', paddingHorizontal: 10 }, activePanel === 'add' && styles.practiceRibbonButtonActive]}
              onPress={() => togglePracticePanel('add')}
              accessibilityRole="button"
              accessibilityState={{ expanded: activePanel === 'add' }}
              accessibilityLabel="Open shapes and image tools"
            >
              <PracticeRibbonIcon kind="add" color={activePanel === 'add' ? '#FFFFFF' : palette.ink} />
              <Text style={[styles.practiceRibbonLabel, activePanel === 'add' && styles.practiceRibbonLabelActive]}>Add</Text>
            </Pressable>}

            {parentActionsOpen && <Pressable
              style={[styles.practiceRibbonButton, { minHeight: childTarget, minWidth: childTarget, flexDirection: 'row', paddingHorizontal: 10 }, activePanel === 'view' && styles.practiceRibbonButtonActive]}
              onPress={() => togglePracticePanel('view')}
              accessibilityRole="button"
              accessibilityState={{ expanded: activePanel === 'view' }}
              accessibilityLabel="Open lines, guide, and zoom tools"
            >
              <PracticeRibbonIcon kind="view" color={activePanel === 'view' ? '#FFFFFF' : palette.ink} />
              <Text style={[styles.practiceRibbonLabel, activePanel === 'view' && styles.practiceRibbonLabelActive]}>View</Text>
            </Pressable>}
            {parentActionsOpen && <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, brushToolId === 'eraser' && styles.practicePanelChoiceActive]} onPress={() => setBrushToolId((tool) => tool === 'eraser' ? 'marker' : 'eraser')} accessibilityRole="button" accessibilityState={{ selected: brushToolId === 'eraser' }}><Text style={[styles.practicePanelChoiceText, brushToolId === 'eraser' && styles.practicePanelChoiceTextActive]}>Eraser</Text></Pressable>}
            <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={undoPracticeStroke} disabled={practiceStrokes.length === 0} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Undo</Text></Pressable>
            <Pressable ref={doneButtonRef} style={[styles.practicePanelChoice, { minHeight: 56, minWidth: 72, backgroundColor: palette.coral }]} onPress={() => void finishDrawing()} disabled={completing} accessibilityRole="button" accessibilityLabel="Done drawing"><Text style={styles.practicePanelChoiceText}>{completing ? 'Saving…' : '✓ Done'}</Text></Pressable>
          </View>
        </View>

        {activePanel && (
          <>
            <Pressable
              style={[styles.practicePanelDismissLayer, { top: practiceRibbonPanelTop }]}
              onPress={() => setActivePanel(null)}
              accessible={false}
            />
            <ScrollView style={[styles.practiceRibbonPanel, { top: practiceRibbonPanelTop, maxHeight: Math.max(100, windowHeight - insetsTop - insetsBottom - practiceRibbonPanelTop - 80) }]} keyboardShouldPersistTaps="handled">
            {activePanel === 'tool' && (
              <View style={styles.practicePanelCard}>
                <View style={styles.practicePanelHeader}>
                  <Text style={styles.practicePanelTitle}>Choose color and brush</Text>
                  <Pressable style={[styles.practicePanelClose, { minHeight: childTarget }]} onPress={() => setActivePanel(null)} accessibilityRole="button" accessibilityLabel="Close tools">
                    <Text style={styles.practicePanelCloseText}>Done</Text>
                  </Pressable>
                </View>
                <View style={styles.practicePanelSwatches}>
                  {markerColors.map((color, colorIndex) => (
                    <Pressable
                      key={color}
                      style={[styles.practicePanelSwatch, { backgroundColor: color, width: childTarget, height: childTarget }, markerColor === color && styles.practicePanelSwatchActive]}
                      onPress={() => setMarkerColor(color)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: markerColor === color }}
                      accessibilityLabel={`Use ${markerColorNames[colorIndex]}`}
                    />
                  ))}
                </View>
                <View style={styles.practicePanelButtonGrid}>
                  {brushSizes.map((size) => <Pressable key={size.label} style={[styles.practicePanelChoice, { minHeight: childTarget }, markerWidth === size.value && styles.practicePanelChoiceActive]} onPress={() => setMarkerWidth(size.value)} accessibilityRole="button" accessibilityState={{ selected: markerWidth === size.value }}><Text style={styles.practicePanelChoiceText}>{size.label}</Text></Pressable>)}
                </View>
                <View style={styles.practicePanelButtonGrid}>
                  {brushTools.map((tool) => (
                    <Pressable key={tool.id} style={[styles.practicePanelChoice, { minHeight: childTarget }, brushToolId === tool.id && styles.practicePanelChoiceActive]} onPress={() => setBrushToolId(tool.id)} accessibilityRole="button" accessibilityState={{ selected: brushToolId === tool.id }}>
                      <Text style={[styles.practicePanelChoiceText, brushToolId === tool.id && styles.practicePanelChoiceTextActive]}>{tool.label}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}

            {activePanel === 'size' && (
              <View style={styles.practicePanelCard}>
                <View style={styles.practicePanelHeader}>
                  <Text style={styles.practicePanelTitle}>Brush size</Text>
                  <Pressable style={[styles.practicePanelClose, { minHeight: childTarget }]} onPress={() => setActivePanel(null)} accessibilityRole="button" accessibilityLabel="Close size tools">
                    <Text style={styles.practicePanelCloseText}>Done</Text>
                  </Pressable>
                </View>
                <View style={styles.practicePanelButtonGrid}>
                  {brushSizes.map((size) => (
                    <Pressable key={size.value} style={[styles.practicePanelChoice, { minHeight: childTarget }, markerWidth === size.value && styles.practicePanelChoiceActive]} onPress={() => setMarkerWidth(size.value)} accessibilityRole="button" accessibilityState={{ selected: markerWidth === size.value }}>
                      <Text style={[styles.practicePanelChoiceText, markerWidth === size.value && styles.practicePanelChoiceTextActive]}>{size.label}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}

            {activePanel === 'add' && (
              <View style={styles.practicePanelCard}>
                <View style={styles.practicePanelHeader}>
                  <Text style={styles.practicePanelTitle}>Add shapes and images</Text>
                  <Pressable style={[styles.practicePanelClose, { minHeight: childTarget }]} onPress={() => setActivePanel(null)} accessibilityRole="button" accessibilityLabel="Close add tools">
                    <Text style={styles.practicePanelCloseText}>Done</Text>
                  </Pressable>
                </View>
                <View style={styles.practicePanelButtonGrid}>
                  {practiceStickerShapes.map((shape) => (
                    <Pressable key={shape.id} style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => addShapeSticker(shape)} accessibilityRole="button" accessibilityLabel={`Add ${shape.label}`}>
                      <Text style={styles.practicePanelChoiceText}>{shape.label}</Text>
                    </Pressable>
                  ))}
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, styles.practicePanelChoiceAccent]} onPress={addImageSticker} accessibilityRole="button" accessibilityLabel="Add an image from photos">
                    <Text style={[styles.practicePanelChoiceText, styles.practicePanelChoiceTextAccent]}>Photo</Text>
                  </Pressable>
                </View>
                {stickers.length > 0 && (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.practiceStickerSelectRail}>
                    {stickers.map((sticker) => (
                      <Pressable key={sticker.stickerId} style={[styles.practiceStickerSelectChip, selectedStickerId === sticker.stickerId && styles.practiceStickerSelectChipActive]} onPress={() => setSelectedStickerId(sticker.stickerId)} accessibilityRole="button" accessibilityState={{ selected: selectedStickerId === sticker.stickerId }}>
                        <Text style={[styles.practiceStickerSelectText, selectedStickerId === sticker.stickerId && styles.practiceStickerSelectTextActive]} numberOfLines={1}>{sticker.label}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
                {selectedSticker ? (
                  <View style={styles.practicePanelButtonGrid}>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => moveSelectedSticker(0, -28)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Up</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => moveSelectedSticker(-28, 0)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Left</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => moveSelectedSticker(28, 0)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Right</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => moveSelectedSticker(0, 28)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Down</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => resizeSelectedSticker(0.86)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Smaller</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => resizeSelectedSticker(1.16)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Bigger</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => rotateSelectedSticker(-15)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Turn left</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={() => rotateSelectedSticker(15)} accessibilityRole="button"><Text style={styles.practicePanelChoiceText}>Turn right</Text></Pressable>
                    <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, styles.practicePanelChoiceDanger]} onPress={removeSelectedSticker} accessibilityRole="button"><Text style={[styles.practicePanelChoiceText, styles.practicePanelChoiceTextDanger]}>Remove</Text></Pressable>
                  </View>
                ) : (
                  <Text style={styles.practicePanelFootnote}>Add a shape or photo, then use these controls to place it.</Text>
                )}
              </View>
            )}

            {activePanel === 'view' && (
              <View style={styles.practicePanelCard}>
                <View style={styles.practicePanelHeader}>
                  <Text style={styles.practicePanelTitle}>Lines, guide, and zoom</Text>
                  <Pressable style={[styles.practicePanelClose, { minHeight: childTarget }]} onPress={() => setActivePanel(null)} accessibilityRole="button" accessibilityLabel="Close view tools">
                    <Text style={styles.practicePanelCloseText}>Done</Text>
                  </Pressable>
                </View>
                <View style={styles.practicePanelButtonGrid}>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, guideOnTop && styles.practicePanelChoiceActive]} onPress={() => setGuideOnTop((current) => !current)} accessibilityRole="button" accessibilityState={{ selected: guideOnTop }}>
                    <Text style={[styles.practicePanelChoiceText, guideOnTop && styles.practicePanelChoiceTextActive]}>{guideOnTop ? 'Lines on top' : 'Lines behind'}</Text>
                  </Pressable>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={lightenGuide} accessibilityRole="button">
                    <Text style={styles.practicePanelChoiceText}>Guide less</Text>
                  </Pressable>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }]} onPress={darkenGuide} accessibilityRole="button">
                    <Text style={styles.practicePanelChoiceText}>Guide more</Text>
                  </Pressable>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, viewportLocked && styles.practicePanelChoiceDisabled]} disabled={viewportLocked} onPress={() => zoomPractice(-0.35)} accessibilityRole="button">
                    <Text style={styles.practicePanelChoiceText}>Zoom out</Text>
                  </Pressable>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, viewportLocked && styles.practicePanelChoiceDisabled]} disabled={viewportLocked} onPress={() => zoomPractice(0.35)} accessibilityRole="button">
                    <Text style={styles.practicePanelChoiceText}>Zoom in</Text>
                  </Pressable>
                  <Pressable style={[styles.practicePanelChoice, { minHeight: childTarget }, viewport.scale === 1 && viewport.x === 0 && viewport.y === 0 && styles.practicePanelChoiceDisabled]} disabled={viewport.scale === 1 && viewport.x === 0 && viewport.y === 0} onPress={resetPracticeViewport} accessibilityRole="button">
                    <Text style={styles.practicePanelChoiceText}>Reset view</Text>
                  </Pressable>
                </View>
                <Text style={styles.practicePanelFootnote}>{viewportLocked ? 'Choose Move page before zooming or panning.' : `Zoom ${Math.round(viewport.scale * 100)}% · Guide ${Math.round(guideOpacity * 100)}%`}</Text>
              </View>
            )}
            </ScrollView>
          </>
        )}

        <View style={styles.practiceStatusRow} accessibilityLiveRegion="polite">
          <Text style={styles.practiceCanvasHint} numberOfLines={1}>{viewportLocked ? 'Draw with one finger or stylus.' : 'Drag or pinch the page. Choose Draw to trace.'}</Text>
          {saveStatus === 'error' ? (
            <Pressable style={[styles.practiceSaveBadge, styles.practiceSaveBadgeError]} onPress={() => void savePracticeSessionNow()} accessibilityRole="button" accessibilityLabel="Drawing not saved. Retry saving.">
              <Text style={[styles.practiceSaveBadgeText, styles.practiceSaveBadgeTextError]}>Not saved · Retry</Text>
            </Pressable>
          ) : (
            <View style={[styles.practiceSaveBadge, saveStatus === 'saving' && styles.practiceSaveBadgeSaving]}>
              <Text style={[styles.practiceSaveBadgeText, saveStatus === 'saving' && styles.practiceSaveBadgeTextSaving]}>{saveStatus === 'saving' ? 'Saving…' : 'Saved locally'}</Text>
            </View>
          )}
        </View>

        <View
          collapsable={false}
          style={styles.practiceCanvas}
          onLayout={handleCanvasLayout}
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderGrant={startPracticeStroke}
          onResponderMove={movePracticeStroke}
          onTouchEnd={finishPracticeGesture}
          onResponderRelease={finishPracticeGesture}
          onResponderTerminate={() => { finishPracticeStroke(); resetViewportGestureState() }}
          onResponderTerminationRequest={() => false}
        >
          <View
            style={[
              styles.practiceTransformLayer,
              {
                width: canvasSize.width,
                height: canvasSize.height,
                transform: [
                  { translateX: viewport.x },
                  { translateY: viewport.y },
                  { scale: viewport.scale },
                ],
              },
            ]}
            pointerEvents="none"
          >
            <View style={{ position: 'absolute', left: pageFrame.x, top: pageFrame.y }}>
              <PracticeDocument side={pageFrame.side} uploadedImage={uploadedImage} selectedDrawing={selectedDrawing} guideOpacity={guideOpacity} guideOnTop={guideOnTop} stickers={stickers} selectedStickerId={selectedStickerId} practiceStrokes={practiceStrokes} activePath={activePath} activeStrokeRender={activeStrokeRender} stamp={stamp} idPrefix="canvas" />
            </View>
          </View>
        </View>
      </View>

      {parentActionsOpen && <Text style={{ color: palette.ink, paddingHorizontal: 16, fontWeight: '700' }}>Parent actions</Text>}
      {parentActionsOpen && <View style={[styles.practiceToolbar, { paddingBottom: insetsBottom + 4 }]}>
        <Pressable style={[styles.practiceToolButton, practiceStrokes.length === 0 && styles.practiceToolButtonDisabled]} onPress={undoPracticeStroke} disabled={practiceStrokes.length === 0} accessibilityRole="button">
          <Text style={styles.practiceToolButtonText}>Undo</Text>
        </Pressable>
        <RemovalHold style={[styles.practiceToolButton, practiceStrokes.length === 0 && stickers.length === 0 && !activePath && !stamp && styles.practiceToolButtonDisabled]} onOpen={() => clearCheck.open(readClear)} disabled={practiceStrokes.length === 0 && stickers.length === 0 && !activePath && !stamp} accessibilityLabel="Clear drawing">
          <Text style={styles.practiceToolButtonText}>Clear</Text>
          <Text style={styles.practiceToolButtonHint}>Hold</Text>
        </RemovalHold>
        <Pressable ref={keepsakeOpen ? undefined : practicePhotos.returnFocus} style={[styles.practiceToolButton, practicePhotoBusy && styles.practiceToolButtonDisabled]} {...practicePhotoHold} disabled={practicePhotoBusy} accessibilityRole="button" accessibilityLabel="Save drawing image to Photos">
          <Text style={styles.practiceToolButtonText}>{practicePhotoBusy ? 'Saving' : 'Save image'}</Text>
          <Text style={[styles.practiceToolButtonHint, practicePhotoBusy && styles.practiceToolButtonHintHidden]} accessibilityElementsHidden={practicePhotoBusy} importantForAccessibility={practicePhotoBusy ? 'no-hide-descendants' : 'auto'}>Hold</Text>
        </Pressable>
        <Pressable style={[styles.practiceToolButton, styles.practiceToolButtonPrimary]} onPress={() => leavePractice(onCameraTrace)} disabled={isSavingImage} accessibilityState={{ disabled: isSavingImage }} accessibilityRole="button">
          <Text style={[styles.practiceToolButtonText, styles.practiceToolButtonPrimaryText]}>Camera</Text>
        </Pressable>
      </View>}
      {!parentActionsOpen && <View style={{ height: insetsBottom + 2 }} />}
    </View>
  )
}

function ControlGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.controlGroup}>
      <Text style={styles.controlLabel}>{label}</Text>
      <View style={styles.controlRow}>{children}</View>
    </View>
  )
}

function ControlButton({ label, onPress, disabled = false }: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable style={[styles.controlButton, disabled && styles.lessonButtonDisabled]} disabled={disabled} accessibilityState={{ disabled }} onPress={onPress} accessibilityRole="button">
      <Text style={styles.controlButtonText}>{label}</Text>
    </Pressable>
  )
}

function ControlValue({ value }: { value: string }) {
  return (
    <View style={styles.controlValue}>
      <Text style={styles.controlValueText}>{value}</Text>
    </View>
  )
}

function PracticeRibbonIcon({ kind, color, markerColor }: { kind: 'draw' | 'move' | 'tool' | 'size' | 'add' | 'view'; color: string; markerColor?: string }) {
  if (kind === 'draw') {
    return (
      <Svg width={28} height={28} viewBox="0 0 28 28" fill="none">
        <Path d="M8 7h9.5l2.5 2.5V21H8V7Z" stroke={color} strokeWidth={2.2} strokeLinejoin="round" />
        <Path d="M17.5 7v3h3" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
        <Path d="M11 18c2.7-4.2 5.2-4.5 6.8-1.1" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
      </Svg>
    )
  }

  if (kind === 'move') {
    return (
      <Svg width={28} height={28} viewBox="0 0 28 28" fill="none">
        <Path d="M14 5v18M14 5l-3 3M14 5l3 3M14 23l-3-3M14 23l3-3M5 14h18M5 14l3-3M5 14l3 3M23 14l-3-3M23 14l-3 3" stroke={color} strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" />
      </Svg>
    )
  }

  if (kind === 'tool') {
    return (
      <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
        <Circle cx={10} cy={20} r={5.4} fill={markerColor ?? color} stroke="#FFFFFF" strokeWidth={1.7} />
        <Path d="M14.5 18.5 23 10c1.2-1.2 1.2-3 0-4.1-1.1-1.1-3-1.1-4.1.1l-8.5 8.5" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
        <Path d="m17 8 5 5" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
      </Svg>
    )
  }

  if (kind === 'size') {
    return (
      <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
        <Path d="M7 9h16" stroke={color} strokeWidth={2} strokeLinecap="round" />
        <Path d="M7 15h16" stroke={color} strokeWidth={3.4} strokeLinecap="round" />
        <Path d="M7 22h16" stroke={color} strokeWidth={5.2} strokeLinecap="round" />
      </Svg>
    )
  }

  if (kind === 'add') {
    return (
      <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
        <Rect x={5} y={7} width={14} height={14} rx={4} stroke={color} strokeWidth={2.2} />
        <Path d="M21 14v8M17 18h8" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
        <Path d="m9 18 3-3 2 2 2-2" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
      </Svg>
    )
  }

  return (
    <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
      <Path d="M4 15s4-7 11-7 11 7 11 7-4 7-11 7S4 15 4 15Z" stroke={color} strokeWidth={2.2} strokeLinejoin="round" />
      <Circle cx={15} cy={15} r={3.6} stroke={color} strokeWidth={2.2} />
    </Svg>
  )
}

function TraceIcon() {
  return (
    <Svg width={28} height={28} viewBox="0 0 28 28" fill="none">
      <Rect x={5} y={3} width={18} height={22} rx={4} stroke={palette.ink} strokeWidth={2.2} />
      <Path d="M9 17c0-4 2.8-7 6.4-7 3.3 0 5.7 2.6 5.7 6 0 3.7-2.7 6.4-6 6.4-3.6 0-6.1-2.3-6.1-5.4Z" stroke={palette.ink} strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M9 17c-2.3-1.9-4-2.2-5.1-.6-.9 1.3-.6 2.8.7 3.5 1.7.9 3.1 0 4.4-2.9Z" stroke={palette.coral} strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}

function ImageIcon() {
  return (
    <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
      <Rect x={4} y={5} width={22} height={20} rx={5} stroke={palette.ink} strokeWidth={2.2} />
      <Circle cx={11} cy={12} r={2.3} fill={palette.coral} />
      <Path d="m7 22 6-6 4 4 3-3 4 5" stroke={palette.ink} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}

function BackIcon() {
  return (
    <Svg width={18} height={18} viewBox="0 0 18 18" fill="none">
      <Path d="M11.5 3.5 6 9l5.5 5.5" stroke="#FFFFFF" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  )
}

function LockIcon() {
  return (
    <Svg width={22} height={22} viewBox="0 0 22 22" fill="none">
      <Rect x={4} y={9} width={14} height={10} rx={3} stroke="#FFFFFF" strokeWidth={2.1} />
      <Path d="M7 9V7a4 4 0 0 1 8 0v2" stroke="#FFFFFF" strokeWidth={2.1} strokeLinecap="round" />
    </Svg>
  )
}

function UnlockIcon() {
  return (
    <Svg width={22} height={22} viewBox="0 0 22 22" fill="none">
      <Rect x={4} y={9} width={14} height={10} rx={3} stroke="#FFFFFF" strokeWidth={2.1} />
      <Path d="M8 9V7a4 4 0 0 1 7.4-2.1" stroke="#FFFFFF" strokeWidth={2.1} strokeLinecap="round" />
    </Svg>
  )
}

export default TraceBuddyMobile

const styles = StyleSheet.create({
  appShell: {
    flex: 1,
    backgroundColor: palette.paper,
  },
  pickerContent: {
    paddingHorizontal: 14,
  },
  pickerMore: {
    marginTop: 28,
  },
  localDataFooter: {
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: palette.border,
    paddingTop: 14,
  },
  localDataFooterText: {
    color: palette.muted,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '700',
  },
  localDataFooterButton: {
    minHeight: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(164,70,50,0.22)',
    borderRadius: 17,
    backgroundColor: '#FFF7F3',
  },
  localDataFooterButtonText: {
    color: '#9F3F2E',
    fontSize: 13,
    fontWeight: '900',
  },
  familyCallout: {
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 28,
    padding: 18,
    marginBottom: 16,
    backgroundColor: '#EAF9FF',
  },
  familyCalloutEyebrow: { color: palette.coralDark, fontSize: 11, fontWeight: '900', letterSpacing: 1.1 },
  familyCalloutTitle: { color: palette.ink, fontSize: 24, lineHeight: 27, fontWeight: '900', marginTop: 7 },
  familyCalloutCopy: { color: palette.muted, fontSize: 14, lineHeight: 20, marginTop: 7 },
  familyCalloutButton: { minHeight: 48, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: palette.coral, marginTop: 14 },
  familyCalloutButtonText: { color: palette.ink, fontSize: 14, fontWeight: '900' },
  drawingExportRow: { flexDirection: 'row', gap: 6, paddingHorizontal: 7, paddingBottom: 7 },
  drawingExportButton: { flex: 1, minHeight: 44, borderWidth: 1, borderColor: palette.border, borderRadius: 13, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF' },
  drawingExportButtonText: { color: palette.ink, fontSize: 12, fontWeight: '900' },
  familyScreen: { flex: 1, backgroundColor: palette.paper },
  familyScreenContent: { paddingHorizontal: 14 },
  familyScreenHeader: { marginBottom: 16 },
  familyBackButton: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', borderRadius: 16, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: palette.border, paddingHorizontal: 15, marginBottom: 18 },
  familyBackButtonText: { color: palette.ink, fontSize: 13, fontWeight: '900' },
  familyScreenEyebrow: { color: palette.coralDark, fontSize: 12, fontWeight: '900', letterSpacing: 1.2 },
  familyScreenTitle: { color: palette.ink, fontSize: 35, lineHeight: 37, letterSpacing: -1.5, fontWeight: '900', marginTop: 8 },
  familyScreenCopy: { color: palette.muted, fontSize: 15, lineHeight: 22, marginTop: 8 },
  familyFeature: { marginTop: 14, borderWidth: 1, borderColor: palette.border, borderRadius: 30, padding: 16, shadowColor: palette.ink, shadowOpacity: 0.08, shadowRadius: 18, shadowOffset: { width: 0, height: 10 }, elevation: 3 },
  familyToneCoral: { backgroundColor: '#FFF0EB' },
  familyToneSky: { backgroundColor: '#E9F8FF' },
  familyToneMint: { backgroundColor: '#E8FBF3' },
  familyToneSun: { backgroundColor: '#FFF5CE' },
  familyFeaturePreview: { width: '100%', aspectRatio: 1.35, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.82)', padding: 12, marginBottom: 16 },
  familyInvitation: { color: palette.coralDark, fontSize: 11, fontWeight: '900', letterSpacing: 1.1 },
  familyFeatureTitle: { color: palette.ink, fontSize: 32, lineHeight: 35, letterSpacing: -1.2, fontWeight: '900', marginTop: 5 },
  familyFeatureCopy: { color: palette.muted, fontSize: 15, lineHeight: 21, marginTop: 7 },
  familyMetaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 12 },
  familyMetaText: { overflow: 'hidden', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.8)', color: palette.ink, fontSize: 12, fontWeight: '800', paddingHorizontal: 10, paddingVertical: 7 },
  familySteps: { gap: 9, marginTop: 16 },
  familyStep: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  familyStepNumber: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: palette.ink },
  familyStepNumberText: { color: '#FFFFFF', fontSize: 13, fontWeight: '900' },
  familyStepText: { flex: 1, color: palette.ink, fontSize: 14, lineHeight: 19, fontWeight: '700' },
  familyActionGrid: { gap: 8, marginTop: 17 },
  familyPrimaryAction: { minHeight: 50, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: palette.coral },
  familyPrimaryActionText: { color: palette.ink, fontSize: 14, fontWeight: '900' },
  familySecondaryAction: { minHeight: 48, borderRadius: 17, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: palette.border, backgroundColor: 'rgba(255,255,255,0.84)' },
  familySecondaryActionText: { color: palette.ink, fontSize: 14, fontWeight: '900' },
  familyChooseLabel: { color: palette.coralDark, fontSize: 11, fontWeight: '900', letterSpacing: 1.1, marginBottom: 3 },
  familyChooseHint: { color: palette.muted, fontSize: 13, lineHeight: 18, marginBottom: 9 },
  familyActivityGrid: { gap: 9, paddingRight: 14 },
  familyActivityCard: { width: 270, minHeight: 108, flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, borderColor: palette.border, borderRadius: 22, padding: 10, backgroundColor: '#FFFFFF' },
  familyActivityCardSelected: { borderColor: palette.coral, backgroundColor: '#FFF8F0' },
  familyActivityPreview: { width: 82, height: 82, borderRadius: 17, backgroundColor: palette.paper, padding: 5 },
  familyActivityCopy: { flex: 1, gap: 5 },
  familyActivityTitle: { color: palette.ink, fontSize: 16, fontWeight: '900' },
  familyActivityMeta: { color: palette.muted, fontSize: 12, fontWeight: '700' },
  heroCard: {
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 34,
    padding: 18,
    marginBottom: 16,
    backgroundColor: palette.surface,
    shadowColor: palette.ink,
    shadowOpacity: 0.09,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 14 },
    elevation: 5,
  },
  heroBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 12,
  },
  heroBadgeEyebrow: {
    flexShrink: 1,
  },
  parentHelpButton: {
    minHeight: 44,
    marginLeft: 'auto',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(164,70,50,0.22)',
    borderRadius: 999,
    backgroundColor: '#FFF7F0',
    paddingHorizontal: 12,
  },
  parentHelpButtonText: {
    color: palette.coralDark,
    fontSize: 12,
    fontWeight: '900',
  },
  parentHelpBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(20,32,51,0.58)',
  },
  parentHelpScroll: {
    flexGrow: 1,
    justifyContent: 'flex-end',
    padding: 8,
  },
  parentHelpCard: {
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 30,
    backgroundColor: palette.surface,
    padding: 20,
    gap: 14,
  },
  parentHelpHeading: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  parentHelpHeadingCopy: {
    flex: 1,
    gap: 5,
  },
  parentHelpEyebrow: {
    color: palette.coralDark,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1.1,
  },
  parentHelpTitle: {
    color: palette.ink,
    fontSize: 27,
    lineHeight: 29,
    fontWeight: '900',
    letterSpacing: -1,
  },
  parentHelpClose: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 16,
    backgroundColor: '#FFFFFF',
  },
  parentHelpCloseText: {
    color: palette.ink,
    fontSize: 30,
    lineHeight: 31,
  },
  parentHelpIntro: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
  },
  parentHelpSteps: {
    gap: 9,
  },
  parentHelpStep: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 18,
    backgroundColor: '#FFFFFF',
    padding: 9,
  },
  parentHelpStepNumber: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: palette.ink,
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '900',
    lineHeight: 30,
    textAlign: 'center',
    overflow: 'hidden',
  },
  parentHelpStepText: {
    flex: 1,
    color: palette.ink,
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '700',
  },
  parentHelpPrivacy: {
    gap: 3,
    borderRadius: 19,
    backgroundColor: '#ECFBF5',
    padding: 12,
  },
  parentHelpPrivacyTitle: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  parentHelpPrivacyText: {
    color: palette.muted,
    fontSize: 12,
    lineHeight: 17,
  },
  parentHelpLinks: {
    flexDirection: 'row',
    gap: 9,
  },
  parentHelpLink: {
    flex: 1,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    backgroundColor: palette.paperStrong,
    paddingHorizontal: 10,
  },
  parentHelpLinkText: {
    color: palette.coralDark,
    fontSize: 13,
    fontWeight: '900',
  },
  brandMark: {
    width: 48,
    height: 48,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.paperStrong,
  },
  eyebrow: {
    color: palette.coralDark,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 1.2,
    textTransform: 'uppercase',
  },
  heroTitle: {
    color: palette.ink,
    fontSize: 30,
    lineHeight: 32,
    letterSpacing: -1.2,
    fontWeight: '900',
  },
  heroCopy: {
    color: palette.muted,
    fontSize: 15,
    lineHeight: 20,
    marginTop: 8,
  },
  uploadPill: {
    minHeight: 68,
    marginTop: 12,
    borderRadius: 25,
    borderWidth: 1,
    borderColor: 'rgba(255, 121, 93, 0.28)',
    backgroundColor: palette.paperStrong,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  uploadCopy: {
    flex: 1,
  },
  uploadTitle: {
    color: palette.ink,
    fontSize: 17,
    fontWeight: '900',
  },
  uploadSmall: {
    color: palette.muted,
    fontSize: 13,
    marginTop: 3,
  },
  customTextCard: {
    marginTop: 10,
    borderRadius: 25,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFFDF8',
    padding: 12,
    gap: 10,
  },
  customTextCopy: {
    gap: 3,
  },
  customTextTitle: {
    color: palette.ink,
    fontSize: 16,
    fontWeight: '900',
  },
  customTextSmall: {
    color: palette.muted,
    fontSize: 12,
    fontWeight: '700',
  },
  customTextInput: {
    minHeight: 48,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    color: palette.ink,
    fontSize: 15,
    fontWeight: '800',
    paddingHorizontal: 12,
  },
  customTextButton: {
    minHeight: 46,
    borderRadius: 17,
    backgroundColor: palette.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  customTextButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '900',
  },
  previousWorkSection: {
    marginBottom: 16,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: 'rgba(24,36,58,0.1)',
    backgroundColor: '#FFFDF8',
    paddingVertical: 12,
    shadowColor: palette.ink,
    shadowOpacity: 0.06,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 3,
  },
  previousWorkHeader: {
    paddingHorizontal: 14,
    marginBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  previousWorkEyebrow: {
    color: palette.coralDark,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  previousWorkTitle: {
    color: palette.ink,
    fontSize: 20,
    fontWeight: '900',
    letterSpacing: -0.7,
    marginTop: 2,
  },
  previousWorkHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  previousWorkCount: {
    minWidth: 34,
    height: 34,
    borderRadius: 999,
    backgroundColor: palette.ink,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  previousWorkCountText: {
    color: '#FFFFFF',
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '900',
  },
  previousWorkClear: {
    minHeight: 48,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(164,70,50,0.24)',
    backgroundColor: '#FFF7F3',
    paddingHorizontal: 10,
  },
  previousWorkClearText: {
    color: palette.coralDark,
    fontSize: 11,
    fontWeight: '900',
  },
  previousWorkEmpty: {
    color: palette.muted,
    fontSize: 13,
    lineHeight: 19,
    paddingHorizontal: 14,
    paddingBottom: 4,
  },
  previousWorkRail: {
    gap: 10,
    paddingHorizontal: 14,
  },
  previousWorkCard: {
    width: 210,
    borderRadius: 23,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    padding: 9,
  },
  previousWorkPreview: {
    height: 132,
    borderRadius: 18,
    backgroundColor: palette.paper,
    overflow: 'hidden',
    padding: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previousWorkPreviewContent: {
    height: '100%',
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previousWorkGuideImage: {
    width: '100%',
    height: '100%',
  },
  previousWorkInk: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  previousWorkName: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
    marginTop: 8,
  },
  previousWorkMeta: {
    color: palette.muted,
    fontSize: 11,
    fontWeight: '800',
    marginTop: 2,
    marginBottom: 8,
  },
  previousWorkActions: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 6,
  },
  previousWorkAction: {
    flex: 1,
    minHeight: 48,
    minWidth: 48,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  previousWorkActionPrimary: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  previousWorkActionText: {
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
  },
  previousWorkActionTextPrimary: {
    color: '#FFFFFF',
  },
  previousWorkActionDisabled: {
    opacity: 0.42,
  },
  discoveryPanel: {
    gap: 10,
    marginBottom: 12,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFF8EF',
    padding: 12,
  },
  discoveryHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  discoveryHeadingCopy: {
    flex: 1,
    gap: 2,
  },
  discoveryEyebrow: {
    color: palette.coralDark,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 1.2,
  },
  discoveryTitle: {
    color: palette.ink,
    fontSize: 20,
    fontWeight: '900',
    letterSpacing: -0.7,
    lineHeight: 22,
  },
  favoritesFilter: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFFFFF',
    paddingLeft: 10,
    paddingRight: 7,
  },
  favoritesFilterActive: {
    borderColor: palette.ink,
    backgroundColor: palette.ink,
  },
  favoritesHeart: {
    color: '#C94151',
    fontSize: 16,
  },
  favoritesFilterText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  favoritesFilterTextActive: {
    color: '#FFFFFF',
  },
  favoritesCount: {
    minWidth: 24,
    height: 24,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.paperStrong,
  },
  favoritesCountText: {
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
  },
  searchLabel: {
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
  },
  drawingSearchInput: {
    minHeight: 50,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFFFFF',
    color: palette.ink,
    paddingHorizontal: 14,
    fontSize: 15,
    fontWeight: '800',
  },
  difficultyStrip: {
    gap: 7,
    paddingRight: 4,
  },
  difficultyChip: {
    minHeight: 42,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 13,
  },
  difficultyChipActive: {
    borderColor: palette.ink,
    backgroundColor: palette.ink,
  },
  difficultyChipText: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  difficultyChipTextActive: {
    color: '#FFFFFF',
  },
  recentPicks: {
    gap: 5,
  },
  recentPicksLabel: {
    color: palette.muted,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 1,
  },
  recentPicksStrip: {
    gap: 7,
    paddingRight: 4,
  },
  recentPick: {
    minHeight: 38,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 11,
  },
  recentPickText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  preferenceMessage: {
    color: palette.coralDark,
    fontSize: 12,
    fontWeight: '800',
  },
  categoryStrip: {
    gap: 8,
    paddingHorizontal: 2,
    paddingBottom: 10,
  },
  categoryChip: {
    minHeight: 44,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: 'rgba(255,255,255,0.82)',
    paddingLeft: 14,
    paddingRight: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  categoryChipActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  categoryText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  categoryTextActive: {
    color: '#FFFFFF',
  },
  categoryCount: {
    minWidth: 24,
    height: 24,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.paperStrong,
  },
  categoryCountActive: {
    backgroundColor: palette.coral,
  },
  categoryCountText: {
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
  },
  templateCount: {
    color: palette.muted,
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 10,
    paddingLeft: 2,
  },
  cardRow: {
    gap: 10,
  },
  drawingCard: {
    flex: 1,
    minHeight: 220,
    marginBottom: 10,
    borderRadius: 25,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    padding: 9,
    shadowColor: palette.ink,
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 3,
  },
  drawingCardAction: {
    flex: 1,
  },
  drawingCardSelected: {
    borderColor: 'rgba(255, 121, 93, 0.55)',
    backgroundColor: '#FFFDF8',
  },
  favoriteButton: {
    width: 44,
    height: 44,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: 'rgba(255,255,255,0.96)',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: palette.ink,
    shadowOpacity: 0.1,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  favoriteButtonActive: {
    borderColor: 'rgba(201,65,81,0.35)',
    backgroundColor: '#FFF0F1',
  },
  favoriteButtonText: {
    color: '#788295',
    fontSize: 18,
    fontWeight: '900',
  },
  favoriteButtonTextActive: {
    color: '#C94151',
  },
  drawingEmptyState: {
    alignItems: 'flex-start',
    gap: 7,
    marginTop: 2,
    borderRadius: 24,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(20,32,51,0.22)',
    backgroundColor: 'rgba(255,255,255,0.7)',
    padding: 20,
  },
  drawingEmptyTitle: {
    color: palette.ink,
    fontSize: 16,
    fontWeight: '900',
  },
  drawingEmptyCopy: {
    color: palette.muted,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 19,
  },
  drawingEmptyButton: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: 999,
    backgroundColor: palette.ink,
    paddingHorizontal: 14,
  },
  drawingEmptyButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '900',
  },
  drawingPreview: {
    aspectRatio: 1,
    borderRadius: 19,
    backgroundColor: palette.paper,
    padding: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  drawingMeta: {
    marginTop: 8,
    gap: 2,
  },
  drawingName: {
    color: palette.ink,
    fontSize: 15,
    fontWeight: '900',
    letterSpacing: -0.35,
  },
  drawingTheme: {
    color: palette.muted,
    fontSize: 12,
    fontWeight: '700',
  },
  difficultyBadge: {
    alignSelf: 'flex-start',
    marginTop: 8,
    borderRadius: 999,
    backgroundColor: palette.paperStrong,
    color: palette.coralDark,
    overflow: 'hidden',
    paddingHorizontal: 8,
    paddingVertical: 4,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 0.7,
    textTransform: 'uppercase',
  },
  practiceShell: {
    flex: 1,
    backgroundColor: palette.paper,
  },
  practiceHeader: {
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    zIndex: 5,
  },
  practiceHeaderButton: {
    minHeight: 46,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  practiceHeaderButtonText: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  practiceTitleCard: {
    flex: 1,
    minHeight: 52,
    borderRadius: 22,
    backgroundColor: palette.ink,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  practiceTitle: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '900',
  },
  practiceSubtitle: {
    color: 'rgba(255,255,255,0.68)',
    fontSize: 12,
    marginTop: 2,
    fontWeight: '700',
  },
  practiceStageCard: {
    flex: 1,
    marginHorizontal: 10,
    marginTop: 8,
    marginBottom: 8,
    borderRadius: 30,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    padding: 8,
    shadowColor: palette.ink,
    shadowOpacity: 0.08,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 14 },
    elevation: 5,
  },
  practiceStageIntro: {
    marginBottom: 12,
  },
  practiceStageEyebrow: {
    color: palette.coralDark,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1.1,
    textTransform: 'uppercase',
  },
  practiceStageTitle: {
    color: palette.ink,
    fontSize: 24,
    lineHeight: 27,
    fontWeight: '900',
    letterSpacing: -0.8,
    marginTop: 4,
  },
  practiceStageCopy: {
    color: palette.muted,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 6,
  },
  practiceOptionsPanel: {
    borderRadius: 24,
    backgroundColor: palette.paper,
    padding: 10,
    gap: 10,
    marginBottom: 12,
  },
  practiceRibbon: {
    gap: 8,
    zIndex: 8,
  },
  practiceToolGrid: {
    flexDirection: 'row',
    gap: 8,
  },
  practiceRibbonButton: {
    flex: 1,
    minWidth: 0,
    minHeight: 68,
    borderRadius: 20,
    backgroundColor: palette.paper,
    borderWidth: 1,
    borderColor: 'rgba(24,36,58,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
    gap: 4,
  },
  practiceRibbonButtonActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  practicePanelDismissLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
  },
  practiceRibbonLabel: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.25,
  },
  practiceRibbonLabelActive: {
    color: '#FFFFFF',
  },
  practiceRibbonPanel: {
    position: 'absolute',
    left: 8,
    right: 8,
    zIndex: 12,
  },
  practicePanelCard: {
    borderRadius: 24,
    backgroundColor: 'rgba(255,250,242,0.98)',
    borderWidth: 1,
    borderColor: 'rgba(24,36,58,0.12)',
    padding: 12,
    gap: 10,
    shadowColor: palette.ink,
    shadowOpacity: 0.14,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
    elevation: 8,
  },
  practicePanelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  practicePanelTitle: {
    flex: 1,
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: -0.2,
  },
  practicePanelClose: {
    minHeight: 48,
    minWidth: 48,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  practicePanelCloseText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  practicePanelSwatches: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  practicePanelSwatch: {
    width: 36,
    height: 36,
    borderRadius: 999,
    borderWidth: 3,
    borderColor: '#FFFFFF',
  },
  practicePanelSwatchActive: {
    borderColor: palette.ink,
  },
  practicePanelButtonGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  practicePanelChoice: {
    minHeight: 48,
    minWidth: 48,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 13,
  },
  practicePanelChoiceActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  practicePanelChoiceAccent: {
    backgroundColor: palette.mint,
    borderColor: 'rgba(23,99,79,0.22)',
  },
  practicePanelChoiceDanger: {
    backgroundColor: '#FFF1F0',
    borderColor: 'rgba(228,83,54,0.24)',
  },
  practicePanelChoiceDisabled: {
    opacity: 0.42,
  },
  practicePanelChoiceText: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  practicePanelChoiceTextActive: {
    color: '#FFFFFF',
  },
  practicePanelChoiceTextAccent: {
    color: '#17634F',
  },
  practicePanelChoiceTextDanger: {
    color: palette.coralDark,
  },
  practiceStickerSelectRail: {
    gap: 8,
    paddingVertical: 2,
  },
  practiceStickerSelectChip: {
    minHeight: 34,
    maxWidth: 140,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: 'rgba(255,255,255,0.82)',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  practiceStickerSelectChipActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  practiceStickerSelectText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  practiceStickerSelectTextActive: {
    color: '#FFFFFF',
  },
  practicePanelFootnote: {
    color: palette.muted,
    fontSize: 11,
    fontWeight: '800',
    lineHeight: 15,
  },
  practiceToolScroller: {
    flexGrow: 0,
    flexShrink: 0,
    height: 66,
    maxHeight: 66,
  },
  practiceToolRail: {
    alignItems: 'center',
    gap: 8,
    paddingRight: 4,
  },
  practiceModeButton: {
    minHeight: 58,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    gap: 10,
  },
  practiceModeButtonActive: {
    borderColor: 'rgba(107,215,183,0.55)',
    backgroundColor: '#E9FFF7',
  },
  practiceModeIconBubble: {
    width: 42,
    height: 42,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.78)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  practiceModeCopy: {
    flex: 1,
    minWidth: 0,
  },
  practiceModeButtonText: {
    color: palette.ink,
    fontSize: 16,
    fontWeight: '900',
  },
  practiceModeButtonTextActive: {
    color: '#17634F',
  },
  practiceModeButtonSubtext: {
    color: palette.muted,
    fontSize: 12,
    fontWeight: '800',
    marginTop: 2,
  },
  practiceToolGroupCompact: {
    height: 58,
    borderRadius: 18,
    backgroundColor: palette.paper,
    borderWidth: 1,
    borderColor: 'rgba(24,36,58,0.08)',
    padding: 8,
    gap: 6,
    justifyContent: 'center',
  },
  practiceOptionGroup: {
    gap: 8,
  },
  practiceOptionLabel: {
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  colorSwatches: {
    flexDirection: 'row',
    gap: 8,
  },
  colorSwatchesCompact: {
    flexDirection: 'row',
    gap: 6,
  },
  colorSwatch: {
    width: 32,
    height: 32,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.9)',
  },
  colorSwatchCompact: {
    width: 25,
    height: 25,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.95)',
  },
  colorSwatchActive: {
    borderColor: palette.ink,
  },
  practiceSegmentedRow: {
    flexDirection: 'row',
    gap: 8,
  },
  practiceSegmentedRowCompact: {
    flexDirection: 'row',
    gap: 6,
  },
  practiceMiniButton: {
    flex: 1,
    minHeight: 38,
    borderRadius: 14,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  practiceMiniButtonCompact: {
    minHeight: 30,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  practiceMiniButtonDisabled: {
    opacity: 0.42,
  },
  practiceMiniButtonActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  practiceMiniButtonText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  practiceMiniButtonTextActive: {
    color: '#FFFFFF',
  },
  practiceCanvas: {
    flex: 1,
    minHeight: 0,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: palette.paper,
    // No border: touch locations and transformed content share the same origin.
  },
  practiceCanvasHint: {
    flex: 1,
    color: palette.muted,
    fontSize: 12,
    fontWeight: '800',
    lineHeight: 16,
    minHeight: 20,
    paddingHorizontal: 4,
    includeFontPadding: false,
  },
  practiceStatusRow: {
    minHeight: 32,
    marginTop: 6,
    marginBottom: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  practiceSaveBadge: {
    borderRadius: 999,
    backgroundColor: '#EAF5EC',
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  practiceSaveBadgeSaving: {
    backgroundColor: '#FFF2D6',
  },
  practiceSaveBadgeError: {
    backgroundColor: '#FFF0EC',
  },
  practiceSaveBadgeText: {
    color: '#28603A',
    fontSize: 10,
    fontWeight: '900',
  },
  practiceSaveBadgeTextSaving: {
    color: '#825B12',
  },
  practiceSaveBadgeTextError: {
    color: palette.coralDark,
  },
  practiceTransformLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    transformOrigin: [0, 0, 0],
  },
  practiceGuide: {
    position: 'absolute',
    top: '6%',
    right: '6%',
    bottom: '6%',
    left: '6%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  practiceGuideImage: {
    width: '100%',
    height: '100%',
  },
  practiceInkLayer: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  practiceStickerFrame: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
  practiceStickerFrameSelected: {
    borderWidth: 2,
    borderColor: palette.coral,
    borderRadius: 14,
    backgroundColor: 'rgba(255,121,93,0.08)',
  },
  practiceStickerImage: {
    width: '100%',
    height: '100%',
  },
  practiceToolbar: {
    paddingHorizontal: 12,
    paddingTop: 2,
    flexDirection: 'row',
    gap: 8,
  },
  practiceToolButton: {
    flex: 1,
    minHeight: 50,
    borderRadius: 18,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  practiceToolButtonPrimary: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  practiceToolButtonDisabled: {
    opacity: 0.42,
  },
  practiceToolButtonText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  practiceToolButtonPrimaryText: {
    color: '#FFFFFF',
  },
  practiceToolButtonHint: {
    color: theme.colors.ink,
    fontSize: theme.type.small.fontSize,
    fontFamily: theme.fontFamily[theme.type.small.fontWeight],
  },
  practiceToolButtonHintHidden: {
    opacity: 0,
  },
  traceShell: {
    flex: 1,
    backgroundColor: palette.camera,
    overflow: 'hidden',
  },
  pointerBoxNone: {
    pointerEvents: 'box-none',
  },
  pointerBoxOnly: {
    pointerEvents: 'box-only',
  },
  cameraFallback: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    backgroundColor: palette.camera,
  },
  fakePaper: {
    position: 'absolute',
    width: '68%',
    height: '46%',
    borderRadius: 28,
    backgroundColor: 'rgba(255,247,234,0.14)',
    transform: [{ rotate: '-4deg' }],
  },
  cameraFallbackTitle: {
    color: '#FFFFFF',
    fontSize: 26,
    fontWeight: '900',
    textAlign: 'center',
  },
  cameraFallbackCopy: {
    color: 'rgba(255,255,255,0.72)',
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 10,
    marginBottom: 18,
  },
  cameraRetryButton: {
    minHeight: 48,
    borderRadius: 999,
    backgroundColor: palette.coral,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  cameraRetryText: {
    color: palette.ink,
    fontSize: 15,
    fontWeight: '900',
  },
  traceHeader: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    zIndex: 5,
  },
  headerButton: {
    minHeight: 46,
    borderRadius: 999,
    backgroundColor: 'rgba(16,25,39,0.68)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  headerButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '900',
  },
  traceTitleCard: {
    flex: 1,
    minHeight: 52,
    borderRadius: 22,
    backgroundColor: 'rgba(16,25,39,0.68)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  traceTitle: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '900',
  },
  traceSubtitle: {
    color: 'rgba(255,255,255,0.68)',
    fontSize: 12,
    marginTop: 2,
    fontWeight: '700',
  },
  iconButton: {
    width: 48,
    height: 48,
    borderRadius: 999,
    backgroundColor: 'rgba(16,25,39,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  overlayWrap: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 28,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.42)',
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  overlayWrapLocked: {
    borderColor: 'rgba(255,121,93,0.72)',
  },
  uploadedOverlayImage: {
    width: '100%',
    height: '100%',
  },
  traceControls: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 12,
    zIndex: 6,
    alignItems: 'center',
  },
  openControlsButton: {
    minHeight: 54,
    borderRadius: 999,
    backgroundColor: palette.surface,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
    shadowColor: '#000',
    shadowOpacity: 0.24,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 8,
  },
  openControlsText: {
    color: palette.ink,
    fontSize: 15,
    fontWeight: '900',
  },
  controlsSheet: {
    width: '100%',
    borderRadius: 32,
    backgroundColor: 'rgba(255,255,255,0.96)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.7)',
    shadowColor: '#000',
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 14 },
    elevation: 10,
  },
  controlsSheetContent: {
    padding: 14,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 44,
    height: 5,
    borderRadius: 999,
    backgroundColor: 'rgba(24,36,58,0.18)',
    marginBottom: 10,
  },
  controlsHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 12,
  },
  controlsTitle: {
    color: palette.ink,
    fontSize: 19,
    fontWeight: '900',
    letterSpacing: -0.5,
  },
  controlsStatus: {
    color: palette.muted,
    fontSize: 12,
    marginTop: 3,
    fontWeight: '700',
  },
  hideButton: {
    minHeight: 38,
    borderRadius: 999,
    backgroundColor: palette.paperStrong,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
  },
  hideButtonText: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  controlGrid: {
    gap: 9,
  },
  controlGroup: {
    borderRadius: 22,
    backgroundColor: palette.paper,
    padding: 10,
  },
  controlLabel: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  controlRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  controlButton: {
    flex: 1,
    minHeight: 42,
    borderRadius: 16,
    backgroundColor: palette.surface,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: palette.border,
    paddingHorizontal: 8,
  },
  controlButtonText: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  controlValue: {
    minWidth: 62,
    minHeight: 42,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.ink,
  },
  controlValueText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '900',
  },
  nudgePanel: {
    marginTop: 10,
    borderRadius: 22,
    backgroundColor: '#F4FAF6',
    padding: 10,
    gap: 8,
  },
  nudgeTitle: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  nudgeRowCenter: {
    flexDirection: 'row',
    justifyContent: 'center',
  },
  nudgeRow: {
    flexDirection: 'row',
    gap: 8,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  actionButton: {
    flex: 1,
    minHeight: 46,
    borderRadius: 18,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionButtonActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  actionButtonText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  actionButtonTextActive: {
    color: '#FFFFFF',
  },
  learningCallout: {
    marginTop: 14,
    marginBottom: 14,
    borderRadius: 26,
    padding: 16,
    backgroundColor: '#EEF8F2',
    borderWidth: 1,
    borderColor: palette.border,
  },
  learningEyebrow: {
    color: palette.coralDark,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 1,
    marginBottom: 5,
  },
  learningCalloutTitle: {
    color: palette.ink,
    fontSize: 25,
    lineHeight: 28,
    fontWeight: '900',
  },
  learningCalloutCopy: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 7,
  },
  learningProgressTrack: {
    height: 8,
    borderRadius: 999,
    backgroundColor: 'rgba(24,36,58,0.1)',
    overflow: 'hidden',
    marginTop: 13,
  },
  learningProgressFill: {
    height: '100%',
    borderRadius: 999,
    backgroundColor: palette.coral,
  },
  learningProgressText: {
    color: palette.muted,
    fontSize: 12,
    fontWeight: '700',
    marginTop: 5,
  },
  learningQuickList: {
    gap: 9,
    paddingTop: 13,
    paddingBottom: 4,
  },
  learningQuickCard: {
    position: 'relative',
    width: 152,
    minHeight: 185,
    borderRadius: 20,
    padding: 9,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: palette.border,
  },
  learningQuickPreview: {
    width: '100%',
    height: 108,
  },
  learningQuickTitle: {
    color: palette.ink,
    fontSize: 14,
    lineHeight: 17,
    fontWeight: '900',
    marginTop: 3,
  },
  learningQuickMeta: {
    color: palette.muted,
    fontSize: 11,
    marginTop: 3,
  },
  learningCompleteMark: {
    position: 'absolute',
    top: 7,
    right: 7,
    width: 27,
    height: 27,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.mint,
  },
  learningCompleteMarkText: {
    color: '#17623A',
    fontWeight: '900',
  },
  learningAllButton: {
    minHeight: 46,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.ink,
    marginTop: 9,
  },
  learningAllButtonText: {
    color: '#FFFFFF',
    fontWeight: '900',
  },
  learningScreen: {
    flex: 1,
    backgroundColor: palette.paper,
  },
  learningScreenContent: {
    paddingHorizontal: 14,
    gap: 14,
  },
  learningScreenHeader: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'flex-start',
  },
  learningHeaderCopy: {
    flex: 1,
  },
  learningScreenTitle: {
    color: palette.ink,
    fontSize: 32,
    lineHeight: 34,
    fontWeight: '900',
  },
  learningScreenLead: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 7,
  },
  learningBackButton: {
    minHeight: 44,
    borderRadius: 16,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  learningBackButtonText: {
    color: palette.ink,
    fontWeight: '900',
  },
  lessonPickerStrip: {
    gap: 9,
    paddingVertical: 2,
  },
  lessonPickerCard: {
    position: 'relative',
    width: 148,
    minHeight: 174,
    borderRadius: 20,
    padding: 9,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  lessonPickerCardActive: {
    borderColor: palette.coral,
    backgroundColor: '#FFF2E8',
  },
  lessonPickerPreview: {
    width: '100%',
    height: 98,
  },
  lessonPickerTitle: {
    color: palette.ink,
    fontSize: 14,
    lineHeight: 17,
    fontWeight: '900',
  },
  lessonPickerMeta: {
    color: palette.muted,
    fontSize: 11,
    marginTop: 3,
  },
  lessonStageCard: {
    borderRadius: 28,
    padding: 15,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  lessonMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 12,
  },
  lessonMetaChip: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
    overflow: 'hidden',
    backgroundColor: palette.paperStrong,
    color: palette.ink,
    fontSize: 11,
    fontWeight: '900',
  },
  lessonStageTitle: {
    color: palette.ink,
    fontSize: 28,
    lineHeight: 31,
    fontWeight: '900',
  },
  lessonStageDescription: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 5,
  },
  lessonFinishedBadge: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 7,
    backgroundColor: palette.mint,
    marginTop: 10,
  },
  lessonFinishedText: {
    color: '#17623A',
    fontSize: 12,
    fontWeight: '900',
  },
  lessonStepRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
    marginVertical: 14,
  },
  lessonStepButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  lessonStepButtonVisited: {
    backgroundColor: palette.mint,
  },
  lessonStepButtonActive: {
    backgroundColor: palette.coral,
    borderColor: palette.coral,
  },
  lessonStepButtonText: {
    color: palette.muted,
    fontSize: 13,
    fontWeight: '900',
  },
  lessonStepButtonTextActive: {
    color: palette.ink,
  },
  lessonPictureCard: {
    width: '100%',
    aspectRatio: 1,
    maxHeight: 470,
    borderRadius: 24,
    padding: 8,
    backgroundColor: '#FFFAF3',
  },
  lessonPictureNote: {
    color: palette.muted,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 5,
  },
  lessonInstructionCard: {
    borderRadius: 23,
    padding: 17,
    backgroundColor: palette.sky,
    marginTop: 13,
  },
  lessonInstructionNumber: {
    width: 48,
    height: 48,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.ink,
    marginBottom: 11,
  },
  lessonInstructionNumberText: {
    color: '#FFFFFF',
    fontSize: 20,
    fontWeight: '900',
  },
  lessonInstructionTitle: {
    color: palette.ink,
    fontSize: 23,
    lineHeight: 27,
    fontWeight: '900',
  },
  lessonInstructionCopy: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 7,
  },
  lessonActionRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 13,
  },
  lessonPrimaryButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    backgroundColor: palette.coral,
  },
  lessonPrimaryButtonText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  lessonSecondaryButton: {
    minWidth: 96,
    minHeight: 48,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 13,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  lessonSecondaryButtonText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
  lessonButtonDisabled: {
    opacity: 0.42,
  },
  lessonWideButton: {
    minHeight: 48,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.ink,
    marginTop: 8,
  },
  lessonWideButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '900',
  },
  handwritingCard: {
    borderRadius: 26,
    padding: 17,
    backgroundColor: '#FFF2E8',
    borderWidth: 1,
    borderColor: palette.border,
  },
  handwritingTitle: {
    color: palette.ink,
    fontSize: 24,
    lineHeight: 27,
    fontWeight: '900',
  },
  handwritingCopy: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 6,
  },
  handwritingInput: {
    minHeight: 49,
    borderRadius: 17,
    paddingHorizontal: 13,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
    color: palette.ink,
    fontSize: 16,
    fontWeight: '700',
    marginVertical: 12,
  },
  setupCoachBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(16,25,39,0.76)',
  },
  setupCoachScroll: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 16,
  },
  setupCoachCard: {
    borderRadius: 30,
    padding: 19,
    backgroundColor: '#FFF9F1',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.65)',
  },
  setupCoachTime: {
    alignSelf: 'flex-start',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 7,
    overflow: 'hidden',
    backgroundColor: palette.ink,
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 0.8,
  },
  setupCoachTitle: {
    color: palette.ink,
    fontSize: 31,
    lineHeight: 33,
    fontWeight: '900',
    marginTop: 10,
  },
  setupCoachCopy: {
    color: palette.muted,
    fontSize: 14,
    lineHeight: 20,
    marginTop: 7,
  },
  setupChecklist: {
    gap: 8,
    marginVertical: 14,
  },
  setupCheck: {
    minHeight: 104,
    borderRadius: 20,
    padding: 12,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  setupCheckComplete: {
    backgroundColor: '#F0FAF4',
    borderColor: 'rgba(23,98,58,0.38)',
  },
  setupCheckNumber: {
    width: 38,
    height: 38,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.paperStrong,
    marginBottom: 7,
  },
  setupCheckNumberComplete: {
    backgroundColor: palette.mint,
  },
  setupCheckNumberText: {
    color: palette.ink,
    fontWeight: '900',
  },
  setupCheckTitle: {
    color: palette.ink,
    fontSize: 16,
    fontWeight: '900',
  },
  setupCheckCopy: {
    color: palette.muted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 3,
  },
  setupCoachActions: {
    flexDirection: 'row',
    gap: 8,
  },
  setupCoachSecondary: {
    flex: 1,
    minHeight: 48,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  setupCoachSecondaryText: {
    color: palette.ink,
    fontWeight: '900',
  },
  setupCoachPrimary: {
    flex: 1,
    minHeight: 48,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.coral,
  },
  setupCoachPrimaryText: {
    color: palette.ink,
    fontWeight: '900',
  },
  childModeExit: {
    position: 'absolute',
    right: 12,
    zIndex: 80,
    minHeight: 48,
    borderRadius: 999,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(16,25,39,0.86)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.32)',
  },
  childModeExitText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '900',
  },
  controlsHeaderActions: {
    flexDirection: 'row',
    gap: 7,
  },
  traceSetupTools: {
    borderRadius: 20,
    backgroundColor: palette.paper,
    padding: 10,
    marginBottom: 9,
  },
  alignmentMemoryCard: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    borderRadius: 20,
    backgroundColor: '#EEF8F2',
    padding: 10,
    marginTop: 9,
  },
  alignmentMemoryCopy: {
    flex: 1,
  },
  alignmentMemoryTitle: {
    color: palette.ink,
    fontSize: 13,
    fontWeight: '900',
  },
  alignmentMemoryText: {
    color: palette.muted,
    fontSize: 11,
    lineHeight: 15,
    marginTop: 2,
  },
  alignmentMemoryActions: {
    flexDirection: 'row',
    gap: 6,
  },
  alignmentMemoryButton: {
    minHeight: 44,
    borderRadius: 14,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.border,
  },
  alignmentMemoryButtonText: {
    color: palette.ink,
    fontSize: 12,
    fontWeight: '900',
  },
  childTraceButton: {
    minHeight: 48,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.coral,
    marginTop: 9,
  },
  childTraceButtonText: {
    color: palette.ink,
    fontSize: 14,
    fontWeight: '900',
  },
})
