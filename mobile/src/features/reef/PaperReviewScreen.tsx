import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AccessibilityInfo, ActivityIndicator, AppState, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import type { GestureResponderEvent, LayoutChangeEvent, ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import type { NativeCameraEvent, TraceBuddyCameraHandle } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import TraceBuddyCameraView from '../../../modules/tracebuddy-ar/src/TraceBuddyCameraView'
import { paperReviewModule, TraceBuddyPaperReviewView } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import type { PaperReviewPart } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import type { GrownUpQuestion } from '../../../../shared/approvalItem'
import { isReefRecordRefused, PostcardSpaceError, readPostcard, ReefSceneKeptError } from '../../data/reefPostcardRecord'
import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { changeReefPostcard, openPostcardSlot, postcardsLocked, postcardSlotForSource, readReefScene, reefSlotIndexes, reefSlotLabels, slotPostcard } from '../../data/reefScene'
import type { ReefSlot, ReefSource } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import { reefCutoutEnabled, reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { CheckIcon, LockIcon } from '../../ui/icons'
import { FullScreenPage } from '../../ui/FullScreenPage'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Size } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { CornerHandles, CornerMarks, LoupeRim } from '../sideFit/FitOverlay'
import { frameToView, insideFrame, loupe, loupeCenter, viewToFrame } from '../sideFit/sideFitGeometry'
import type { Rect } from '../sideFit/sideFitGeometry'
import { announceNewCard } from './newCard'
import { takePaperEntry } from './paperEntry'
import { readImageFrame, readViewState } from './paperReviewContract'
import { PaperReviewFlow, returnsToPlay } from './paperReviewModel'
import type { CameraEvent, CutoutSensitivity, PaperEnd, PaperGesture, PaperReviewState, Point } from './paperReviewModel'
import { createPaperReviewPort, onPaperReviewEnded, paperSyntheticAllowed } from './paperReviewNative'
import { PostcardArtwork } from './PostcardArtwork'
import { usePostcardSource } from './usePostcardSource'
import { PaperHold } from './PaperHold'
import { CutoutTouchUpPreview } from './CutoutTouchUpPreview'

type Drag = { index: number; grab: Point; at: Point; finger: Point }

const endedText: Partial<Record<PaperEnd, string>> = {
  interrupted: 'TraceBuddy was interrupted, so the photo was cleared.',
  background: 'TraceBuddy went to the background, so the photo was cleared.',
  source: 'The picture source changed, so the photo was cleared.',
  failed: 'Something went wrong, so the photo was cleared.',
}

const edges = [
  { part: 'top', label: 'Top edge, enlarged' },
  { part: 'bottom', label: 'Bottom edge, enlarged' },
  { part: 'left', label: 'Left edge, enlarged' },
  { part: 'right', label: 'Right edge, enlarged' },
] as const satisfies readonly { part: PaperReviewPart; label: string }[]

const cameraEvents = new Set<CameraEvent>(['live', 'none', 'failed', 'blocked', 'interrupted', 'denied'])
const edgeDepth = 96
const cutoutMessages = {
  empty: 'No clear drawing appeared. Try another detail setting, retake the photo or keep a still postcard.',
  excessive: 'The drawing couldn’t be separated from this page. Keep a still postcard or retake the photo.',
  failed: 'The cutout couldn’t open. Try a still postcard or retake the photo.',
}
const cutoutAvailable = Boolean(reefCutoutEnabled && paperReviewModule?.selectPaperResult
  && paperReviewModule?.inspectPaperShadow && paperReviewModule?.editPaperCutout
  && paperReviewModule?.encodeCutout && paperReviewModule?.readCutoutURL)
const sensitivityOptions = [
  [0, 'Less detail'],
  [1, 'Balanced'],
  [2, 'More detail'],
] as const satisfies readonly (readonly [CutoutSensitivity, string])[]

/**
 * The grown-up paper review (#128): question, camera, corners, then the page-only crop with its edges enlarged. The
 * photo and every preview of it are drawn natively from memory; this screen holds only the request, corners and state.
 */
export default function PaperReviewScreen() {
  const { entry } = useLocalSearchParams<{ entry?: string }>()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const camera = useRef<TraceBuddyCameraHandle>(null)
  const source = useRef<ReefSource | undefined>(undefined)
  const scroll = useRef<ScrollView>(null)
  const { load: loadSource, cancel: cancelSource, art } = usePostcardSource()
  const [scene, setScene] = useState<Scene>()
  const [slot, setSlot] = useState<ReefSlot>()
  const [sceneAttempt, setSceneAttempt] = useState(0)
  const [flow, setFlow] = useState<PaperReviewFlow | null>(null)
  const [state, setState] = useState<PaperReviewState>({ step: 'closed' })
  const [cameraKey, setCameraKey] = useState(0)
  const [imageFrame, setImageFrame] = useState<{ requestId: string; rect: Rect } | null>(null)
  const [overlay, setOverlay] = useState<Size | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [cornerProblem, setCornerProblem] = useState(false)
  const held = useRef<{ index: number; grab: Point } | null>(null)

  const leave = useCallback(() => {
    if (router.canGoBack()) router.back()
    else router.replace('/reef')
  }, [])

  useFocusEffect(useCallback(() => {
    const open = takePaperEntry(entry)
    source.current = open?.source
    const isLocal = currentLocalWork()
    const port = createPaperReviewPort((requestId) => {
      const shoot = camera.current?.capturePaper
      return shoot ? shoot.call(camera.current, requestId) : Promise.reject(new Error('No camera'))
    }, (id) => source.current && isLocal() ? loadSource(id, source.current) : Promise.resolve(null))
    const next = new PaperReviewFlow({
      port,
      enabled: reefPaperEnabled,
      cutoutEnabled: cutoutAvailable,
      onChange: (changed) => {
        setState(changed)
        if (changed.step !== 'approved') {
          setScene(undefined)
          setSlot(undefined)
        }
        setDrag(null)
        held.current = null
        if (changed.step === 'ended' || changed.step === 'check') cancelSource()
        if (changed.step === 'ended' && changed.reason === 'done' && source.current) router.replace('/reef')
        else if (returnsToPlay(changed)) leave()
      },
    })
    setFlow(next)
    setState(next.state)
    setScene(undefined)
    setSlot(undefined)
    // The reef's hold, used once. Without it (reopened, or a link) the screen waits for its own hold.
    if (open && isLocal()) next.open(open.gesture, open.source ? 'existing' : 'camera')
    const appState = AppState.addEventListener('change', (value) => {
      next.appState(value === 'active' ? 'active' : value === 'background' ? 'background' : 'inactive')
    })
    const cleared = onLocalClear(() => next.cancel())
    const ended = onPaperReviewEnded((requestId, reason) => next.nativeEnded(requestId, reason))
    return () => {
      appState.remove()
      ended()
      cleared()
      next.dispose()
      cancelSource()
    }
  }, [cancelSource, entry, leave, loadSource]))

  const finalRequest = state.step === 'approved' ? state.requestId : null
  const revision = state.step === 'approved' ? state.crop.revision : null
  useLayoutEffect(() => {
    if (finalRequest) scroll.current?.scrollTo({ y: 0, animated: false })
  }, [finalRequest, revision])
  useEffect(() => {
    if (!finalRequest || revision === null || !flow) return
    let active = true
    const isLocal = currentLocalWork()
    void readReefScene().then((found) => {
      if (!active || !isLocal() || flow.requestId !== finalRequest || flow.state.step !== 'approved') return
      setScene(found)
      const preferred = postcardSlotForSource(found, source.current) ?? openPostcardSlot(found)
      if (preferred !== undefined && !found.unreadable) select(found, preferred)
    })
    function select(found: Scene, preferred: ReefSlot) {
      setSlot(preferred)
      selectDestination(flow!, found, preferred, source.current)
    }
    return () => { active = false }
  }, [finalRequest, flow, revision, sceneAttempt])

  // VoiceOver hears what changed without moving to it: a question, a wrong answer, a checked page or a cleared photo.
  const recheck = state.step === 'review' || state.step === 'approved' ? state.recheck : null
  const spoken = state.step === 'check' && state.wrong ? `That isn’t right. Try this one: ${state.question.text.replace('+', 'plus')}`
    : recheck ? `${recheck.wrong ? 'That isn’t right. ' : ''}Grown-ups only. ${recheck.question.text.replace('+', 'plus')}`
      : state.step === 'approved' ? 'Page checked'
        : state.step === 'ended' && !returnsToPlay(state) ? `The photo was cleared. ${endedText[state.reason] ?? ''}` : null
  useEffect(() => {
    if (spoken) AccessibilityInfo.announceForAccessibility(spoken)
  }, [spoken])

  // Every page and edge report goes to the flow, which wakes the hold only while all five show one preview version
  // of this exact crop.
  function report({ nativeEvent }: { nativeEvent: unknown }) {
    const read = readViewState(nativeEvent)
    if (read) flow?.previewReport(read)
  }

  const contentWidth = Math.max(1, Math.min(760, window.width - insets.left - insets.right - 2 * theme.space.lg))
  const roomHeight = Math.max(220, (window.height - insets.top - insets.bottom) * 0.66)
  const landscape = window.width > window.height

  function start(gesture: PaperGesture) {
    if (currentLocalWork()()) flow?.open(gesture, source.current ? 'existing' : 'camera')
  }

  function onCamera({ nativeEvent }: { nativeEvent: NativeCameraEvent }) {
    if (state.step !== 'camera') return
    flow?.cameraEvent(state.requestId, cameraEvents.has(nativeEvent.state as CameraEvent) ? nativeEvent.state as CameraEvent : 'starting')
  }

  // Corners, in the native view's own points.
  const photo = state.step === 'crop' || state.step === 'review' || state.step === 'approved' ? state : null
  const frameRect = photo && imageFrame?.requestId === photo.requestId ? imageFrame.rect : null

  function grant({ nativeEvent }: GestureResponderEvent) {
    if (state.step !== 'crop' || !frameRect) return
    const at = { x: nativeEvent.locationX, y: nativeEvent.locationY }
    const near = state.crop.quad
      .map((corner, index) => ({ index, point: frameToView(corner, frameRect) }))
      .map((corner) => ({ ...corner, distance: Math.hypot(corner.point.x - at.x, corner.point.y - at.y) }))
      .filter(({ distance }) => distance <= theme.target.child / 2)
      .sort((a, b) => a.distance - b.distance)[0]
    if (!near) return
    const grab = { x: near.point.x - at.x, y: near.point.y - at.y }
    held.current = { index: near.index, grab }
    setDrag({ index: near.index, grab, finger: at, at: { x: at.x + grab.x, y: at.y + grab.y } })
  }

  function move({ nativeEvent }: GestureResponderEvent) {
    const hold = held.current
    if (!hold) return
    const finger = { x: nativeEvent.locationX, y: nativeEvent.locationY }
    setDrag({ ...hold, finger, at: { x: finger.x + hold.grab.x, y: finger.y + hold.grab.y } })
  }

  function release() {
    const hold = held.current
    held.current = null
    const last = drag
    setDrag(null)
    if (!hold || !last || !frameRect) return
    placeCorner(hold.index, viewToFrame(last.at, frameRect))
  }

  function placeCorner(index: number, point: Point) {
    if (!flow) return
    const placed = insideFrame(point) && flow.moveCorner(index, point)
    setCornerProblem(!placed)
  }

  function confirm(gesture: PaperGesture) {
    flow?.confirmCrop(gesture)
  }

  const cancelButton = <Button label="Cancel" target="adult" variant="quiet" onPress={() => flow?.cancel()} />
  const backButton = <Button label="Back to the reef" target="adult" variant="quiet" onPress={leave} />
  const retakeButton = <Button label="Retake" target="adult" variant="secondary" onPress={() => flow?.retake()} />

  function waiting(text: string) {
    return (
      <View style={styles.state}>
        <ActivityIndicator color={theme.colors.ink} accessibilityRole="progressbar" accessibilityLabel={text} />
        <Text tone="muted">{text}</Text>
        {cancelButton}
      </View>
    )
  }

  /** The grown-up question: before the photo, and again when "Use this page" was activated with VoiceOver. */
  function question(asked: { question: GrownUpQuestion; wrong: boolean }, why: string, answer: (questionId: number, choice: number) => void, after?: ReactNode) {
    const { question: { id, text, choices }, wrong } = asked
    return <View style={styles.question}>
      <Text variant="heading" accessibilityRole="header">Grown-ups only</Text>
      <Text tone="muted">{why}</Text>
      <Text variant="title" style={styles.center} accessibilityLabel={text.replace('+', 'plus')}>{text}</Text>
      <Text style={[styles.center, !wrong && styles.reserved]} accessibilityLiveRegion={wrong ? 'polite' : 'none'}
        accessibilityElementsHidden={!wrong} importantForAccessibility={wrong ? 'auto' : 'no-hide-descendants'}>
        That isn’t right. Try this one.
      </Text>
      <View style={styles.choices}>
        {choices.map((choice, slot) => (
          <View key={`answer-${slot}`} style={styles.choiceSlot}>
            <Button label={String(choice)} target="adult" variant="secondary" onPress={() => answer(id, choice)} />
          </View>
        ))}
      </View>
      {after}
    </View>
  }

  function body() {
    switch (state.step) {
      case 'closed': return <>
        <Text tone="muted">A grown-up takes one photo of a drawing on paper and checks it before anything is kept.</Text>
        <PaperHold label="Add a paper drawing" glyph={LockIcon} onGesture={start} />
        {backButton}
      </>
      case 'unavailable': return <>
        <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">Paper drawings aren’t available on this device</Text>
        <Text tone="muted">You can still draw on the screen and send it to the reef.</Text>
        {backButton}
      </>
      case 'check': return <>
        {question(state, state.source === 'existing' ? 'A grown-up checks the saved drawing before it can join the reef.' : state.after === 'retake' ? 'Answer again to take a new photo.'
          : state.after === 'source' ? 'Answer again to use the other picture.'
            : 'A grown-up answers this first. Nothing has been taken yet.', (questionId, choice) => flow?.answer(questionId, choice))}
        {paperSyntheticAllowed && state.source !== 'existing' && (
          <Button label={state.source === 'synthetic' ? 'Use the camera' : 'Use a test page'} target="adult" variant="secondary"
            onPress={() => flow?.changeSource(state.source === 'synthetic' ? 'camera' : 'synthetic')} />
        )}
        {cancelButton}
      </>
      case 'opening': return waiting(state.source === 'existing' ? 'Opening the saved drawing…' : 'Getting the camera ready…')
      case 'permission': return waiting('Getting the camera ready…')
      case 'camera': {
        if (state.source === 'existing') return state.missed ? <>
          <Text accessibilityLiveRegion="polite">The saved drawing couldn’t open.</Text>
          <Button label="Try again" target="adult" onPress={() => flow?.retake()} />
          {cancelButton}
        </> : waiting('Opening the saved drawing…')
        const width = Math.min(contentWidth, roomHeight * (landscape ? 4 / 3 : 3 / 4))
        const box = { width, height: width * (landscape ? 3 / 4 : 4 / 3) }
        const synthetic = state.source === 'synthetic'
        return <>
          <Text variant="heading" accessibilityRole="header">Take a photo of the drawing</Text>
          <Text tone="muted">Lay the paper flat in good light. Keep hands, faces and other things out of the picture.</Text>
          {synthetic ? (
            <View style={[styles.frame, box, styles.centered]}>
              <Text style={styles.onDark}>Test page, made in memory</Text>
            </View>
          ) : state.problem === null ? (
            <View style={[styles.frame, box]} accessible accessibilityLabel="Camera" accessibilityRole="image">
              <TraceBuddyCameraView key={cameraKey} ref={camera} active releaseKey={0} onCameraState={onCamera} style={StyleSheet.absoluteFill} />
              {!state.live && (
                <View style={[StyleSheet.absoluteFill, styles.centered]} pointerEvents="none">
                  <ActivityIndicator color={theme.colors.surface} />
                  <Text style={styles.onDark}>Starting the camera…</Text>
                </View>
              )}
            </View>
          ) : null}
          {state.problem === 'none' && <Text accessibilityLiveRegion="polite">This device has no camera.</Text>}
          {state.problem === 'failed' && <>
            <Text accessibilityLiveRegion="polite">The camera didn’t start.</Text>
            <Button label="Try again" target="adult" onPress={() => {
              setCameraKey((key) => key + 1)
              flow?.retryCamera()
            }} />
          </>}
          {state.missed && <Text accessibilityLiveRegion="polite">That photo didn’t work. Nothing was kept. Try again.</Text>}
          {state.problem === null && (
            <Button label={state.capturing ? 'Taking the photo…' : 'Take photo'} reserveLabel="Taking the photo…" target="adult"
              disabled={state.capturing || !(state.live || synthetic)} onPress={() => flow?.capture()} />
          )}
          {paperSyntheticAllowed && (
            <Button label={synthetic ? 'Use the camera' : 'Use a test page'} target="adult" variant="secondary"
              onPress={() => flow?.changeSource(synthetic ? 'camera' : 'synthetic')} />
          )}
          {cancelButton}
        </>
      }
      case 'crop': {
        const aspect = state.frame.width / state.frame.height
        const width = Math.min(contentWidth, roomHeight * aspect)
        const view = { width, height: width / aspect }
        const corners = drag && frameRect
          ? state.crop.quad.map((corner, index) => (index === drag.index ? viewToFrame(drag.at, frameRect) : corner))
          : state.crop.quad
        const center = drag && loupeCenter(drag.finger, view)
        return <>
          <Text variant="heading" accessibilityRole="header">Fit the corners to the page</Text>
          <Text tone="muted">Drag each corner onto a corner of the paper. The preview shows what is inside the corners.</Text>
          <View style={[styles.frame, view]} onLayout={({ nativeEvent }: LayoutChangeEvent) => setOverlay(nativeEvent.layout)}>
            <TraceBuddyPaperReviewView requestId={state.requestId} part="frame" style={StyleSheet.absoluteFill}
              loupe={drag && center ? { x: drag.at.x, y: drag.at.y, centerX: center.x, centerY: center.y, radius: loupe.radius, zoom: loupe.zoom } : null}
              onImageFrame={({ nativeEvent }) => {
                const read = readImageFrame(nativeEvent)
                if (read) setImageFrame({ requestId: read.requestId, rect: read })
              }} />
            {frameRect && overlay ? <>
              <CornerMarks view={overlay} frame={frameRect} corners={corners} flagged={null}
                dragging={drag && center ? { index: drag.index, loupe: center } : null} />
              {center ? <LoupeRim center={center} /> : null}
              <View collapsable={false} style={StyleSheet.absoluteFill}
                onStartShouldSetResponder={() => held.current === null}
                onResponderTerminationRequest={() => false}
                onResponderGrant={grant} onResponderMove={move} onResponderRelease={release}
                onResponderTerminate={() => {
                  held.current = null
                  setDrag(null)
                }} />
              <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                <CornerHandles frame={frameRect} corners={state.crop.quad} onMove={placeCorner} />
              </View>
            </> : (
              <View style={[StyleSheet.absoluteFill, styles.centered]} pointerEvents="none">
                <ActivityIndicator color={theme.colors.surface} />
              </View>
            )}
          </View>
          {cornerProblem && <Text accessibilityLiveRegion="polite">Keep the four corners in order around the page.</Text>}
          <Button label="Check the page" target="adult" onPress={() => {
            setCornerProblem(false)
            flow?.checkPage()
          }} />
          {retakeButton}
          {cancelButton}
        </>
      }
      case 'review':
      case 'approved': {
        const { frame, crop } = state
        const [tl, tr, br, bl] = crop.quad
        const span = (a: Point, b: Point) => Math.hypot((a.x - b.x) * frame.width, (a.y - b.y) * frame.height)
        const aspect = Math.max(0.2, Math.min(5, (span(tl, tr) + span(bl, br)) / Math.max(1, span(tl, bl) + span(tr, br))))
        const pageWidth = Math.min(contentWidth / 2.2, roomHeight * 0.6 * aspect)
        const page = { width: pageWidth, height: pageWidth / aspect }
        const strip = { width: Math.min(contentWidth, pageWidth * 2.5), height: edgeDepth }
        const column = { width: edgeDepth, height: page.height * 2 }
        const part = (name: PaperReviewPart, label: string, style: ViewStyle, resultRevision?: number) => (
          <View key={name} style={[styles.frame, style]} accessible accessibilityRole="image" accessibilityLabel={label}>
            <TraceBuddyPaperReviewView requestId={state.requestId} part={name} revision={crop.revision} resultRevision={resultRevision} style={StyleSheet.absoluteFill}
              onReviewState={report} />
          </View>
        )
        // A reef this build never writes over, found on saving (no pointer) or on reading it (#248). Round 10 (I3): that
        // includes a scene file without a pointer this build can't read, so Keep this postcard is never offered beside it.
        const kept = state.step !== 'approved' ? undefined
          : state.failed === 'newer-reef' || state.failed === 'unreadable-reef' || state.failed === 'refused-reef' ? state.failed
            : scene && postcardsLocked(scene) ? scene.newer || scene.dormant === 'newer' ? 'newer-reef' : 'unreadable-reef' : undefined
        if (kept) {
          // Trying again would meet the same reef (#248), so this offers one way out.
          return <>
            <Text variant="heading" accessibilityRole="header">The reef can’t take this postcard</Text>
            <Text accessibilityLiveRegion="polite">{kept === 'newer-reef'
              ? 'This device has reef pictures from a newer version of TraceBuddy. Update TraceBuddy to add this one to the reef.'
              : kept === 'refused-reef' ? 'This drawing can’t join the reef right now.'
                : 'The reef’s saved pictures can’t be read on this device. A grown-up can remove them with Clear all local work in Grown-ups.'}</Text>
            <Text tone="muted">{source.current ? 'Your drawing is still in My drawings.' : 'This photo won’t be kept.'}</Text>
            <Button label="Done" target="adult" onPress={() => flow?.cancel()} />
          </>
        }
        if (state.step === 'approved') {
          const existing = scene && postcardSlotForSource(scene, source.current)
          const finalWidth = Math.min(contentWidth, roomHeight * 0.82 * aspect)
          const moving = state.result === 'cutout'
          const artName = moving ? 'cutout' : 'postcard'
          return <>
            <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">
              {moving ? 'Check the cutout' : state.result && cutoutAvailable ? 'Check the postcard' : 'Page checked'}
            </Text>
            {moving ? <>
              {!state.touchUp.checkpoint && <Text tone="muted">Check that the drawing kept its pale marks, gaps and white details.</Text>}
              <CutoutTouchUpPreview key={state.crop.revision} state={state} flow={flow} width={contentWidth}
                height={roomHeight * 0.68} onReviewState={report} />
              {!state.touchUp.checkpoint && !state.resultPreview && <Text accessibilityLiveRegion="polite">
                {state.resultIssue ? cutoutMessages[state.resultIssue] : 'Getting the cutout ready…'}
              </Text>}
              {!state.touchUp.checkpoint && <>
                <Text accessibilityRole="header">Adjust cutout detail</Text>
                <Text tone="muted">Less detail trims pale washes, even on a page without shadows.</Text>
                {state.touchUp.regions.some((region) => region !== 0) && <Text tone="muted">Changing detail clears touch-ups.</Text>}
                <View style={styles.detailOptions}>
                  {sensitivityOptions.map(([value, label]) => (
                    <Button key={value} label={label} target="adult" disabled={state.saving}
                      accessibilityLabel={state.sensitivity === value ? label + ', selected' : label}
                      variant={state.sensitivity === value ? 'primary' : 'secondary'}
                      onPress={() => flow?.chooseResult('cutout', value)} />
                  ))}
                </View>
              </>}
            </> : <>
              <Text tone="muted">Only this page will go in the reef.</Text>
              {part(state.result ? 'postcard' : 'page', state.result ? 'Postcard preview' : 'Approved page', { width: finalWidth, height: finalWidth / aspect })}
              {cutoutAvailable && <Button label="Bring it to life" target="adult" disabled={state.saving}
                onPress={() => flow?.chooseResult('cutout')} />}
            </>}
            {!state.touchUp.checkpoint && cutoutAvailable && state.result !== 'postcard' && <Button label="Use a still postcard" target="adult" variant="secondary"
              disabled={state.saving} onPress={() => flow?.chooseResult('postcard')} />}
            {!scene && <Text tone="muted" accessibilityLiveRegion="polite">Opening the reef…</Text>}
            {scene?.unreadable && <Text accessibilityLiveRegion="polite">The reef couldn’t open.</Text>}
            {state.failed && <Text accessibilityLiveRegion="polite">{state.failed === 'full'
              ? (moving ? 'Cutout space is full.' : 'Postcard space is full.') + ' Remove older paper art for good in Recently Deleted, then try again.'
              : `The ${artName} couldn’t be kept. Check the reef and try again.`}</Text>}
            {(state.failed || scene?.unreadable) && <Button label="Try again" target="adult" onPress={() => {
              flow?.chooseDestination()
              setScene(undefined)
              setSlot(undefined)
              setSceneAttempt((count) => count + 1)
            }} />}
            {!state.touchUp.checkpoint && state.result && scene && !scene.unreadable && !state.failed && <>
              {openPostcardSlot(scene) === undefined && existing === undefined && <>
                <Text>Choose a reef place to swap.</Text>
                {reefSlotIndexes.map((index) => {
                  const oldCard = slotPostcard(scene, index)
                  return <View key={index} style={styles.place}>
                    {oldCard && <PostcardArtwork card={oldCard} side={80} />}
                    <Button label={reefSlotLabels[index]} target="adult"
                      disabled={state.saving} accessibilityLabel={slot === index ? reefSlotLabels[index] + ', selected' : reefSlotLabels[index]}
                      variant={slot === index ? 'primary' : 'secondary'} onPress={() => {
                        setSlot(index)
                        if (flow) selectDestination(flow, scene, index, source.current)
                      }} />
                  </View>
                })}
              </>}
              {slot !== undefined && slotPostcard(scene, slot) && <Text>The previous paper art will go to Recently Deleted.</Text>}
              {state.recheck ? question(state.recheck, `Answer to keep this ${artName}.`, (id, choice) => flow?.answerRecheck(id, choice),
                <Button label="Not now" target="adult" variant="quiet" onPress={() => flow?.cancelRecheck()} />) : (
                <PaperHold label={state.saving ? `Keeping the ${artName}…` : moving ? 'Let it swim' : 'Keep this postcard'} glyph={CheckIcon}
                  disabled={!state.shown || !state.selected || state.saving || state.touchUp.pending} session={state.armed} onGesture={(gesture) => flow?.confirmResult(gesture)} />
              )}
            </>}
            <Button label="Move the corners" target="adult" variant="secondary" disabled={state.saving} onPress={() => flow?.adjust()} />
            {retakeButton}
            {cancelButton}
          </>
        }
        return <>
          <Text variant="heading" accessibilityRole="header">Check the page</Text>
          <Text tone="muted">Look along every edge. If a hand, a face or anything else is on the page, retake the photo.</Text>
          {part('page', 'The page, cropped', page)}
          {state.shadow?.status === 'prompt' && <>
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite">
              There’s a shadow on the paper. Move your hand or the light and take it again. If that’s part of the drawing, tap Use it anyway.
            </Text>
            {retakeButton}
            <Button label="Use it anyway" target="adult" variant="secondary" onPress={() => flow?.useShadowedPage()} />
          </>}
          {state.shadow?.status === 'checking' && <Text accessibilityLiveRegion="polite">Checking the light on the page…</Text>}
          {state.failed && <Text accessibilityLiveRegion="polite">The page couldn’t be shown. Move the corners or retake the photo.</Text>}
          {part(edges[0].part, edges[0].label, strip)}
          {part(edges[1].part, edges[1].label, strip)}
          <View style={styles.columns}>
            {part(edges[2].part, edges[2].label, column)}
            {part(edges[3].part, edges[3].label, column)}
          </View>
          {!state.preview && !state.failed && <Text tone="muted" accessibilityLiveRegion="polite">Getting the page ready…</Text>}
          {state.recheck ? question(state.recheck, 'Answer to use this page.',
            (questionId, choice) => flow?.answerRecheck(questionId, choice),
            <Button label="Not now" target="adult" variant="quiet" onPress={() => flow?.cancelRecheck()} />) : (
            <PaperHold label="Use this page" glyph={CheckIcon} disabled={state.confirming || state.failed || !state.preview || state.shadow?.status === 'checking' || state.shadow?.status === 'prompt'} session={state.armed}
              onGesture={confirm} />
          )}
          <Button label="Move the corners" target="adult" variant="secondary" disabled={state.confirming} onPress={() => flow?.adjust()} />
          {state.shadow?.status !== 'prompt' && retakeButton}
          {cancelButton}
        </>
      }
      case 'ended': return <>
        <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">The photo was cleared</Text>
        <Text tone="muted">{endedText[state.reason] ?? 'Nothing was kept.'}</Text>
        <PaperHold label="Start again" glyph={LockIcon} onGesture={start} />
        {backButton}
      </>
    }
  }

  return (
    <FullScreenPage>
      {art}
      <ScrollView ref={scroll} contentContainerStyle={styles.scroll} scrollEnabled={!drag}>
        <PageHeader title="A paper drawing" stacked={window.fontScale >= theme.layout.stackedHeaderFontScale}
          onBack={() => { if (state.step === 'closed' || state.step === 'ended') leave(); else flow?.cancel() }} />
        <View style={[styles.content, { width: contentWidth }]}>{body()}</View>
      </ScrollView>
    </FullScreenPage>
  )
}

function selectDestination(flow: PaperReviewFlow, scene: Scene, slot: ReefSlot, source?: ReefSource) {
  const isLocal = currentLocalWork()
  flow.chooseDestination(async (id, revision, preview, current, result) => {
    const native = paperReviewModule
    if (!native?.encodePostcard || !isLocal() || !current()) return false
    try {
      const ref = result === 'cutout' ? await native.encodeCutout?.(id, revision, preview) : await native.encodePostcard(id, revision, preview)
      if (!ref || !current() || !isLocal()) return false
      const postcard = readPostcard(ref)
      if (postcard.id !== id || (postcard.kind ?? 'postcard') !== result) return false
      const kept = await changeReefPostcard(scene, slot, { kind: 'keep', postcard, source }, () => current() && isLocal())
      if (kept) announceNewCard(postcard.id)
      return kept
    } catch (error) {
      if (error instanceof PostcardSpaceError) return 'full'
      if (error instanceof ReefSceneKeptError) return error.newer ? 'newer-reef' : 'unreadable-reef'
      if (isReefRecordRefused(error)) return 'refused-reef'
      throw error
    } finally {
      await native.discardPaperResult?.(id).catch(() => undefined)
    }
  })
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 1, paddingBottom: theme.space.xl, gap: theme.space.sm },
  content: { alignSelf: 'center', gap: theme.space.md },
  frame: { alignSelf: 'center', overflow: 'hidden', borderRadius: theme.space.md, backgroundColor: paperTheme.colors.backdrop },
  detailOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
  centered: { alignItems: 'center', justifyContent: 'center', gap: theme.space.sm },
  onDark: { color: theme.colors.surface },
  columns: { flexDirection: 'row', justifyContent: 'center', gap: theme.space.md },
  place: { gap: theme.space.sm },
  state: { gap: theme.space.md, alignItems: 'center', padding: theme.space.lg },
  center: { textAlign: 'center' },
  reserved: { opacity: 0 },
  question: { gap: theme.space.md },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.md, justifyContent: 'center' },
  choiceSlot: { minWidth: 96 },
})
