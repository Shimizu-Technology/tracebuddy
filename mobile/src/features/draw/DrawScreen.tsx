import { drawingTitle, photoDrawingName } from '../../data/practiceSource'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Redirect, router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, AppState, BackHandler, Platform, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { scheduleOnRN } from 'react-native-worklets'

import type { BrushToolId, PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { isBlankSource } from '../../data/blankPage'
import { isPaperCopy } from '../../data/paperCopyIdentity'
import { lineForSource, paramsForSource, resolvePicture, sourceForPicture } from '../../data/catalog'
import type { ArtLevel, Picture, PictureParams } from '../../data/catalog'
import { keepDrawingImages } from '../../data/drawingImageFiles'
import { drawingImageUris } from '../../data/practiceImageCleanup'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { isWorthKeeping, newDrawing } from '../../data/drawingLibrary'
import { drawFallbackViewState } from '../drawings/drawingsModel'
import type { RemovalProblem } from '../drawings/removalFlow'
import { serializeModePreference } from '../../data/localSettings'
import { drawingToolPreference, writeLocalSetting } from '../../data/nativeStorage'
import { modePreferenceKey } from '../../data/storageKeys'
import { usePictureLine } from '../../data/usePictureLine'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { Icon } from '../../ui/Icon'
import { ArrowClockwiseIcon, DotsThreeIcon } from '../../ui/icons'
import { PageHeader } from '../../ui/PageHeader'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { createFinishSaveFlow, initialFinishSaveState } from '../done/finishDestinationModel'
import { lessonDestination, lessonForSession } from '../learn/lessonPractice'
import { readDrawingToOpen } from '../learn/lessonStorage'
import { photoHandoff } from '../paper/usePhotoLease'
import { PictureLineFeedback } from '../picture/PictureLineFeedback'
import { brushGlyphs } from './brushPresentation'
import { BrushSizes } from './BrushSizes'
import { editorSurface } from './canvasFeedback'
import { DrawingCanvas } from './DrawingCanvas'
import type { CanvasHandle } from './DrawingCanvas'
import { BrushTray, ShadeFan } from './DrawingPickers'
import { ColorRail, DrawTools } from './DrawTools'
import { useDrawMore } from './drawMoreState'
import { setLiveDrawingSession } from './liveDrawingSession'
import {
  emptyDrawingToolPreferences,
  isDrawBrush,
  isStrokeBrush,
  pictureLevelFromSource,
  rememberColorChoice,
  rememberSizeChoice,
  rememberToolChoice,
  resolveInitialDrawingTools,
  unavailableToolAlternative,
} from './drawingToolsModel'
import type { DrawBrushId, DrawingToolPreferences, ResolvedDrawingTools, StrokeBrushId, ToolUnavailableReason } from './drawingToolsModel'
import { supportsFill } from './fillGuide'
import { guideName, hasGuide, toggleGuide, withGuideOpacity } from './guideVisibility'
import { alertChangedElsewhere, alertSaveFailure, reportSaveRetry } from './saveFeedback'
import { useDrawSession } from './useDrawSession'
import type { ClearApproval, SaveOutcome } from './useDrawSession'

type Params = PictureParams & { fresh?: '1' }
type Picker = { kind: 'brushes' } | { kind: 'sizes' } | { kind: 'shades'; index: number; x: number }
/** Four tools of at least 65 pt, then the toolbar's own gap before the screen edge. */
const sideToolsWidth = theme.target.child * 4 + theme.space.lg + theme.space.sm

export default function DrawScreen() {
  const params = useLocalSearchParams<Params>()
  const { sessionId, fresh } = params
  const [loaded, setLoaded] = useState<SavedPracticeSession | null>()
  const [reloadToken, setReloadToken] = useState(0)
  // Only a failed read suggests checking space; a drawing that isn't there (deleted, or a stale link) just says so.
  const [readFailed, setReadFailed] = useState(false)
  const [picture] = useState(() => sessionId ? null : resolvePicture(params))
  const line = usePictureLine(sessionId && loaded ? { line: lineForSource(loaded.source) } : picture, reloadToken)

  useEffect(() => {
    if (!sessionId) return
    let active = true
    void readDrawingToOpen(sessionId).then((saved) => {
      if (!active) return
      setReadFailed(false)
      setLoaded(saved && fresh === '1' ? newDrawing(saved.source) : saved)
    }).catch(() => {
      if (!active) return
      setReadFailed(true)
      setLoaded(null)
    })
    return () => { active = false }
  }, [fresh, sessionId, reloadToken])

  // A paper keepsake has no ink to continue: show its photo.
  if (sessionId && loaded?.paperPhoto && fresh !== '1') return <Redirect href={{ pathname: '/keepsake/[sessionId]', params: { sessionId } }} />

  const lesson = sessionId && lessonForSession(sessionId)
  if (lesson && loaded && fresh !== '1' && !loaded.lessonFinished) {
    return <Redirect href={lessonDestination(lesson)} />
  }

  if (line.status === 'ready') {
    if (sessionId && loaded) return <PrepareDrawing key={loaded.sessionId} initial={loaded} guideSvg={line.xml} wasSaved={fresh !== '1'} params={params} />
    if (picture) return <NewDrawing picture={picture} guideSvg={line.xml} params={params} />
  }

  const fallback = drawFallbackViewState({ sessionId, loaded, readFailed, lineStatus: line.status })
  // A saved drawing goes back to My drawings; a picture goes back Home to pick another.
  const goBack = () => {
    if (router.canGoBack?.()) router.back()
    else router.replace?.(sessionId ? '/drawings' : '/')
  }
  return <SafeAreaView style={styles.page}>
    <PageHeader title="On the screen" onBack={goBack} />
    <View style={styles.empty}>
      {fallback.kind === 'loading' ? <PictureLineFeedback status="loading" /> : <>
        <Text variant="heading" style={styles.emptyText}>{fallback.title}</Text>
        <Text tone="muted" style={styles.emptyText}>{fallback.detail}</Text>
        <View style={styles.emptyActions}>
          {fallback.canRetry && <Button label="Try again" onPress={() => { if (sessionId) setLoaded(undefined); setReloadToken((token) => token + 1) }} />}
          <Button label="Go back" target="adult" variant={fallback.canRetry ? 'secondary' : 'primary'} onPress={goBack} />
        </View>
      </>}
    </View>
  </SafeAreaView>
}

function NewDrawing({ picture, guideSvg, params }: { picture: Picture; guideSvg: string; params: Params }) {
  const [initial] = useState(() => newDrawing(sourceForPicture(picture, guideSvg)))
  return <PrepareDrawing initial={initial} guideSvg={guideSvg} wasSaved={false} level={picture.level} params={params} />
}

function PrepareDrawing({
  initial, guideSvg, wasSaved, level, params,
}: {
  initial: SavedPracticeSession
  guideSvg: string
  wasSaved: boolean
  level?: ArtLevel
  params: Params
}) {
  const [preferences, setPreferences] = useState<DrawingToolPreferences>()
  const resolvedLevel = level ?? pictureLevelFromSource(initial.source)
  const fillAvailable = supportsFill(guideSvg, initial.source.kind === 'upload')

  useEffect(() => {
    let active = true
    void drawingToolPreference.read()
      .then(({ value }) => { if (active) setPreferences(value) })
      .catch(() => { if (active) setPreferences(emptyDrawingToolPreferences) })
    return () => { active = false }
  }, [])

  if (!preferences) {
    return (
      <SafeAreaView style={styles.page}>
        <PageHeader title="On the screen" />
        <View style={styles.empty}>
          <PictureLineFeedback status="loading" />
        </View>
      </SafeAreaView>
    )
  }

  const resolvedTools = resolveInitialDrawingTools({
    isNewDrawing: !wasSaved,
    level: resolvedLevel,
    fillAvailable,
    savedSession: initial,
    preferences,
  })
  const startingSession: SavedPracticeSession = wasSaved ? initial : {
    ...initial,
    brushToolId: resolvedTools.brushToolId,
    markerWidth: resolvedTools.markerWidth,
    markerColor: resolvedTools.markerColor,
  }
  return (
    <ActiveDrawing
      initial={startingSession}
      resolvedTools={resolvedTools}
      level={resolvedLevel}
      guideSvg={guideSvg}
      wasSaved={wasSaved}
      params={params}
    />
  )
}

function ActiveDrawing({
  initial, resolvedTools, level, guideSvg, wasSaved, params,
}: {
  initial: SavedPracticeSession
  resolvedTools: ResolvedDrawingTools
  level?: ArtLevel
  guideSvg: string
  wasSaved: boolean
  params: Params
}) {
  const canvas = useRef<CanvasHandle>(null)
  const returningFromDone = useRef<string | null>(null)
  const {
    session, change, undoStroke, redoStroke, canRedo, saveLatest, saveInBackground, saveCopy, freeze, release, clear,
    refreshStamp, verify, saveFailed, changedElsewhere, deleted,
  } = useDrawSession(initial, wasSaved, canvas, returningFromDone)
  const { setMore } = useDrawMore()
  const [busy, setBusy] = useState(false)
  const [finishState, setFinishState] = useState(initialFinishSaveState)
  const [finishFlow] = useState(() => createFinishSaveFlow(setFinishState))
  const finishing = finishState.phase === 'saving'
  const [moreOpen, setMoreOpen] = useState(false)
  const [picker, setPicker] = useState<Picker | null>(null)
  const [toolbarHeight, setToolbarHeight] = useState(0)
  const [fillHint, setFillHint] = useState<string | null>(null)
  const fillAvailable = supportsFill(guideSvg, session.source.kind === 'upload')
  const pageHasGuide = hasGuide(session.source, guideSvg)
  const [unavailableReason, setUnavailableReason] = useState<ToolUnavailableReason | null>(() => (
    !fillAvailable && initial.brushToolId === 'fill' ? 'unsupported-picture' : null
  ))
  const [missingPhoto, setMissingPhoto] = useState(false)
  const [colorChoices, setColorChoices] = useState<Record<number, string>>(() => resolvedTools.colorChoices)
  const [room, setRoom] = useState({ width: 0, height: 0 })
  const running = useRef(false)
  const [lastBrush, setLastBrush] = useState<DrawBrushId>(resolvedTools.lastBrush)
  const [lastStrokeBrush, setLastStrokeBrush] = useState<StrokeBrushId>(resolvedTools.lastStrokeBrush)
  const navigation = useNavigation()
  // Track this route's live sessionId in memory so On paper sees a Save-a-copy switch without remounting the editor.
  const routeKey = useRef<string | undefined>(undefined)
  if (routeKey.current === undefined) {
    const state = navigation.getState?.()
    const current = state?.routes[state.index]
    if (current?.name === 'draw/[id]' && typeof current.key === 'string') routeKey.current = current.key
  }
  useEffect(() => {
    if (!routeKey.current) return
    return setLiveDrawingSession(routeKey.current, session.sessionId)
  }, [session.sessionId])
  // What the More sheet left for this screen once it closes: leave a deleted drawing, or explain a changed one.
  const afterMore = useRef<'leave' | 'changed' | null>(null)
  const { width, height, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const tablet = Math.min(width, height) >= theme.layout.threeColumns
  const landscape = width > height
  const floatingSheet = Platform.OS === 'ios' && Platform.isPad
  const sideTools = landscape && !moreOpen
  // Turning the phone puts all four sizes in the toolbar, so the ones opened over the picture would be a second set.
  if (picker?.kind === 'sizes' && (sideTools || tablet)) setPicker(null)
  const portraitRail = tablet && !landscape && !moreOpen
  const side = Math.floor(Math.min(room.width, room.height))
  const stackedHeader = !tablet && !landscape && fontScale >= theme.layout.stackedHeaderFontScale

  const { source, stickers } = session
  const isBlank = isBlankSource(source)
  const isPaperCopyPage = isPaperCopy(session)
  const goBack = useCallback(() => {
    if (router.canGoBack?.() === false) router.replace?.('/')
    else navigation.goBack()
  }, [navigation])
  const showMissingPhoto = useCallback(() => setMissingPhoto(true), [])
  const dismissPicker = useCallback(() => setPicker(null), [])
  const swipePicker = Gesture.Pan().activeOffsetY(theme.space.lg).failOffsetX([-theme.space.xl, theme.space.xl])
    .onEnd(({ translationY }) => {
      if (translationY >= theme.space.xl) scheduleOnRN(dismissPicker)
    })
  // Android Back closes an open tray or shade fan before it can leave the drawing.
  useEffect(() => {
    if (!picker) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      dismissPicker()
      return true
    })
    return () => subscription.remove()
  }, [dismissPicker, picker])
  useEffect(() => {
    const releaseImages = keepDrawingImages(drawingImageUris({ source, stickers }))
    const releaseHandoff = source.uploadedImage?.uri ? photoHandoff.hold(source.uploadedImage.uri) : undefined
    return () => {
      void releaseHandoff?.()
      void releaseImages()
    }
  }, [source, stickers])

  useEffect(() => () => { finishFlow.cancel() }, [finishFlow])

  const offerCopy = useRef<() => void>(() => undefined)
  useFocusEffect(useCallback(() => {
    setMoreOpen(false)
    if (returningFromDone.current) {
      finishFlow.reset()
      void refreshStamp(returningFromDone.current)
      returningFromDone.current = null
      release()
      setBusy(false)
    } else void verify() // A Delete or restore made on another screen shows at once, not at the next stroke.
    const notice = afterMore.current
    afterMore.current = null
    if (notice === 'leave') navigation.goBack()
    if (notice === 'changed') alertChangedElsewhere(() => offerCopy.current())
  }, [finishFlow, navigation, refreshStamp, release, verify]))

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') void saveInBackground()
    })
    return () => subscription.remove()
  }, [saveInBackground])

  /** One action at a time. Done keeps its hold until the editor regains focus. */
  async function transact<Result>(action: () => Promise<Result>): Promise<Result | false> {
    if (running.current) return false
    running.current = true
    setBusy(true)
    try {
      return await action()
    } finally {
      running.current = false
      if (!returningFromDone.current) {
        release()
        setBusy(false)
      }
    }
  }

  /** Delete removed this drawing while it was open, or Done was tapped on an untouched blank: leave without saving. */
  function afterDelete(outcome: SaveOutcome | false) {
    if (outcome === 'deleted' || outcome === 'empty') goBack()
    if (outcome === 'changed') alertChangedElsewhere(copyHere)
  }

  /** Save again, or after a change elsewhere Save a copy: the marks become a new drawing and editing goes on there. */
  function retrySave(copy = changedElsewhere) {
    void transact(async () => {
      const outcome = copy ? await saveCopy() : await saveLatest()
      reportSaveRetry(outcome, copy, () => retrySave(copy))
      return outcome
    }).then(afterDelete)
  }
  function copyHere() { retrySave(true) }
  offerCopy.current = copyHere

  function leave(action: Parameters<typeof navigation.dispatch>[0], copy = false) {
    void transact(async () => {
      const outcome = copy ? await saveCopy() : await saveLatest('leave')
      if (outcome === 'failed') { alertSaveFailure(() => leave(action, copy)); return false }
      // Never write over a drawing changed elsewhere: keep these marks as a copy first, or stay.
      if (outcome === 'changed') { alertChangedElsewhere(() => leave(action, true)); return false }
      navigation.dispatch(action)
      return true
    })
  }

  // The canvas can hold ink that has not reached the session yet.
  usePreventRemove(true, ({ data }) => {
    if (running.current) return
    leave(data.action)
  })

  /** The approved Start over. A drawing deleted or changed elsewhere closes the sheet, and this screen takes it from there. */
  async function startOver(approval: ClearApproval): Promise<'done' | RemovalProblem> {
    if (!approval.isCurrent()) return 'failed'
    finishFlow.cancel()
    await canvas.current?.hold()
    const resetBrush: DrawBrushId = lastBrush === 'fill' && !fillAvailable ? lastStrokeBrush : lastBrush
    const outcome = await clear(undefined, resetBrush, approval)
    if (outcome === 'failed' || outcome === 'retry' || outcome === 'full') return outcome === 'full' ? 'full' : 'failed'
    if (outcome === 'edited') return 'changed'
    if (outcome === 'deleted') afterMore.current = 'leave'
    if (outcome === 'changed') afterMore.current = 'changed'
    if (outcome !== 'cleared') return 'done'
    setFillHint(null)
    const nextBrush = session.brushToolId === 'eraser' ? resetBrush : session.brushToolId
    setUnavailableReason(!fillAvailable && nextBrush === 'fill' ? 'unsupported-picture' : null)
    canvas.current?.fit()
    return 'done'
  }

  function openMore() {
    if (running.current || moreOpen) return
    setMore({
      sessionId: session.sessionId,
      ...(!isBlank && !isPaperCopyPage ? {
        guideOpacity: session.guideOpacity,
        guideHint: pageHasGuide && session.guideHidden ? `Move this to show the hidden ${guideName(session).toLowerCase()} again.` : undefined,
        onOpacity: (guideOpacity) => change((value) => withGuideOpacity(value, guideOpacity)),
        onPaper: async () => {
          const result = await transact(async () => {
            const outcome = await saveLatest()
            if (outcome === 'deleted') afterMore.current = 'leave'
            if (outcome === 'changed') afterMore.current = 'changed'
            if (outcome !== 'saved') return { next: outcome === 'failed' ? 'retry' as const : 'close' as const }
            await writeLocalSetting(modePreferenceKey, () => serializeModePreference('camera'), () => true).catch(() => undefined)
            const picture = params.sessionId ? paramsForSource(session.source) : params
            return { next: 'paper' as const, params: picture.photo ? { ...picture, photo: currentDrawingImageUri(picture.photo) } : picture }
          })
          return result || { next: 'stay' as const }
        },
      } : {}),
      onFit: () => canvas.current?.fit(),
      startOver: async () => {
        const page = await freeze()
        return {
          title: drawingTitle(page),
          kept: isWorthKeeping(page, 'start-over'),
          remove: async (isCurrent) => await transact(() => startOver({ page, isCurrent })) || 'failed',
        }
      },
      endStartOver: release,
    })
    setMoreOpen(true)
    router.push('/draw-more')
  }

  const addStroke = useCallback((stroke: PracticeStroke) => {
    change((value) => ({ ...value, strokes: [...value.strokes, stroke] }))
  }, [change])

  function undo() {
    if (returningFromDone.current) return
    void transact(async () => {
      // The last stroke may already be visible while its JS commit is still queued.
      await canvas.current?.hold()
      undoStroke()
    })
  }

  function redo() {
    if (returningFromDone.current) return
    void transact(async () => {
      // Wait for any stroke under the finger so a new edit clears Redo before Redo can run.
      await canvas.current?.hold()
      redoStroke()
    })
  }

  function finish() {
    if (returningFromDone.current || running.current) return
    const attempt = finishFlow.begin(session.sessionId)
    if (!attempt) return
    void transact(async () => {
      const outcome = await saveLatest((value) => ({ ...value, finishedAt: new Date().toISOString() }))
      const settled = finishFlow.settle(attempt.attemptId, outcome)
      if (settled.kind === 'stale') return null
      if (settled.kind === 'failed') alertSaveFailure(finish)
      if (settled.kind === 'confirmed') {
        returningFromDone.current = session.sessionId
        router.push({ pathname: '/done', params: { sessionId: session.sessionId } })
      }
      return outcome
    }).then((outcome) => {
      if (outcome === false) finishFlow.cancel()
      else if (outcome) afterDelete(outcome)
    })
  }

  function pickTool(brushToolId: BrushToolId) {
    setPicker(null)
    setFillHint(null)
    if (brushToolId === 'fill' && !fillAvailable) {
      setUnavailableReason('unsupported-picture')
      return
    }
    setUnavailableReason(null)
    if (isDrawBrush(brushToolId)) setLastBrush(brushToolId)
    if (isStrokeBrush(brushToolId)) setLastStrokeBrush(brushToolId)
    change((value) => ({ ...value, brushToolId }))
    void drawingToolPreference.update((current) => rememberToolChoice(current, brushToolId)).catch(() => undefined)
  }

  function pickSize(markerWidth: number) {
    setPicker(null)
    change((value) => ({ ...value, markerWidth }))
    void drawingToolPreference.update((current) => rememberSizeChoice(current, markerWidth)).catch(() => undefined)
  }

  function pickColor(markerColor: string, crayonIndex?: number) {
    setPicker(null)
    const nextBrush: DrawBrushId = lastBrush === 'fill' && !fillAvailable ? lastStrokeBrush : lastBrush
    const switchedBrush = session.brushToolId !== nextBrush ? nextBrush : undefined
    if (session.brushToolId === 'fill' && !fillAvailable) setUnavailableReason(null)
    change((value) => ({ ...value, markerColor, brushToolId: nextBrush }))
    if (crayonIndex !== undefined) setColorChoices((choices) => ({ ...choices, [crayonIndex]: markerColor }))
    void drawingToolPreference.update((current) => (
      rememberColorChoice(
        current,
        markerColor,
        crayonIndex,
        switchedBrush ?? (current.brushToolId === 'eraser' ? nextBrush : undefined),
      )
    )).catch(() => undefined)
  }

  const surface = editorSurface({ busy, deleted, changedElsewhere, saveFailed })
  const saveAction = surface.action && {
    kind: surface.action.kind,
    onPress: surface.action.kind === 'deleted' ? () => navigation.goBack() : surface.action.kind === 'copy' ? copyHere : () => retrySave(),
    disabled: surface.actionDisabled,
  }
  const trayAlternative = unavailableToolAlternative('unsupported-picture', lastStrokeBrush, level)
  const activeAlternative = unavailableReason ? unavailableToolAlternative(unavailableReason, lastStrokeBrush, level) : null
  const tools = (
    <DrawTools
      session={session}
      lastBrush={lastBrush}
      lastStrokeBrush={lastStrokeBrush}
      fillAvailable={fillAvailable}
      canRedo={canRedo}
      busy={busy || deleted}
      finishing={finishing}
      compact={!tablet}
      vertical={sideTools}
      onBrushTray={() => setPicker({ kind: 'brushes' })}
      onSizeTray={() => setPicker({ kind: 'sizes' })}
      onSize={pickSize}
      onTool={pickTool}
      onGuide={pageHasGuide ? () => change(toggleGuide) : undefined}
      onUndo={undo}
      onRedo={redo}
      onDone={finish}
    />
  )
  const rail = (vertical = false) => (
    <ColorRail
      selected={session.markerColor}
      choices={colorChoices}
      vertical={vertical}
      disabled={busy || deleted}
      erasing={session.brushToolId === 'eraser'}
      onPick={pickColor}
      onShades={(index, x) => setPicker({ kind: 'shades', index, x })}
    />
  )
  const pickerWidth = width - insets.left - insets.right - (sideTools ? sideToolsWidth + theme.space.xs : 0)
  const pickerMaxHeight = Math.max(160, height - insets.top - insets.bottom - (sideTools ? theme.space.lg : toolbarHeight + theme.space.xl))

  return (
    <SafeAreaView style={styles.page}>
      <View style={styles.content} accessibilityElementsHidden={Boolean(picker)}
        importantForAccessibility={picker ? 'no-hide-descendants' : 'auto'}>
        <PageHeader title={session.source.kind === 'upload' && !isPaperCopyPage ? photoDrawingName : session.source.drawingName} centered stacked={stackedHeader}
          trailing={<View style={styles.headerActions}>
            <CanvasButton glyph={ArrowClockwiseIcon} label="Turn picture" accessibilityHint="Turns the picture a quarter turn." haptic onPress={() => canvas.current?.turn()} disabled={busy || moreOpen || deleted} />
            <CanvasButton glyph={DotsThreeIcon} label="More"
              accessibilityHint={isBlank || isPaperCopyPage ? 'Fit to screen and start over.' : 'Guide strength, fit to screen, trace on paper, and start over.'}
              onPress={openMore} disabled={busy || moreOpen || deleted} />
          </View>} />
        {finishing && (
          <View style={styles.savingBanner} accessibilityRole="progressbar" accessibilityLabel="Saving to My drawings">
            <ActivityIndicator size="small" color={theme.colors.ink} />
            <Text variant="label" style={styles.savingText}>Saving to My drawings…</Text>
          </View>
        )}
        {missingPhoto && <Text variant="label" tone="muted" accessibilityLiveRegion="polite" style={styles.status}>
          {isPaperCopyPage ? 'This photo couldn’t open. You can still keep drawing, or go back.' : 'A photo could not open. You can still keep drawing.'}
        </Text>}
        {fillHint && !activeAlternative && <Text variant="label" tone="muted" accessibilityLiveRegion="polite" style={styles.status}>{fillHint}</Text>}
        {activeAlternative && (
          <View style={styles.alternativeBanner} accessibilityLiveRegion="polite">
            <Text variant="label" style={styles.alternativeMessage}>{activeAlternative.message}</Text>
            <PressTarget
              accessibilityLabel={activeAlternative.alternativeLabel}
              accessibilityHint="Switches from Fill to a brush."
              disabled={busy || deleted}
              onPress={() => pickTool(activeAlternative.alternativeBrush)}
              style={styles.alternativeAction}>
              <Icon glyph={brushGlyphs[activeAlternative.alternativeBrush]} />
              <Text variant="label" style={styles.alternativeActionText}>{activeAlternative.alternativeLabel}</Text>
            </PressTarget>
          </View>
        )}
        <View style={styles.workspace}>
          <View style={styles.canvasArea} onLayout={({ nativeEvent: { layout } }) => setRoom((current) => (current.width === layout.width && current.height === layout.height) ? current : layout)}>
            {side > 0 && <DrawingCanvas ref={canvas} area={room} side={side} session={session} guideSvg={guideSvg}
              disabled={surface.canvasDisabled || moreOpen || Boolean(picker)} onStroke={addStroke}
              onFillHint={setFillHint} onFillUnavailable={setUnavailableReason} onImageError={showMissingPhoto}
              saveAction={saveAction} />}
          </View>
          {(sideTools || portraitRail) && <View style={styles.sideRail}>{rail(true)}</View>}
          {sideTools && <ScrollView style={styles.sideTools} contentContainerStyle={styles.sideToolsContent}>{tools}</ScrollView>}
        </View>
        {moreOpen ? <View style={{ height: height * (theme.sheet.drawDetent + (floatingSheet ? theme.sheet.tabletClearance : 0)) }} />
          : !sideTools && <View style={styles.bottomTools} onLayout={({ nativeEvent }) => setToolbarHeight(nativeEvent.layout.height)}>
              {!portraitRail && rail()}{tools}
            </View>}
      </View>
      {picker && (
        <View style={[styles.overlay, { top: insets.top, bottom: insets.bottom, left: insets.left, right: insets.right }]}
          accessibilityViewIsModal onAccessibilityEscape={dismissPicker}>
          <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel="Close picker" onPress={dismissPicker} />
          <View pointerEvents="box-none" style={[styles.picker, sideTools ? styles.pickerBesideTools : { bottom: toolbarHeight + theme.space.xs }]}>
            <GestureDetector gesture={swipePicker}>
              <View pointerEvents="box-none">
                {picker.kind === 'brushes'
                  ? <BrushTray selected={session.brushToolId} fillAvailable={fillAvailable} alternative={trayAlternative}
                      alignRight={sideTools} maxHeight={pickerMaxHeight} onPick={pickTool} />
                  : picker.kind === 'sizes' ? <BrushSizes session={session} floating onSize={pickSize} />
                  : <ShadeFan selected={session.markerColor} index={picker.index} anchorX={picker.x - insets.left}
                      width={pickerWidth} onPick={(color) => pickColor(color, picker.index)} />}
              </View>
            </GestureDetector>
          </View>
        </View>
      )}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  content: { flex: 1 },
  workspace: { flex: 1, flexDirection: 'row', justifyContent: 'center' },
  canvasArea: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 1 },
  headerActions: { flexDirection: 'row', gap: theme.space.sm },
  savingBanner: {
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', alignSelf: 'center',
    gap: theme.space.sm, marginHorizontal: theme.space.md, marginBottom: theme.space.xs,
    paddingHorizontal: theme.space.md, paddingVertical: theme.space.xs,
    borderRadius: theme.radius.full, backgroundColor: theme.pastels.mint,
  },
  savingText: { fontFamily: theme.fontFamily[800], textAlign: 'center', flexShrink: 1 },
  status: { textAlign: 'center', paddingHorizontal: theme.space.lg },
  alternativeBanner: {
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center',
    gap: theme.space.sm, marginHorizontal: theme.space.md, marginBottom: theme.space.xs,
    paddingHorizontal: theme.space.md, paddingVertical: theme.space.xs,
    borderRadius: theme.radius.tile, backgroundColor: theme.pastels.butter,
  },
  alternativeMessage: { flexShrink: 1, textAlign: 'center' },
  alternativeAction: {
    minHeight: theme.target.adult, paddingHorizontal: theme.space.md, paddingVertical: theme.space.xs,
    flexDirection: 'row', alignItems: 'center', gap: theme.space.xs,
    borderRadius: theme.radius.full, backgroundColor: theme.pastels.peach,
  },
  alternativeActionText: { fontFamily: theme.fontFamily[800] },
  sideRail: { width: theme.target.child + theme.space.sm, marginRight: theme.space.sm },
  sideTools: { width: sideToolsWidth, flexGrow: 0 },
  sideToolsContent: { flexGrow: 1, justifyContent: 'center', paddingVertical: theme.space.sm },
  bottomTools: { gap: theme.space.xs, paddingVertical: theme.space.xs },
  overlay: { ...StyleSheet.absoluteFill, zIndex: 1 },
  picker: { position: 'absolute', left: 0, right: 0 },
  pickerBesideTools: { top: 0, bottom: 0, right: sideToolsWidth + theme.space.xs, justifyContent: 'center' },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, padding: theme.space.lg },
  emptyText: { textAlign: 'center' },
  emptyActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
})
