import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Alert, AppState, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import Animated, { ReduceMotion, ZoomIn, useReducedMotion } from 'react-native-reanimated'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { drawingLessonById } from '../../../../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../../../../shared/lessons/drawingLessons'
import { lessonGeometryLoaders } from '../../../../shared/lessons/lesson-geometry.generated'
import type { PracticeStroke, SavedPracticeSession } from '../../../practiceStorageModel'
import { resolvePicture, sourceForPicture } from '../../data/catalog'
import { newDrawing } from '../../data/drawingLibrary'
import { reefEnabled } from '../../devKit'
import { SendToReefButton } from '../reef/SendToReefButton'
import { checkSpace } from '../../data/libraryRecoveryText'
import { usePictureLine } from '../../data/usePictureLine'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { Icon } from '../../ui/Icon'
import type { IconGlyph } from '../../ui/Icon'
import { ArrowClockwiseIcon, ArrowCounterClockwiseIcon, ArrowUUpLeftIcon, ArrowUUpRightIcon, CaretLeftIcon, CaretRightIcon, CheckIcon,
  CopyIcon, CrosshairSimpleIcon, EraserIcon, ImageIcon, SpeakerHighIcon, SpeakerSlashIcon, SparkleIcon, XIcon,
} from '../../ui/icons'
import { PageHeader } from '../../ui/PageHeader'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { DrawingCanvas } from '../draw/DrawingCanvas'
import type { CanvasHandle } from '../draw/DrawingCanvas'
import { PracticeInk } from '../draw/PracticeInk'
import { editorSurface } from '../draw/canvasFeedback'
import { hasLessonStepStrokes, lessonStepRedoKind, lessonStepUndoKind } from '../draw/drawingHistory'
import { alertChangedElsewhere, alertSaveFailure, alertStartOverFailure, reportSaveRetry } from '../draw/saveFeedback'
import { useDrawSession } from '../draw/useDrawSession'
import type { SaveOutcome } from '../draw/useDrawSession'
import { LessonArt, StillExample } from './LessonArt'
import { WatchArt } from './WatchArt'
import { createLessonCue, demoTimeline } from './lessonCue'
import { freshLessonDrawing, lessonPlayerLayout, lessonResume } from './lessonPractice'
import { lessonProgressGuard, readLessonAttempt, readLessonMuted, restartSavedLesson, saveLessonMuted, saveLessonProgress } from './lessonStorage'
import { useLessonSpeech } from './useLessonSpeech'

type Resume = ReturnType<typeof lessonResume>
type OpenLesson = { initial: SavedPracticeSession; wasSaved: boolean; progress: Resume; muted: boolean; cardsOnly?: boolean }
type Support = 'trace' | 'copy'
type Phase = 'lesson' | 'finish'

const cueTimers = { setTimeout: (run: () => void, ms: number) => setTimeout(run, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) }
const celebration = ZoomIn.duration(360).reduceMotion(ReduceMotion.System)

export default function LessonScreen() {
  const { id, level, cards } = useLocalSearchParams<{ id: string; level: string; cards?: string }>()
  const lesson = useMemo(() => {
    const metadata = drawingLessonById(`${level}/${id}`)
    const geometry = metadata && lessonGeometryLoaders[metadata.id]?.()
    return metadata && geometry ? { ...metadata, ...geometry } : undefined
  }, [id, level])
  if (lesson) return <LoadLesson key={`${lesson.id}:${cards === '1' ? 'cards' : 'lesson'}`} lesson={lesson} cards={cards === '1'} />
  return <LessonLoading status="error" />
}

