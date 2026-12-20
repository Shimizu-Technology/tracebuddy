import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, BackHandler, Platform, StyleSheet, useWindowDimensions, View } from 'react-native'
import type { CameraView } from 'expo-camera'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { router, useIsFocused } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { hasTraceBuddySideFit } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import type { NativeCameraFrame, TraceBuddyCameraHandle } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { resolvePicture } from '../../data/catalog'
import { usePictureLine } from '../../data/usePictureLine'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Point } from '../paper/paperModel'
import { PaperCamera } from '../paper/PaperCamera'
import { paperTheme } from '../paper/paperTheme'
import { useCameraAccess } from '../paper/useCameraAccess'
import { FitCamera } from './FitCamera'
import type { Drag } from './FitCamera'
import { CameraArt, CornerMap, SheetArt, StandArt } from './SideFitArt'
import { cornerNames, problemCopy } from './sideFitCopy'
import { cameraLongOverShort, frameRect, loupe, loupeCenter, pageSize, shownFrame, spareCorner, typicalFieldOfView } from './sideFitGeometry'
import { sideFitLayout } from './sideFitLayout'
import { draftProblem, fittedCorners, flipPicture, needsCamera, previousStep, setCorner, setSize, shownStep, stepDraftFade, turnPage, undoCorner } from './sideFitModel'
import type { DraftProblem, PageView, SideFitDraft, SideFitView } from './sideFitModel'
import { Action, Choice, FadeRow, HoldStill, Notice, Panel, ViewChoice } from './SideFitPanel'
import { standHeight } from './sideFitPose'
import { unitToFrame, uprightPage } from './uprightGeometry'
import { useFitReport } from './useFitReport'
import { useSideFit } from './useSideFit'
import { useScreenReader, useSpoken } from './useSpoken'
import { useUpright } from './useUpright'
import { readOutlines } from './warpSvg'

const keepAwakeTag = 'tracebuddy-side-fit'
const fish = { id: 'fish', level: 'simple' }

function leave() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

/** The private Fish trial with the phone beside the paper (#114), angled or laid upright (#115). The sheet and the phone must both stay still. */
export function SideFitScreen() {
  const fit = useSideFit()
  // The web has no native camera at all and shows the stand-in; a phone needs the camera that can show its whole picture.
  const [supported] = useState(() => Platform.OS === 'web' || (Platform.OS === 'ios' && hasTraceBuddySideFit()))
  if (!supported) return <Message title="This trial needs a newer build" line="Fish from the side works on iPhone and iPad, in the newest private build." />
  if (!fit.draft) return <Message title="Getting the trial ready…" />
  return <SideFit fit={fit} draft={fit.draft} />
}

function Message({ title, line }: { title: string; line?: string }) {
  const insets = useSafeAreaInsets()
  const { fontScale } = useWindowDimensions()
  return (
    <Panel title={title} onBack={leave} largeText={fontScale >= theme.layout.stackedHeaderFontScale} padding={insets}
      footer={line ? <Action label="Back to pictures" onPress={leave} /> : undefined}>
      {line ? <Text>{line}</Text> : null}
    </Panel>
  )
}