function LoadLesson({ lesson, cards }: { lesson: DrawingLesson; cards: boolean }) {
  const picture = useMemo(() => resolvePicture({ id: lesson.pictureId, level: lesson.level }), [lesson])
  const [attempt, setAttempt] = useState(0)
  const guide = usePictureLine(picture, attempt)
  const guideSvg = guide.status === 'ready' ? guide.xml : undefined
  const [loaded, setLoaded] = useState<{ attempt: number; value: OpenLesson | null }>()
  const cardsInitial = useMemo(
    () => picture && guideSvg !== undefined ? newDrawing(sourceForPicture(picture, guideSvg)) : undefined,
    [guideSvg, picture],
  )

  useEffect(() => {
    if (!picture || guideSvg === undefined) return
    let active = true
    void Promise.all([readLessonAttempt(lesson), readLessonMuted().catch(() => false)])
      .then(([{ drawing, progress, archive }, muted]) => {
        if (!active) return
        const initial = drawing ?? freshLessonDrawing(lesson, newDrawing(sourceForPicture(picture, guideSvg)), progress, archive)
        setLoaded({ attempt, value: { initial, wasSaved: Boolean(drawing), progress: lessonResume(progress, lesson, drawing), muted } })
      }).catch(() => { if (active) setLoaded({ attempt, value: null }) })
    return () => { active = false }
  }, [attempt, guideSvg, lesson, picture])

  const attemptResult = loaded?.attempt === attempt ? loaded.value : undefined
  if (attemptResult) {
    // Follow step cards on an already-finished lesson opens Step 1 on a separate blank page so the finished attempt stays intact.
    const data = cards && attemptResult.progress.finished && cardsInitial
      ? { initial: cardsInitial, wasSaved: false, progress: { step: 0, finished: false }, muted: attemptResult.muted, cardsOnly: true }
      : attemptResult
    return <LessonPlayer lesson={lesson} data={data} />
  }
  const failed = !picture || guide.status === 'error' || attemptResult === null
  return <LessonLoading status={failed ? 'error' : 'loading'} detail={attemptResult === null ? `${checkSpace}.` : undefined} retry={() => setAttempt((value) => value + 1)} />
}

function LessonLoading({ status, detail, retry }: { status: 'loading' | 'error'; detail?: string; retry?: () => void }) {
  return (
    <SafeAreaView style={styles.page}>
      <PageHeader title="Learn to draw" onBack={leaveLesson} />
      <View style={styles.empty}>
        {status === 'loading'
          ? <ActivityIndicator color={theme.colors.ink} accessibilityLabel="Opening lesson" />
          : <>
            <Text variant="heading">This lesson could not open.</Text>
            {detail && <Text tone="muted" style={styles.emptyDetail}>{detail}</Text>}
            {retry && <Button label="Try again" onPress={retry} />}
          </>}
      </View>
    </SafeAreaView>
  )
}

function leaveLesson() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

function LessonPlayer({ lesson, data }: { lesson: DrawingLesson; data: OpenLesson }) {
  const canvas = useRef<CanvasHandle>(null)
  const {
    session, change, lessonHistory, clearLessonStep, undoLessonStep, redoLessonStep,
    saveLatest, saveInBackground, saveCopy, release, clear, withLease, verify, saveFailed, changedElsewhere, deleted,
  } = useDrawSession(data.initial, data.wasSaved, canvas)
  const [step, setStep] = useState(data.progress.step)
  const [phase, setPhase] = useState<Phase>(data.progress.finished ? 'finish' : 'lesson')
  const [support, setSupport] = useState<Support>('trace')
  const [muted, setMuted] = useState(data.muted)
  const [stillChosen, setStillChosen] = useState(false)
  const [replay, setReplay] = useState(0)
  const [busy, setBusy] = useState(false)
  const [room, setRoom] = useState({ width: 0, height: 0 })
  const running = useRef(false)
  // Progress belongs to this player: once it unmounts, an action still finishing writes none.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const navigation = useNavigation()
  const insets = useSafeAreaInsets()
  const { width, height, fontScale } = useWindowDimensions()
  const { sideBySide, stackedHeader, compactControls } = lessonPlayerLayout({ width, height, fontScale }, insets)
  const systemReduceMotion = useReducedMotion()
  const reduceMotion = useReduceMotion(systemReduceMotion)
  const { say } = lesson.steps[step]
  const { speak, speakAutomatically, stop } = useLessonSpeech(!muted)
  // The child can draw from the first touch. The step's one short demonstration stroke and its spoken cue run
  // alongside and yield on their own; see lessonCue.ts.
  const [cue] = useState(() => createLessonCue(cueTimers))
  const cueView = useSyncExternalStore(cue.subscribe, cue.view)
  const cueKey = `${step}-${replay}`
  const still = reduceMotion || stillChosen
  const timeline = useMemo(() => demoTimeline(lesson.steps[step]), [lesson, step])
  const demoStill = still || !timeline.stroke
  const last = step === lesson.steps.length - 1
  const side = Math.floor(Math.min(room.width, room.height))
  const copy = phase === 'lesson' && support === 'copy'
  const hasStepStrokes = hasLessonStepStrokes(session.strokes, step)
  const undoKind = lessonStepUndoKind(session.strokes, step, lessonHistory)
  const redoKind = lessonStepRedoKind(step, lessonHistory)
  // The demonstration the cue is playing, only once the cue has caught up with this render: switching between the
  // still and the moving example renders once before the layout effect shows the new one.
  const demo = phase === 'lesson' && cueView.playing && cueView.demo === `${cueKey}/${demoStill ? 'still' : 'moving'}`
    ? cueView.demo : undefined

  useLayoutEffect(() => {
    if (phase !== 'lesson') { cue.suspend(); return }
    cue.show({ visit: cueKey, step, say, still: demoStill, sound: !muted, demoMs: timeline.end, speak: speakAutomatically })
  }, [cue, cueKey, demoStill, muted, phase, say, speakAutomatically, step, timeline])
  useEffect(() => () => cue.dispose(), [cue])

  const handleAppActivity = useEffectEvent((active: boolean, wasActive: boolean) => {
    if (active === wasActive || active) return
    // The demonstration ends with the foreground and is not replayed on return; Replay is one tap away.
    cue.suspend()
    void saveInBackground()
  })

  useEffect(() => {
    let active = AppState.currentState === 'active' || AppState.currentState == null
    if (!active) handleAppActivity(false, true)
    const listener = AppState.addEventListener('change', (status) => {
      const wasActive = active
      active = status === 'active'
      handleAppActivity(active, wasActive)
    })
    return () => listener.remove()
  }, [])

  // Back from another screen: a Delete or restore made there shows at once, not at the next stroke.
  useFocusEffect(useCallback(() => { void verify() }, [verify]))

  /** A finished stroke belongs to the step it started on, even when Next, Skip, Back or Replay ran before it ended. */
  function addStroke(stroke: PracticeStroke) {
    const lessonStep = cue.strokeEnded()
    change((value) => ({ ...value, strokes: [...value.strokes, { ...stroke, lessonStep }] }))
  }

  /**
   * One action at a time. `failed` runs `onFailure`; `deleted` means Delete removed the lesson drawing while it was
   * open, so the lesson closes without saving; `changed` means a restore or another screen replaced it, so these
   * marks are never written over it and can be kept as a copy instead. `onSaved` runs once the action has ended.
   */
  async function transact(action: () => Promise<SaveOutcome>, onFailure: () => void = alertSaveFailure, onSaved?: () => void) {
    if (running.current) return
    running.current = true
    setBusy(true)
    let outcome: SaveOutcome
    try {
      outcome = await action()
    } catch {
      outcome = 'failed'
    } finally {
      release()
      running.current = false
      setBusy(false)
    }
    if (outcome === 'failed') onFailure()
    if (outcome === 'changed') alertChangedElsewhere(saveCopyAndClose)
    if (outcome === 'deleted') leaveLesson()
    if (outcome === 'saved') onSaved?.()
  }

  /** Keeps these marks as a new drawing in My drawings, then closes, so the lesson reopens on the newer drawing. */
  function saveCopyAndClose() {
    void transact(async () => {
      const outcome = await saveCopy()
      reportSaveRetry(outcome, true, saveCopyAndClose) // A failure shows one alert whose Try again saves the same copy.
      return outcome
    }, () => undefined, leaveLesson)
  }

  function leave(action: Parameters<typeof navigation.dispatch>[0]) {
    stop()
    void transact(async () => {
      const outcome = await saveLatest('leave')
      // Never leave unsaved marks behind a drawing changed elsewhere: the alert offers a copy first.
      if (outcome === 'failed' || outcome === 'changed') return outcome
      navigation.dispatch(action)
      return 'saved'
    }, () => alertSaveFailure(() => leave(action)))
  }

  usePreventRemove(true, ({ data: event }) => {
    if (!running.current) leave(event.action)
  })

  function retrySave() {
    if (changedElsewhere) { saveCopyAndClose(); return }
    void transact(async () => {
      const outcome = await saveLatest()
      reportSaveRetry(outcome, false, retrySave)
      return outcome
    }, () => undefined) // The announcement and the button still on the picture already say it failed.
  }

  /**
   * The player may not move on. `deleted` and `changed`: the drawing the step belongs to lost the slot since it was saved.
   * `revoked` (not written) and `committed` (written too late to matter here): a Delete all removes this lesson's work, so
   * the lesson closes as it does for a deleted drawing; after leaving there is nothing left to show.
   */
  function obsoleteProgress(status: 'deleted' | 'changed' | 'revoked' | 'committed'): SaveOutcome {
    if (status === 'deleted' || status === 'changed') return status
    return mounted.current ? 'deleted' : 'saved'
  }

  function goTo(next: number) {
    stop()
    // Captured at the tap: a Delete all or leaving the lesson after it makes this step's progress obsolete.
    const isCurrent = lessonProgressGuard(() => mounted.current)
    void transact(async () => {
      const outcome = await saveLatest()
      if (outcome !== 'saved') return outcome
      const status = await withLease((lease) => saveLessonProgress(lesson, next, false, lease, isCurrent))
      if (status !== 'current') return obsoleteProgress(status)
      // A fresh cue key per visit, so returning to a step plays and speaks it again
      // instead of matching the earlier visit's spoken or completed cue.
      setReplay((value) => value + 1)
      setStep(next)
      setPhase('lesson')
      return 'saved'
    }, () => alertSaveFailure(() => goTo(next)))
  }

  /** Step navigation when following step cards over an already-finished lesson: never alters saved lesson progress. */
  function goToCard(next: number) {
    stop()
    void transact(async () => {
      const outcome = await saveLatest()
      if (outcome !== 'saved') return outcome
      setReplay((value) => value + 1)
      setStep(next)
      setPhase('lesson')
      return 'saved'
    }, () => alertSaveFailure(() => goToCard(next)))
  }

  function finish() {
    stop()
    const isCurrent = lessonProgressGuard(() => mounted.current)
    void transact(async () => {
      const outcome = await saveLatest((value) => value.lessonFinished ? value : { ...value, lessonFinished: true })
      if (outcome !== 'saved') return outcome
      const status = await withLease((lease) => saveLessonProgress(lesson, step, true, lease, isCurrent))
      if (status !== 'current') return obsoleteProgress(status)
      setPhase('finish')
      return 'saved'
    }, () => alertSaveFailure(finish))
  }

  function drawAgain() {
    // A failed restart says so and offers no Try again: a save retry never repeats it.
    let retryable = false
    void transact(async () => {
      await canvas.current?.hold()
      const outcome = await clear((lease, isCurrent) => restartSavedLesson(lesson, lease, isCurrent))
      if (outcome === 'retry') { retryable = true; return 'failed' }
      if (outcome !== 'cleared') return outcome === 'full' || outcome === 'edited' ? 'failed' : outcome
      setRoom({ width: 0, height: 0 })
      setReplay((value) => value + 1)
      setStep(0)
      setPhase('lesson')
      return 'saved'
    }, () => alertStartOverFailure(retryable))
  }

  /**
   * Plays the step's demonstration and cue again. A stroke in progress keeps going and stays on this step. Nothing
   * plays while an action runs: a Skip, Back or Finish still saving is leaving this step.
   */
  function replayStep() {
    if (running.current) return
    stop()
    setReplay((value) => value + 1)
  }

  /** Reads the step aloud again, unless an action is leaving it. */
  function listen() {
    if (running.current) return
    speak(say)
  }

  /** Switches between the moving and the still example, which plays it again, unless an action is leaving the step. */
  function toggleStill() {
    if (running.current) return
    setStillChosen((value) => !value)
  }

  function clearStep() {
    void transact(async () => {
      await canvas.current?.hold()
      clearLessonStep(step)
      return 'saved'
    })
  }

  function undoStep() {
    void transact(async () => {
      await canvas.current?.hold()
      undoLessonStep(step)
      return 'saved'
    })
  }

  function redoStep() {
    void transact(async () => {
      await canvas.current?.hold()
      redoLessonStep(step)
      return 'saved'
    })
  }

  function toggleMute() {
    if (!muted) stop()
    setMuted(!muted)
    void saveLessonMuted(!muted).catch(() => Alert.alert('Could not save sound setting'))
  }

  const header = (
    <LessonHeader
      title={lesson.title}
      stacked={stackedHeader}
      showLessonActions={phase !== 'finish'}
      muted={muted}
      still={still}
      reduceMotion={reduceMotion}
      busy={busy}
      onClose={leaveLesson}
      onToggleMute={toggleMute}
      onToggleStill={toggleStill}
      onTurn={() => canvas.current?.turn()}
    />
  )

  if (phase === 'finish') {
    return (
      <SafeAreaView style={styles.page}>
        {header}
        <LessonFinish lesson={lesson} session={session} busy={busy} reduceMotion={reduceMotion}
          color={() => router.replace({ pathname: '/draw/[id]', params: { id: lesson.pictureId, sessionId: session.sessionId } })}
          again={drawAgain} more={() => router.dismissTo({ pathname: '/', params: { lessons: '1' } })} />
      </SafeAreaView>
    )
  }

  const surface = editorSurface({ busy, deleted, changedElsewhere, saveFailed })
  const saveAction = surface.action && {
    kind: surface.action.kind, onPress: surface.action.kind === 'deleted' ? leaveLesson : retrySave, disabled: surface.actionDisabled,
  }
  const locked = busy || deleted
  const strip = (
    <View style={styles.instructions}>
      <View style={styles.strip}>
        <View style={[styles.stepPicture, copy && styles.copyPicture]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <LessonArt lesson={lesson} step={step} startDots={false} focus={copy} />
        </View>
        <View style={styles.stepText}>
          <Text variant="small" tone="muted" maxFontSizeMultiplier={1.35}>Step {step + 1} of {lesson.steps.length}</Text>
          <Text variant="label" accessibilityLiveRegion="polite" accessibilityLabel={say}
            numberOfLines={3} adjustsFontSizeToFit minimumFontScale={0.82} maxFontSizeMultiplier={1.45}>{say}</Text>
        </View>
        <CanvasButton glyph={SpeakerHighIcon} label="Listen" onPress={listen} disabled={busy} style={styles.listen} />
      </View>
      <View style={styles.support}>
        <LessonControl glyph={CrosshairSimpleIcon} label="Trace" selected={support === 'trace'} onPress={() => setSupport('trace')} disabled={locked} inline />
        <LessonControl glyph={CopyIcon} label="Copy" selected={support === 'copy'} onPress={() => setSupport('copy')} disabled={locked} inline />
      </View>
    </View>
  )

  return (
    <SafeAreaView style={styles.page}>
      {header}
      <View style={[styles.workspace, sideBySide && styles.workspaceWide]}>
        {sideBySide ? <ScrollView style={styles.sideStrip} contentContainerStyle={styles.sideContent}>{strip}</ScrollView> : strip}
        <View style={styles.canvas} onLayout={({ nativeEvent: { layout } }) => setRoom(
          (value) => value.width === layout.width && value.height === layout.height ? value : layout,
        )}>
          {side > 0 && (
            <DrawingCanvas ref={canvas} area={room} side={side} session={session} disabled={surface.canvasDisabled}
              onStrokeStart={cue.strokeStarted} onStrokeCancel={cue.strokeCancelled} onStroke={addStroke} saveAction={saveAction}
              guideLayer={<>
                {!copy && <LessonArt lesson={lesson} step={step} guide />}
                {demo !== undefined && (demoStill
                  ? <StillExample lesson={lesson} step={step} />
                  : <WatchArt key={demo} lesson={lesson} step={step} side={side} onFinish={() => cue.demoFinished(demo)} />)}
              </>} />
          )}
        </View>
      </View>
      <LessonControls
        step={step}
        last={last}
        hasStepStrokes={hasStepStrokes}
        undoKind={undoKind}
        redoKind={redoKind}
        locked={locked}
        compact={compactControls}
        onBack={() => (data.cardsOnly ? goToCard : goTo)(step - 1)}
        onReplay={replayStep}
        onAdvance={last ? (data.cardsOnly ? leaveLesson : finish) : () => (data.cardsOnly ? goToCard : goTo)(step + 1)}
        onUndo={undoStep}
        onRedo={redoStep}
        onClearStep={clearStep}
      />
    </SafeAreaView>
  )
}

export type LessonHeaderProps = {
  title: string
  stacked: boolean
  showLessonActions: boolean
  muted: boolean
  still: boolean
  reduceMotion: boolean
  busy: boolean
  onClose: () => void
  onToggleMute: () => void
  onToggleStill: () => void
  onTurn: () => void
}

export function LessonHeader({
  title: titleText, stacked, showLessonActions, muted, still, reduceMotion, busy,
  onClose, onToggleMute, onToggleStill, onTurn,
}: LessonHeaderProps) {
  const title = (
    <Text accessibilityRole="header" variant="heading" style={[styles.title, stacked && styles.stackedTitle]}
      numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.75} maxFontSizeMultiplier={1.4}>{titleText}</Text>
  )
  return (
    <View style={styles.headerBlock}>
      {stacked && title}
      <View style={styles.header}>
        <CanvasButton glyph={XIcon} label="Close lesson" onPress={onClose} disabled={busy} />
        {stacked ? <View style={styles.headerGap} /> : title}
        <CanvasButton glyph={muted ? SpeakerSlashIcon : SpeakerHighIcon}
          label={muted ? 'Turn read-aloud on' : 'Turn read-aloud off'}
          selected={!muted} onPress={onToggleMute} />
        {showLessonActions && <CanvasButton glyph={ImageIcon} selected={still} disabled={reduceMotion || busy}
          label={reduceMotion ? 'Still example, Reduce Motion is on' : still ? 'Show the moving example' : 'Show a still example'}
          onPress={onToggleStill} />}
        {showLessonActions && <CanvasButton glyph={ArrowClockwiseIcon} label="Turn picture" haptic
          onPress={onTurn} disabled={busy} />}
      </View>
    </View>
  )
}