function SideFit({ fit, draft }: { fit: ReturnType<typeof useSideFit>; draft: SideFitDraft }) {
  const insets = useSafeAreaInsets()
  const window = useWindowDimensions()
  const screenReader = useScreenReader()
  const camera = useCameraAccess()
  const expoRef = useRef<CameraView>(null)
  const nativeRef = useRef<TraceBuddyCameraHandle>(null)
  const [attempt, setAttempt] = useState(0)
  const picture = useMemo(() => resolvePicture(fish), [])
  const art = usePictureLine(picture, attempt)
  const outlines = useMemo(() => (art.status === 'ready' ? readOutlines(art.xml) : null), [art])
  const [drag, setDrag] = useState<Drag | null>(null)
  // A corner that couldn't be put down. Four corners that don't fit speak for themselves (draftProblem).
  const [refused, setRefused] = useState<DraftProblem | null>(null)
  // Cancel or Done was tapped. The screen goes once the fit is cleared from storage.
  const [leaving, setLeaving] = useState(false)
  // A clear is still running: Cancel, Done and Try again wait for it, so a second tap can't clear or leave twice.
  const [clearing, setClearing] = useState(false)
  // Try again on "This fit wasn't cleared": that panel stays while it runs, so the step behind it never flashes.
  const [retryingLeave, setRetryingLeave] = useState(false)
  const clearingNow = useRef(false)
  // Pause was tapped while tracing. Never kept: coming back starts with a look at the fit, not at an old picture.
  const [paused, setPaused] = useState(false)
  // Angled or Upright was tapped on this step, so say which one shows. Any other way here, the step speaks for itself.
  const [toggled, setToggled] = useState<{ view: PageView; step: string } | null>(null)
  const focused = useIsFocused()
  // Navigation happens at most once, and never after the screen is gone: a clear that finishes after Back must not take
  // the family away from wherever they are now.
  const mounted = useRef(false)
  const left = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const gone = () => left.current || !mounted.current
  const leaveOnce = useCallback(() => {
    if (left.current || !mounted.current) return
    left.current = true
    leave()
  }, [])

  const step = shownStep(draft.step, camera.granted)
  // Leaving the step ends the toggle's announcement: coming back to it says nothing new.
  if (toggled && toggled.step !== step) setToggled(null)
  const cameraStep = step !== 'camera' && needsCamera(step)
  const { report, onCameraFrame } = useFitReport(camera, cameraStep)
  const largeText = window.fontScale >= theme.layout.stackedHeaderFontScale
  const { beside, camera: region, panel } = sideFitLayout(window, insets, step === 'trace')
  const view = useMemo(() => ({ width: region.width, height: region.height }), [region.height, region.width])
  const sideways = window.width > window.height

  const standIn = Platform.OS === 'web' || camera.camera === 'none'
  const seen = useMemo(() => {
    if (standIn) {
      const aspect = sideways ? cameraLongOverShort : 1 / cameraLongOverShort
      const optics: SideFitView = { aspect, fieldOfView: 71.6, turn: sideways ? 'landscapeRight' : 'portrait' }
      return { frame: frameRect(view, aspect, 'fit'), optics }
    }
    if (!report || camera.camera !== 'live') return null
    const frame = shownFrame({ frame: report, view: { width: report.viewWidth, height: report.viewHeight }, fieldOfView: report.fieldOfView }, view)
    const optics: SideFitView = { aspect: frame.width / frame.height, fieldOfView: report.fieldOfView || typicalFieldOfView, turn: report.turn }
    return { frame, optics }
  }, [camera.camera, report, sideways, standIn, view])

  useEffect(() => {
    if (!cameraStep) return undefined
    void activateKeepAwakeAsync(keepAwakeTag).catch(() => undefined)
    return () => { void deactivateKeepAwake(keepAwakeTag).catch(() => undefined) }
  }, [cameraStep])

  const fitting = step === 'confirm' || step === 'trace'
  const fitted = useMemo(() => (fitting && seen ? fittedCorners(draft, seen.optics) : null), [draft, fitting, seen])
  // Under another screen the native camera shows nothing: the page starts again on the way back.
  const { status, onUprightState, retry } = useUpright(draft.view === 'upright' && Boolean(fitted) && focused, standIn)
  const uprightOn = status === 'waiting' || status === 'showing'
  const shownView: PageView = uprightOn ? 'upright' : 'angled'
  const topInset = beside ? insets.top : 0
  const bottomInset = beside ? insets.bottom : 0
  const uprightRect = useMemo(
    () => uprightPage(pageSize(draft.size, draft.orientation), view, { top: topInset, bottom: bottomInset }),
    [bottomInset, draft.orientation, draft.size, topInset, view],
  )
  const turn = seen?.optics.turn
  const nativeUpright = useMemo(() => {
    const transform = uprightOn && fitted ? unitToFrame(fitted) : null
    return transform && turn ? { ...uprightRect, transform, turn } : null
  }, [fitted, turn, uprightOn, uprightRect])
  const frozen = paused && step === 'trace'
  const announced = toggled?.step === step && fitted ? toggled.view : null
  useSpoken(announced === 'upright' && status === 'showing' ? 'Showing the upright page' : announced === 'angled' && status === 'off' ? 'Showing the angled view' : null)

  const { change, checked, discard, away } = fit
  /** Where the picture is and which way the device is turned, from the native camera. */
  const cameraFrame = (frame: NativeCameraFrame) => {
    // Turned while paused: the paused picture can't stay, and a live one never takes its place unasked. The fit is
    // checked again, as when the camera is lost, and the turned notice says what to do.
    if (frozen && draft.corners.length > 0 && frame.turn !== draft.turn) {
      setDrag(null)
      setPaused(false)
      away()
    }
    onCameraFrame(frame)
  }
  const update = useCallback((next: SideFitDraft) => {
    setRefused(null)
    change(next)
  }, [change])

  const back = useCallback(() => {
    if (leaving) return leaveOnce()
    setDrag(null)
    setPaused(false)
    setRefused(null)
    // The camera question stands in for the corner step, so Back from it goes to the stand too.
    const before = previousStep(step === 'camera' ? 'mark' : draft.step)
    if (before) update({ ...draft, step: before })
    else leaveOnce()
  }, [draft, leaveOnce, leaving, step, update])

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      back()
      return true
    })
    return () => subscription.remove()
  }, [back])

  const placeCorner = (index: number, point: Point) => {
    if (!seen) return
    checked()
    const result = setCorner(draft, index, point, seen.optics)
    if (result.draft !== draft) change(result.draft)
    // Refused: nothing changed, or the corners went so they can all be marked again.
    setRefused(result.draft === draft || result.draft.corners.length < draft.corners.length ? result.problem : null)
  }
  const chooseView = (next: PageView) => {
    setToggled({ view: next, step })
    if (next === 'upright') retry()
    if (next !== draft.view) update({ ...draft, view: next })
  }
  const traceFromAbove = () => {
    if (leaving) return
    setDrag(null)
    setPaused(false)
    away()
    router.navigate({ pathname: '/paper/[id]', params: fish })
  }
  const startRefit = () => {
    setDrag(null)
    setPaused(false)
    setRefused(null)
    fit.refit(draft)
  }
  const askRefit = () => {
    const title = 'Mark the corners again?'
    const line = 'The Fish goes away until you mark all four.'
    // React Native Web's Alert does nothing, so use the browser's confirm there.
    if (Platform.OS === 'web') {
      const confirm = (globalThis as { confirm?: (message: string) => boolean }).confirm
      if (confirm?.(`${title}\n${line}`)) startRefit()
      return
    }
    Alert.alert(title, line, [
      { text: 'Keep this fit', style: 'cancel' },
      { text: 'Refit', onPress: startRefit },
    ])
  }
  /** One clear at a time. With `then: 'leave'`, the screen goes once storage is clear. */
  const clear = (run: () => Promise<boolean>, then?: 'leave') => {
    if (clearingNow.current || gone()) return
    clearingNow.current = true
    setClearing(true)
    void run().catch(() => false).then((cleared) => {
      clearingNow.current = false
      if (gone()) return
      setClearing(false)
      setRetryingLeave(false)
      if (cleared && then === 'leave') leaveOnce()
    })
  }
  const cancel = () => {
    if (clearingNow.current) return
    setDrag(null)
    setRefused(null)
    setLeaving(true)
    clear(discard, 'leave')
  }

  const problem = cameraStep ? refused ?? (seen && draftProblem(draft, seen.optics)) : null
  const notice = problem && problemCopy(problem, draft)
  const flagged = problem && 'corner' in problem ? problem.corner : null
  const good = Boolean(seen) && draft.corners.length === 4 && !problem
  const next = draft.corners.length
  const padding = {
    top: beside || !cameraStep ? insets.top : 0, right: insets.right, bottom: insets.bottom, left: beside ? 0 : insets.left,
  }
  const artWidth = Math.min(260, window.width * 0.6, window.height * 0.36)
  const unsaved = fit.saveFailed ? <Notice title="This fit isn’t saved" line="You can keep going. If you leave, you’ll mark the corners again." /> : null
  // Refit couldn't clear the old corners from storage. The store keeps them hidden, but say so until they are gone.
  const uncleared = fit.clearFailed ? (
    <>
      <Notice title="The old corners weren’t cleared" line="Tap Try again." />
      <Action label="Try again" disabled={clearing} onPress={() => clear(fit.clearAgain)} />
    </>
  ) : null

  const fromAbove = <Action label="Trace from above instead" quiet disabled={clearing} onPress={traceFromAbove} />
  // Without a good fit there is nothing to lay flat: the angled picture shows, with the corners to fix.
  const viewChoice = good ? (
    <>
      {status === 'failed' ? <Notice title="The upright page didn’t open" line="Here is the angled view. Tap Upright to try again." /> : null}
      <ViewChoice view={shownView} onChange={chooseView} />
      {uprightOn && standIn ? <Text>This page is a drawing. The live upright page needs the camera on an iPhone or iPad.</Text> : null}
    </>
  ) : null
  const pictureReady = Boolean(seen) && (!uprightOn || status === 'showing')

  const nativeLoupe = drag && seen ? (() => {
    const center = loupeCenter(drag.finger, view)
    return { x: drag.at.x, y: drag.at.y, centerX: center.x, centerY: center.y, radius: loupe.radius, zoom: loupe.zoom }
  })() : null

  if (!cameraStep) {
    return (
      <View style={styles.page}>
        {step === 'sheet' ? (
          <Panel title="Put the paper down" onBack={back} largeText={largeText} padding={insets}
            footer={<Action label="Next" onPress={() => update({ ...draft, step: 'stand' })} />}>
            {fit.loadFailed ? <Notice title="Your last fit couldn’t open" line="Start again from here." /> : null}
            {unsaved}
            <View style={styles.art}><SheetArt width={artWidth} /></View>
            <Text>Use one blank sheet, Letter or A4. Lay it flat and tape it down so it can’t slide.</Text>
          </Panel>
        ) : null}
        {step === 'stand' ? (
          <Panel title="Stand the phone by the paper" onBack={back} largeText={largeText} padding={insets}
            footer={<Action label="Next" onPress={() => update({ ...draft, step: 'mark' })} />}>
            {unsaved}
            <View style={styles.art}><StandArt width={artWidth} hand={draft.hand} /></View>
            <Choice label="My child draws with" value={draft.hand} onChange={(hand) => update({ ...draft, hand })}
              options={[{ value: 'right', label: 'Right hand' }, { value: 'left', label: 'Left hand' }]} />
            <Text>
              Stand it upright by the paper’s bottom {draft.hand === 'right' ? 'left' : 'right'} corner, about {standHeight[Platform.OS === 'ios' && Platform.isPad ? 'tablet' : 'phone'].words} up.
              Tip it down at the page, on a stand that can’t wobble.
            </Text>
            {fromAbove}
          </Panel>
        ) : null}
        {step === 'camera' ? (
          <Panel title={camera.access === 'denied' ? 'The camera is off' : 'Use the camera'} onBack={back} largeText={largeText} padding={insets}
            footer={camera.access === null ? undefined : (
              <>
                {camera.access === 'denied'
                  ? <Action label="Open Settings" onPress={camera.openSettings} />
                  : <Action label="Turn on camera" onPress={camera.retry} />}
                <Action label="Draw on the screen instead" quiet onPress={() => router.push({ pathname: '/draw/[id]', params: fish })} />
              </>
            )}>
            <View style={styles.art}><CameraArt width={artWidth} /></View>
            <Text>{camera.access === 'denied'
              ? 'Turn on Camera for TraceBuddy in Settings, then come back here.'
              : 'TraceBuddy shows your paper on the screen. This trial takes no photos or videos.'}</Text>
          </Panel>
        ) : null}
      </View>
    )
  }

  const paperChoice = (
    <Choice label="Paper" value={draft.size} onChange={(size) => { if (seen) update(setSize(draft, size, seen.optics)) }}
      options={[{ value: 'letter', label: 'Letter' }, { value: 'a4', label: 'A4' }]} />
  )
  // The camera failed or is busy. The corners stay for when it is back.
  const cameraFailed = camera.access === 'unavailable'
  return (
    <View style={[styles.split, beside ? styles.beside : null, { paddingTop: beside ? 0 : insets.top, paddingLeft: beside ? insets.left : 0 }]}>
      <StatusBar style="light" animated />
      <FitCamera view={view} origin={{ x: beside ? insets.left : 0, y: beside ? 0 : insets.top }} seen={seen} standIn={standIn} draft={draft}
        outlines={outlines} flagged={flagged} drag={drag} upright={uprightOn ? { page: uprightRect, showing: status === 'showing' } : null} paused={frozen} topInset={topInset}
        onDrag={setDrag} onCorner={placeCorner}>
        {!standIn && camera.cameraOn ? (
          <PaperCamera
            native
            wanted
            releaseKey={0}
            expoRef={expoRef}
            nativeRef={nativeRef}
            onCamera={camera.onNativeCamera}
            onReleased={ignore}
            onBlocked={ignore}
            onCameraLost={() => {
              setDrag(null)
              // The paused picture is gone, and a live one can't take its place unasked: check the fit first.
              if (!frozen) return
              setPaused(false)
              away()
            }}
            onCameraReady={ignore}
            onMountError={camera.onMountError}
            sideFit={{ holdFocus: draft.corners.length > 0 || drag !== null, loupe: nativeLoupe, upright: nativeUpright, frozen, onCameraFrame: cameraFrame, onUprightState }}
          />
        ) : null}
        {!seen && !cameraFailed ? <View style={styles.waiting}><Text style={styles.onCamera}>Starting the camera…</Text></View> : null}
        {status === 'waiting' ? <View style={styles.waiting}><Text style={styles.onCamera}>Getting the upright page ready…</Text></View> : null}
      </FitCamera>
      <View style={{ width: panel.width, height: panel.height }}>
        {leaving && ((fit.clearFailed && !clearing) || retryingLeave) ? (
          <Panel title="This fit wasn’t cleared" onBack={leaveOnce} largeText={largeText} padding={padding}
            footer={<Action label="Try again" disabled={clearing} onPress={() => {
              if (clearingNow.current) return
              setRetryingLeave(true)
              clear(fit.clearAgain, 'leave')
            }} />}>
            <Text>Your phone couldn’t clear these corners. Tap Try again.</Text>
          </Panel>
        ) : cameraFailed ? (
          <Panel title="The camera didn’t start" onBack={back} largeText={largeText} padding={padding}
            footer={<Action label="Try again" onPress={camera.retry} />}>
            <Text>Close other camera apps and try again.{next > 0 ? ' Your corners are still here.' : ''}</Text>
          </Panel>
        ) : step === 'mark' ? (
          <Panel title={next < 4 ? `Mark corner ${next + 1}, ${cornerNames[next]}` : 'All four corners'} onBack={back} largeText={largeText} padding={padding}
            footer={(
              <>
                {good ? <Action label="Next" onPress={() => update({ ...draft, step: 'confirm' })} /> : null}
                <Action label="Undo" quiet disabled={next === 0} onPress={() => update(undoCorner(draft))} />
                {fit.returning || problem?.reason === 'turned' || (problem && next === 4) ? <Action label="Refit" quiet onPress={startRefit} /> : null}
                <Action label="Cancel" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {uncleared}
            {notice ? <Notice {...notice} /> : null}
            {fit.returning && !notice ? <Notice title="Your corners are still here" line="If the paper or phone moved, tap Refit." /> : null}
            {next < 4 || problem?.reason === 'backwards' ? (
              <View style={styles.markRow}>
                <CornerMap width={largeText ? 96 : 116} hand={draft.hand} next={next} />
                <Text style={styles.markText}>{next < 4
                  ? 'Touch the paper’s corner and slide until the cross sits on it. “Top” is the far side from your child.'
                  : 'The numbers go around like this.'}</Text>
              </View>
            ) : null}
            {problem?.reason === 'wrongShape' ? paperChoice : null}
            {next === 4 && !notice ? <Text>Drag a corner to fix it, or tap Next.</Text> : null}
            {screenReader && next < 4 ? (
              <Action label={`Put corner ${next + 1} in the picture`} disabled={!seen} onPress={() => placeCorner(next, spareCorner(draft.corners))} />
            ) : null}
          </Panel>
        ) : step === 'confirm' ? (
          <Panel title={fit.returning ? 'Is the Fish still on the paper?' : 'Is the Fish on the paper?'} onBack={back} largeText={largeText} padding={padding}
            footer={(
              <>
                <Action label="Looks right" disabled={!good || !outlines || !pictureReady} onPress={() => { checked(); setPaused(false); update({ ...draft, step: 'trace' }) }} />
                <Action label="Refit" quiet onPress={startRefit} />
                <Action label="Cancel" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {notice ? <Notice {...notice} /> : null}
            <ArtStatus status={art.status} onRetry={() => setAttempt(attempt + 1)} />
            {viewChoice}
            <Text>
              {fit.returning ? 'If the paper or phone moved, tap Refit. ' : ''}
              {uprightOn ? 'The paper should fill the picture. To move a corner, choose Angled.' : 'Drag any corner to fix it.'}
            </Text>
            {paperChoice}
            <Choice label="Page" value={draft.orientation} onChange={(orientation) => update(turnPage(draft, orientation))}
              options={[{ value: 'portrait', label: 'Tall' }, { value: 'landscape', label: 'Wide' }]} />
            <FadeRow fade={draft.fade} onStep={(direction) => update(stepDraftFade(draft, direction))} />
            <Action label="Turn the Fish upside down" quiet onPress={() => update(flipPicture(draft))} />
            {fromAbove}
          </Panel>
        ) : frozen ? (
          <Panel title="Paused" onBack={back} largeText={largeText} actionsFirst padding={padding}
            footer={(
              <>
                <Action label="Continue" onPress={() => setPaused(false)} />
                <Action label="Refit" quiet onPress={askRefit} />
                <Action label="Done" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {notice ? <Notice {...notice} /> : null}
            <Text>The picture is standing still. Tap Continue to see the live page again. If the paper or phone moved, tap Refit.</Text>
            {fromAbove}
          </Panel>
        ) : (
          <Panel title="Keep the paper and phone still" onBack={back} largeText={largeText} actionsFirst padding={padding}
            footer={(
              <>
                <Action label="Pause" disabled={!pictureReady || clearing} onPress={() => setPaused(true)} />
                <Action label="Refit" quiet onPress={askRefit} />
                <Action label="Done" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {notice ? <Notice {...notice} /> : null}
            {viewChoice}
            <HoldStill />
            <FadeRow fade={draft.fade} onStep={(direction) => update(stepDraftFade(draft, direction))} />
            {fromAbove}
          </Panel>
        )}
      </View>
    </View>
  )
}

function ignore() {}

function ArtStatus({ status, onRetry }: { status: 'loading' | 'ready' | 'error'; onRetry: () => void }) {
  useSpoken(status === 'error' ? 'The Fish couldn’t open' : null)
  if (status === 'ready') return null
  if (status === 'loading') return <Text>Getting the Fish ready…</Text>
  return (
    <View style={styles.artFailed}>
      <Text>The Fish couldn’t open.</Text>
      <Action label="Try again" onPress={onRetry} />
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  split: { flex: 1, backgroundColor: paperTheme.colors.backdrop },
  beside: { flexDirection: 'row' },
  art: { alignItems: 'center' },
  markRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  markText: { flex: 1 },
  waiting: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', padding: theme.space.lg },
  onCamera: { color: paperTheme.colors.onCamera, textAlign: 'center' },
  artFailed: { gap: theme.space.sm },
})