export type LessonControlsProps = {
  step: number
  last: boolean
  hasStepStrokes: boolean
  undoKind: 'clear' | 'stroke' | null
  redoKind: 'clear' | 'stroke' | null
  locked: boolean
  compact: boolean
  onBack: () => void
  onReplay: () => void
  onAdvance: () => void
  onUndo: () => void
  onRedo: () => void
  onClearStep: () => void
}

export function LessonControls({
  step, last, hasStepStrokes, undoKind, redoKind, locked, compact,
  onBack, onReplay, onAdvance, onUndo, onRedo, onClearStep,
}: LessonControlsProps) {
  const stepNumber = step + 1
  const navigationControls = [
    <LessonControl key="back" glyph={CaretLeftIcon} label="Back" onPress={onBack} disabled={locked || step === 0} />,
    <LessonControl key="replay" glyph={ArrowCounterClockwiseIcon} label="Replay" accessibilityHint={`Show step ${stepNumber} again.`}
      onPress={onReplay} disabled={locked} />,
    <LessonControl key="advance" glyph={last ? CheckIcon : CaretRightIcon} label={last ? 'Finish' : hasStepStrokes ? 'Next' : 'Skip'}
      onPress={onAdvance} disabled={locked} primary />,
  ]
  const editControls = [
    <LessonControl
      key="undo"
      glyph={ArrowUUpLeftIcon}
      label="Undo"
      accessibilityLabel={`Undo step ${stepNumber}`}
      accessibilityHint={undoKind === 'clear' ? `Bring back cleared marks for step ${stepNumber}.` : `Undo last mark on step ${stepNumber}.`}
      onPress={onUndo}
      disabled={locked || undoKind === null}
    />,
    <LessonControl
      key="redo"
      glyph={ArrowUUpRightIcon}
      label="Redo"
      accessibilityLabel={`Redo step ${stepNumber}`}
      accessibilityHint={redoKind === 'clear' ? `Clear step ${stepNumber} again.` : `Bring back undone mark on step ${stepNumber}.`}
      onPress={onRedo}
      disabled={locked || redoKind === null}
    />,
    <LessonControl
      key="clear"
      glyph={EraserIcon}
      label="Clear step"
      accessibilityLabel={`Clear step ${stepNumber}`}
      accessibilityHint={`Clears only step ${stepNumber}. You can undo it.`}
      onPress={onClearStep}
      disabled={locked || !hasStepStrokes}
    />,
  ]
  if (compact) {
    return (
      <View style={styles.controlsStacked}>
        <View style={styles.controlsRow}>{navigationControls}</View>
        <View style={styles.controlsRow}>{editControls}</View>
      </View>
    )
  }
  return <View style={styles.controls}>{navigationControls}{editControls}</View>
}

export function LessonControl({ glyph, label, accessibilityLabel, accessibilityHint, onPress, disabled, primary, selected, inline }: {
  glyph: IconGlyph; label: string; accessibilityLabel?: string; accessibilityHint?: string
  onPress: () => void; disabled?: boolean; primary?: boolean; selected?: boolean; inline?: boolean
}) {
  return (
    <PressTarget accessibilityLabel={accessibilityLabel ?? label} accessibilityHint={accessibilityHint} onPress={onPress} disabled={disabled} selected={selected} haptic
      style={[styles.control, inline && styles.inline, selected && styles.picked, primary && styles.primary]}>
      <Icon glyph={glyph} />
      {/* Controls share a row down to 520 pt wide (or 3 per row on upright phones); long labels shrink gently if needed. */}
      <Text variant="small" maxFontSizeMultiplier={1.4} numberOfLines={1} adjustsFontSizeToFit
        minimumFontScale={0.65} style={styles.controlLabel}>{label}</Text>
    </PressTarget>
  )
}

function LessonFinish({ lesson, session, busy, reduceMotion, color, again, more }: {
  lesson: DrawingLesson; session: SavedPracticeSession; busy: boolean; reduceMotion: boolean
  color: () => void; again: () => void; more: () => void
}) {
  const { width, height } = useWindowDimensions()
  const side = Math.min(290, width - 2 * theme.space.lg, height * 0.39)
  return (
    <ScrollView contentContainerStyle={styles.finish}>
      <Animated.View entering={reduceMotion ? undefined : celebration} style={styles.reward}>
        <Icon glyph={SparkleIcon} size={32} />
      </Animated.View>
      <Text variant="title" accessibilityRole="header" style={styles.title}>You finished the lesson!</Text>
      <Text variant="label" style={styles.title}>Saved to My drawings</Text>
      <View style={[styles.finishArt, { width: side, height: side }]}>
        {session.strokes.length ? <PracticeInk strokes={session.strokes} side={side} />
          : <LessonArt lesson={lesson} step={lesson.steps.length - 1} startDots={false} allInk />}
      </View>
      <View style={styles.finishActions}>
        <Button label="Color it" onPress={color} disabled={busy} haptic />
        <Button label="Draw it again" variant="secondary" onPress={again} disabled={busy} />
        <Button label="More lessons" variant="quiet" onPress={more} disabled={busy} />
        {reefEnabled && <SendToReefButton saved={session} reduceMotion={reduceMotion} disabled={busy} />}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  headerBlock: { gap: theme.space.xs, paddingHorizontal: theme.space.md, paddingBottom: theme.space.xs },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.space.xs },
  headerGap: { flex: 1 },
  title: { flexShrink: 1, flexGrow: 1, textAlign: 'center', fontFamily: theme.fontFamily[800] },
  stackedTitle: { flexGrow: 0 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, padding: theme.space.lg },
  emptyDetail: { textAlign: 'center' },
  workspace: { flex: 1, paddingHorizontal: theme.space.md, gap: theme.space.xs, maxWidth: 1100, width: '100%', alignSelf: 'center' },
  workspaceWide: { flexDirection: 'row', gap: theme.space.md },
  sideStrip: { flex: 0, width: 300 },
  sideContent: { flexGrow: 1, justifyContent: 'center' },
  canvas: { flex: 1, minHeight: 1, justifyContent: 'center', alignItems: 'center' },
  instructions: { gap: theme.space.xs },
  strip: { flexDirection: 'row', gap: theme.space.sm, borderRadius: theme.radius.tile, alignItems: 'center',
    padding: theme.space.xs, backgroundColor: theme.colors.surface, borderColor: theme.colors.hairline, borderWidth: 1 },
  stepPicture: { width: 68, height: 68, borderRadius: theme.space.lg, backgroundColor: theme.colors.background, overflow: 'hidden' },
  copyPicture: { width: 98, height: 98 },
  stepText: { flex: 1, minWidth: 0, gap: 2 },
  listen: { backgroundColor: theme.pastels.sky },
  support: { flexDirection: 'row', gap: theme.space.xs, alignSelf: 'center' },
  controls: { flexDirection: 'row', gap: theme.space.xs, paddingVertical: theme.space.sm,
    paddingHorizontal: theme.space.md, width: '100%', maxWidth: 720, alignSelf: 'center' },
  controlsStacked: { gap: theme.space.xs, paddingVertical: theme.space.sm,
    paddingHorizontal: theme.space.md, width: '100%', alignSelf: 'center' },
  controlsRow: { flexDirection: 'row', gap: theme.space.xs },
  control: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: theme.target.child, minHeight: theme.target.child, alignItems: 'center',
    justifyContent: 'center', gap: theme.space.xs, paddingHorizontal: 2,
    borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface },
  controlLabel: { textAlign: 'center', fontFamily: theme.fontFamily[800] },
  inline: { flex: 0, flexDirection: 'row', paddingHorizontal: theme.space.lg, gap: theme.space.sm },
  picked: { backgroundColor: theme.pastels.peach, borderColor: theme.colors.ink, borderWidth: theme.border.emphasis },
  primary: { flexGrow: 1.3, backgroundColor: theme.colors.coral },
  finish: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: theme.space.md, gap: theme.space.sm },
  reward: { backgroundColor: theme.pastels.butter, borderRadius: theme.radius.full, padding: theme.space.sm },
  finishArt: { overflow: 'hidden', borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface },
  finishActions: { width: '100%', maxWidth: 300, gap: theme.space.xs },
})
