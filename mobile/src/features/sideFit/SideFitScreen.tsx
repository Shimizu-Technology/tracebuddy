import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, AppState, BackHandler, Platform, StyleSheet, useWindowDimensions, View } from 'react-native'
import type { CameraView } from 'expo-camera'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { router, useIsFocused, useNavigation } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { hasTraceBuddyPageFinder, hasTraceBuddyPageFollower, hasTraceBuddySideFit } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import type { NativeCameraFrame, NativeFollowState, TraceBuddyCameraHandle } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { resolvePicture } from '../../data/catalog'
import { usePictureLine } from '../../data/usePictureLine'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Point } from '../paper/paperModel'
import { LockBadge } from '../paper/LockBadge'
import { PaperCamera } from '../paper/PaperCamera'
import { paperTheme } from '../paper/paperTheme'
import { useCameraAccess } from '../paper/useCameraAccess'
import { useChildModeGuard } from '../paper/useChildModeGuard'
import { FitCamera } from './FitCamera'
import type { Drag } from './FitCamera'
import { followRequest } from './followGuide'
import { allTicked, deferral, nearFarPoints, noTicks, pageFinding } from './pageCheck'
import type { PageTicks, Placement } from './pageCheck'
import { deferralCopy, pageCheckTitle, pageFoundLine, pageLooking, pageProblemCopy, tickLabels } from './pageCheckCopy'
import { CameraArt, CornerMap, SheetArt, StandArt } from './SideFitArt'
import { cornerNames, problemCopy } from './sideFitCopy'
import { cameraLongOverShort, frameRect, loupe, loupeCenter, pageSize, shownFrame, spareCorner, typicalFieldOfView } from './sideFitGeometry'
import { sideFitLayout } from './sideFitLayout'
import { draftProblem, fittedCorners, flipPicture, lookAgain, markByHand, needsCamera, previousStep, setCorner, setSize, setView, shownStep, stepDraftFade, takeFoundPage, turnPage, undoCorner } from './sideFitModel'
import type { DraftProblem, PageView, SideFitDraft, SideFitView } from './sideFitModel'
import { Action, Choice, FadeRow, HoldStill, Notice, Panel, Tick, ViewChoice } from './SideFitPanel'
import { standHeight } from './sideFitPose'
import { PauseCue } from './PauseCue'
import { childMode, guardAfter, hidesGuide, interrupted, protects } from './traceGuard'
import type { GuardEvent, TraceGuard } from './traceGuard'
import { backToPause, guardBlocked, guardPausedLine, guardPausedTitle, guardTracingLine, pauseCue, unlockLine } from './traceGuardCopy'
import { continuous, endsRun, followsFit, followTracingLine, readFollow, sideFitMode, sideFitModeTitle, startRun, tracingSpoken, tracingTitle } from './traceMode'
import type { FollowRun } from './traceMode'
import { unitToFrame, uprightPage } from './uprightGeometry'
import { useFitReport } from './useFitReport'
import { usePageCheck } from './usePageCheck'
import { useSideFit } from './useSideFit'
import { useScreenReader, useSpoken } from './useSpoken'
import { useUpright } from './useUpright'
import { readOutlines } from './warpSvg'

const keepAwakeTag = 'tracebuddy-side-fit'
const fish = { id: 'fish', level: 'simple' }

/** The same sheet with near and far the other way round. */
const swapNearFar = (placement: Placement): Placement => ({ ...placement, corners: [placement.corners[2], placement.corners[3], placement.corners[0], placement.corners[1]] })

/** What the grown-up confirmed so far, and for which sheet: `key` names one placement of one look (confirmingKey). */
type Confirming = { key: string | null; swapped: boolean; ticks: PageTicks }
const notConfirming: Confirming = { key: null, swapped: false, ticks: noTicks }
const confirmingKey = (request: number, placement: Placement) => `${request}:${placement.id}`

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
  // Cancel leaves after clearing the fit. Done clears it and hands the camera to ordinary Snap.
  const [leaving, setLeaving] = useState<'cancel' | 'snap' | null>(null)
  const leavingNow = useRef(false)
  // A clear is still running: Cancel, Done and Try again wait for it, so a second tap can't clear or leave twice.
  const [clearing, setClearing] = useState(false)
  // Try again on "This fit wasn't cleared": that panel stays while it runs, so the step behind it never flashes.
  const [retryingLeave, setRetryingLeave] = useState(false)
  const clearingNow = useRef(false)
  // Pause was tapped while tracing. Never kept: coming back starts with a look at the fit, not at an old picture.
  const [paused, setPaused] = useState(false)
  // Angled or Upright was tapped on this step, so say which one shows. Any other way here, the step speaks for itself.
  const [toggled, setToggled] = useState<{ view: PageView; step: string } | null>(null)
  // The page check (#117): what the grown-up ticked, and whether they turned near and far round, for which sheet. The
  // sheet is named by its look and its placement in that look: looks are numbered afresh for as long as this screen
  // lives, so nothing ticked for one look can count for another.
  const [confirming, setConfirming] = useState<Confirming>(notConfirming)
  const [pageFinder] = useState(() => Platform.OS === 'ios' && hasTraceBuddyPageFinder())
  const [pageFollower] = useState(() => Platform.OS === 'ios' && hasTraceBuddyPageFollower())
  // Moving with the paper (#119): one run per Looks right, numbered so a report about an earlier run says nothing. Set
  // with the guard, in the handler that starts tracing.
  const [run, setRun] = useState<FollowRun | null>(null)
  const runs = useRef(0)
  const focused = useIsFocused()
  const navigation = useNavigation()
  // Who may change the trace (#118, traceGuard.ts). Set in the handler that changes it, with child mode armed or
  // disarmed in the same step, so nothing unprotected shows for a frame. The ref answers handlers that run before the
  // next render.
  const [guard, setGuard] = useState<TraceGuard>('open')
  const guardNow = useRef<TraceGuard>('open')
  // Close, Back or a swipe was refused while locked: say how to unlock.
  const [blocked, setBlocked] = useState(false)
  const [owner] = useState(() => ({}))
  const setChildMode = useChildModeGuard(owner, childMode(guard), useCallback(() => setBlocked(true), []), false)
  const moveGuard = useCallback((event: GuardEvent) => {
    const before = guardNow.current
    const next = guardAfter(before, event)
    if (next === before) return
    guardNow.current = next
    if (childMode(next) !== childMode(before)) setChildMode(childMode(next))
    setBlocked(false)
    setGuard(next)
    // Every Looks right that locks starts a new run from the fit just checked; nothing carries over from an earlier one.
    if (next === 'tracing') {
      runs.current += 1
      setRun(startRun(runs.current))
    } else {
      setRun(null)
    }
  }, [setChildMode])
  const interrupt = useCallback(() => moveGuard({ type: 'interrupt' }), [moveGuard])
  // A call, Control Center, the Home screen or a lock of the phone: the picture can't be trusted while it was away.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => { if (state !== 'active') interrupt() })
    return () => subscription.remove()
  }, [interrupt])
  const guarded = childMode(guard)
  const reviewing = guard === 'review'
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
  const [release, setRelease] = useState<{ key: number; status: 'waiting' | 'inactive' | 'failed' } | null>(null)
  const releaseKey = useRef(0)
  const awaitingStop = useRef<number | null>(null)
  const pausedStop = useRef<number | null>(null)
  const resumedStop = useRef(false)
  const finishInterrupted = useRef(false)
  const requestStop = useCallback((waiting: boolean) => {
    // Negative keys cannot certify an unrelated Stick to paper handoff.
    const key = --releaseKey.current
    awaitingStop.current = waiting ? key : null
    setRelease({ key, status: waiting ? 'waiting' : 'failed' })
  }, [])
  const failRelease = useCallback((key: number) => {
    if (awaitingStop.current !== key || left.current || !mounted.current) return
    awaitingStop.current = null
    setRelease({ key, status: 'failed' })
  }, [])
  useEffect(() => {
    const interrupted = () => {
      finishInterrupted.current = true
      const paused = pausedStop.current
      pausedStop.current = null
      if (paused !== null && mounted.current && !left.current) setRelease({ key: paused, status: 'failed' })
      if (awaitingStop.current !== null) failRelease(awaitingStop.current)
    }
    const blur = navigation.addListener('blur', interrupted)
    const app = AppState.addEventListener('change', (state) => {
      if (left.current || !mounted.current) return
      if (state === 'active') {
        if (pausedStop.current === null || !navigation.isFocused()) return
        // The native view stays inactive. A fresh key asks it to confirm its stop in this active period.
        pausedStop.current = null
        resumedStop.current = true
        finishInterrupted.current = false
        requestStop(true)
      } else if (state === 'inactive' && !resumedStop.current && awaitingStop.current !== null) {
        const key = awaitingStop.current
        awaitingStop.current = null
        pausedStop.current = key
        setRelease({ key, status: 'inactive' })
      } else if (state !== 'inactive' || pausedStop.current === null) {
        interrupted()
      }
    })
    return () => { blur(); app.remove() }
  }, [failRelease, navigation, requestStop])
  useEffect(() => {
    if (!release || release.status !== 'waiting') return undefined
    const timer = setTimeout(() => failRelease(release.key), paperTheme.timing.cameraReleaseMs)
    return () => clearTimeout(timer)
  }, [failRelease, release])

  const openSnap = () => {
    if (gone() || !navigation.isFocused() || AppState.currentState !== 'active' || finishInterrupted.current) return false
    left.current = true
    router.replace({ pathname: '/paper/[id]', params: { ...fish, finishSnap: 'side' } })
    return true
  }
  const beginRelease = () => {
    if (gone()) return
    if (standIn && openSnap()) return
    requestStop(!finishInterrupted.current && navigation.isFocused() && AppState.currentState === 'active')
  }
  const retryRelease = () => {
    if (awaitingStop.current !== null || pausedStop.current !== null) return
    resumedStop.current = false
    finishInterrupted.current = false
    beginRelease()
  }
  const onReleased = (key: number) => {
    if (awaitingStop.current !== key) return
    if (openSnap()) awaitingStop.current = null
    else failRelease(key)
  }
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

  // Only the research position looks for the page; anything else is deferred to marking the corners (#117).
  const position = {
    device: Platform.OS === 'ios' && Platform.isPad ? 'tablet' as const : 'phone' as const, size: draft.size, orientation: draft.orientation, view: draft.view,
    aspect: seen ? seen.optics.aspect : null,
  }
  const deferred = deferral({ ...position, finder: standIn || pageFinder })
  const finds = deferred === null
  const finding = step === 'find'
  // Nobody looks for the page behind a protected pause: only a grown-up's Unlock starts a look.
  const page = usePageCheck({ looking: finding && finds && focused && !leaving && !guarded && (standIn || camera.camera === 'live'), standIn, view: seen?.optics ?? null, hand: draft.hand })
  // The look stopped (Back, Cancel, leaving the step, resigning, the background): what was ticked for it goes too.
  if (page.findPage === null && confirming !== notConfirming) setConfirming(notConfirming)
  const sighted = pageFinding(page.check, { now: page.now(), turn: seen?.optics.turn })
  const sheetKey = sighted.kind === 'found' && page.check ? confirmingKey(page.check.request, sighted.placement) : null
  // A different sheet, or the same one moved, is checked afresh: ticks and the swap count only for the sheet they were given for.
  const mine = sheetKey !== null && confirming.key === sheetKey
  const swapped = mine && confirming.swapped
  const placement = sighted.kind === 'found' ? (swapped ? swapNearFar(sighted.placement) : sighted.placement) : null
  const ticked = mine ? confirming.ticks : noTicks
  const nearFar = placement && nearFarPoints(placement.corners)

  useEffect(() => {
    if (!cameraStep) return undefined
    void activateKeepAwakeAsync(keepAwakeTag).catch(() => undefined)
    return () => { void deactivateKeepAwake(keepAwakeTag).catch(() => undefined) }
  }, [cameraStep])

  const fitting = step === 'confirm' || step === 'trace'
  const fitted = useMemo(() => (fitting && seen ? fittedCorners(draft, seen.optics) : null), [draft, fitting, seen])
  // Under another screen the native camera shows nothing: the page starts again on the way back.
  const { status, onUprightState, retry } = useUpright(draft.view === 'upright' && Boolean(fitted) && focused && leaving !== 'snap', standIn)
  const uprightOn = status === 'waiting' || status === 'showing'
  const shownView: PageView = uprightOn ? 'upright' : 'angled'
  // The camera stopped, permission went, another screen covers this one, the device turned, the upright page failed (the
  // Angled picture would take its place), or the fit went back to be checked: the Fish may no longer sit on the paper.
  // Tracing pauses, and only a grown-up's Unlock goes on from there. It stays paused when the reason goes. The ref may
  // still say tracing: every handler treats tracing and paused alike, and Pause or an interruption from either ends in
  // the same pause.
  if (guard === 'tracing' && interrupted({
    step: draft.step, focused, cameraOn: camera.granted && camera.access !== 'unavailable', turn: seen?.optics.turn, fitTurn: draft.turn,
    uprightFailed: draft.view === 'upright' && status === 'failed',
  })) setGuard(guardAfter(guard, { type: 'interrupt' }))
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
  const frozen = (paused && step === 'trace') || hidesGuide(guard)
  // Only a found sheet, locked at the qualified position and shown upright by a build that can, moves with the paper.
  // The native view then draws the Fish in each frame's own pass, and this screen draws none.
  const moving = followsFit({ draft, tracing: guard === 'tracing', upright: uprightOn && !standIn, build: pageFollower && !standIn })
  const session = moving ? run?.session : undefined
  const nativeFollow = useMemo(
    () => (session !== undefined && fitted && outlines
      ? followRequest({ session, corners: fitted, size: draft.size, orientation: draft.orientation, outlines, fade: draft.fade, ink: theme.colors.ink })
      : null),
    [draft.fade, draft.orientation, draft.size, fitted, outlines, session],
  )
  /** What the native view says about the run. A loss pauses for a grown-up, like any other doubt (traceGuard.ts). */
  const onFollowState = useCallback((report: NativeFollowState) => {
    if (guardNow.current !== 'tracing' || report.session !== runs.current) return
    setRun((current) => readFollow(current, report))
    if (endsRun(report)) interrupt()
  }, [interrupt])
  const announced = toggled?.step === step && fitted ? toggled.view : null
  useSpoken(announced === 'upright' && status === 'showing' ? 'Showing the upright page' : announced === 'angled' && status === 'off' ? 'Showing the angled view' : null)

  const { change, checked, discard, away } = fit
  /** Where the picture is and which way the device is turned, from the native camera. */
  const cameraFrame = (frame: NativeCameraFrame) => {
    // Locked, a frame changes nothing but where the picture is: a turn pauses tracing (interrupted), and the fit waits
    // for the grown-up's Unlock to be checked again.
    if (childMode(guardNow.current)) return onCameraFrame(frame)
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
    // Locked: Back is refused, as Close and the swipes are.
    if (childMode(guardNow.current)) return setBlocked(true)
    if (leavingNow.current) return leaveOnce()
    // Reviewing after Unlock: Back is the way back to the pause.
    if (guardNow.current === 'review') {
      setDrag(null)
      setRefused(null)
      return moveGuard({ type: 'backToPause' })
    }
    setDrag(null)
    setPaused(false)
    setRefused(null)
    // A found sheet is only as good as the last look: Back from it looks again.
    if (draft.step === 'confirm' && draft.source === 'found') return update(lookAgain(draft))
    // The camera question stands in for the camera steps, so Back from it goes to the stand too.
    const before = previousStep(step === 'camera' ? 'find' : draft.step, finds)
    if (before) update({ ...draft, step: before })
    else leaveOnce()
  }, [draft, finds, leaveOnce, moveGuard, step, update])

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
    // Upright while tracing unlocked (the Angled fallback after the upright page failed, or Angled chosen by hand) would
    // be the qualified position without the lock. It goes back to the grown-up's check, whose Looks right locks it.
    // After a failure the fit's view is still Upright, so what shows is what counts.
    if (next === 'upright' && shownView !== 'upright' && draft.step === 'trace' && guardNow.current === 'open' && protects({ ...position, view: 'upright' })) {
      setPaused(false)
      return update({ ...setView(draft, next), step: 'confirm' })
    }
    if (next !== draft.view) update(setView(draft, next))
  }
  /** Use this page: only the sheet found now, all four ticked for it. */
  const acceptPage = () => {
    const now = pageFinding(page.check, { now: page.now(), turn: seen?.optics.turn })
    if (now.kind !== 'found' || !page.check || confirming.key !== confirmingKey(page.check.request, now.placement) || !allTicked(confirming.ticks)) return
    checked()
    setConfirming(notConfirming)
    update(takeFoundPage(draft, confirming.swapped ? swapNearFar(now.placement) : now.placement))
  }
  const tick = (name: keyof PageTicks, value: boolean) => {
    if (sheetKey) setConfirming({ key: sheetKey, swapped, ticks: { ...ticked, [name]: value } })
  }
  const swapPage = () => {
    if (sheetKey) setConfirming({ key: sheetKey, swapped: !swapped, ticks: { ...ticked, near: false, far: false } })
  }
  const traceFromAbove = () => {
    if (leavingNow.current) return
    setDrag(null)
    setPaused(false)
    // Another way to draw: coming back is an ordinary check, not a review of a pause.
    moveGuard({ type: 'leave' })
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
  /** One clear at a time. The camera switch or exit waits until storage is clear. */
  const clear = (run: () => Promise<boolean>, after?: () => void) => {
    if (clearingNow.current || gone()) return
    clearingNow.current = true
    setClearing(true)
    void run().catch(() => false).then((cleared) => {
      clearingNow.current = false
      if (gone()) return
      setClearing(false)
      setRetryingLeave(false)
      if (cleared) after?.()
    })
  }
  /** Looks right. At the qualified position tracing locks (#118): from here on only Pause and Unlock. */
  const startTracing = () => {
    // A Looks right left over from before the pause: only the grown-up's Unlock goes on from a protected pause.
    if (leavingNow.current || childMode(guardNow.current)) return
    checked()
    setPaused(false)
    update({ ...draft, step: 'trace' })
    // What shows is what counts: with the upright page failed, the Angled picture isn't the qualified position.
    moveGuard({ type: 'trace', protects: protects({ ...position, view: shownView }) })
  }
  /** The grown-up's deliberate Unlock: a fresh look at the fit, never tracing again by itself. */
  const unlock = () => {
    if (!childMode(guardNow.current)) return
    setDrag(null)
    setPaused(false)
    setRefused(null)
    moveGuard({ type: 'unlock' })
    // The fit is checked again, and a found page is looked for again (checkAgain). Hand, fade, view and size stay.
    away()
  }
  const pauseAgain = () => {
    // Cancel or Done is clearing the fit: the screen is about to go, and child mode would hold it here.
    if (leavingNow.current || clearingNow.current) return
    setDrag(null)
    setRefused(null)
    moveGuard({ type: 'backToPause' })
  }
  const cancel = () => {
    if (clearingNow.current || leavingNow.current) return
    setDrag(null)
    setRefused(null)
    leavingNow.current = true
    setLeaving('cancel')
    clear(discard, leaveOnce)
  }
  const finish = () => {
    if (clearingNow.current || leavingNow.current || childMode(guardNow.current) || gone()) return
    setDrag(null)
    setRefused(null)
    moveGuard({ type: 'leave' })
    leavingNow.current = true
    finishInterrupted.current = false
    setLeaving('snap')
    clear(discard, beginRelease)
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

  // Locked, the camera layout stays whatever happens to the camera, its permission or the fit's step.
  if (!cameraStep && !guarded && leaving !== 'snap') {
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
            footer={<Action label="Next" onPress={() => update({ ...draft, step: finds ? 'find' : 'mark' })} />}>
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
                <Action label="Draw on the screen instead" quiet onPress={() => {
                  moveGuard({ type: 'leave' })
                  router.push({ pathname: '/draw/[id]', params: fish })
                }} />
                {reviewing ? <Action label="Done" quiet onPress={finish} /> : null}
              </>
            )}>
            <View style={styles.art}><CameraArt width={artWidth} /></View>
            <Text>{camera.access === 'denied'
              ? 'Turn on Camera for TraceBuddy in Settings, then come back here.'
              : 'TraceBuddy uses the camera to show your paper while you trace. At the end you can take a photo. It stays on this device.'}</Text>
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
      <FitCamera view={view} origin={{ x: beside ? insets.left : 0, y: beside ? 0 : insets.top }} seen={leaving === 'snap' ? null : seen} standIn={standIn} draft={draft}
        outlines={outlines} flagged={flagged} drag={drag} nativeGuide={nativeFollow !== null} guideShown={continuous(run)} found={placement && nearFar ? { corners: placement.corners, ...nearFar } : null} upright={uprightOn ? { page: uprightRect, showing: status === 'showing' } : null} paused={frozen} topInset={topInset}
        onDrag={setDrag} onCorner={placeCorner} cover={hidesGuide(guard) ? <PauseCue view={view} fontScale={window.fontScale} topInset={topInset} /> : undefined}>
        {!standIn && (camera.cameraOn || release) ? (
          <PaperCamera
            native
            wanted={!release}
            releaseKey={release?.key ?? 0}
            expoRef={expoRef}
            nativeRef={nativeRef}
            onCamera={camera.onNativeCamera}
            onReleased={onReleased}
            onBlocked={failRelease}
            onCameraLost={() => {
              setDrag(null)
              if (childMode(guardNow.current)) return interrupt()
              // The paused picture is gone, and a live one can't take its place unasked: check the fit first.
              if (!frozen) return
              setPaused(false)
              away()
            }}
            onCameraReady={ignore}
            onMountError={camera.onMountError}
            sideFit={{
              holdFocus: !release && !finding && (draft.corners.length > 0 || drag !== null), loupe: nativeLoupe, upright: nativeUpright, frozen: !release && frozen, findPage: page.findPage,
              onCameraFrame: cameraFrame, onUprightState, onPageSighting: page.onPageSighting, follow: nativeFollow, onFollowState,
            }}
          />
        ) : null}
        {/* Behind the pause these would still reach VoiceOver. */}
        {!seen && !cameraFailed && !leaving && !hidesGuide(guard) ? <View style={styles.waiting}><Text style={styles.onCamera}>Starting the camera…</Text></View> : null}
        {status === 'waiting' && !hidesGuide(guard) ? <View style={styles.waiting}><Text style={styles.onCamera}>Getting the upright page ready…</Text></View> : null}
      </FitCamera>
      <View style={{ width: panel.width, height: panel.height }}>
        {guard === 'tracing' ? (
          <Panel title={tracingTitle(run, moving)} spoken={tracingSpoken(moving)} largeText={largeText} actionsFirst padding={padding}
            footer={(
              <>
                <Action label="Pause" onPress={() => moveGuard({ type: 'pause' })} />
                <LockBadge onUnlock={unlock} unlockLine={unlockLine} />
              </>
            )}>
            {blocked ? <Text>{guardBlocked}</Text> : null}
            <Text>{moving ? followTracingLine : guardTracingLine}</Text>
          </Panel>
        ) : guard === 'paused' ? (
          <Panel title={guardPausedTitle} spoken={pauseCue} largeText={largeText} actionsFirst padding={padding} footer={<LockBadge onUnlock={unlock} unlockLine={unlockLine} />}>
            {blocked ? <Text>{guardBlocked}</Text> : null}
            <Text>{guardPausedLine}</Text>
          </Panel>
        ) : leaving && ((fit.clearFailed && !clearing) || retryingLeave) ? (
          <Panel title="This fit wasn’t cleared" onBack={leaveOnce} largeText={largeText} padding={padding}
            footer={<Action label="Try again" disabled={clearing} onPress={() => {
              if (clearingNow.current || releaseKey.current !== 0) return
              setRetryingLeave(true)
              if (leaving === 'snap') finishInterrupted.current = false
              clear(fit.clearAgain, leaving === 'snap' ? beginRelease : leaveOnce)
            }} />}>
            <Text>Your phone couldn’t clear these corners. Tap Try again.</Text>
          </Panel>
        ) : leaving === 'snap' ? (
          <Panel title={release?.status === 'failed' ? 'The camera is still busy' : 'Getting the camera ready…'} onBack={leaveOnce} largeText={largeText} padding={padding}
            footer={release?.status === 'failed' ? <Action label="Try again" onPress={retryRelease} /> : undefined}>
            {release?.status === 'failed' ? <Text>Tap Try again, or tap Back.</Text> : null}
          </Panel>
        ) : cameraFailed ? (
          <Panel title="The camera didn’t start" onBack={back} largeText={largeText} padding={padding}
            footer={(
              <>
                <Action label="Try again" onPress={camera.retry} />
                {/* After Unlock the grown-up can always get out, even if the camera never comes back. */}
                {reviewing ? (
                  <>
                    {fromAbove}
                    <Action label="Done" quiet onPress={finish} />
                    <Action label="Cancel" quiet disabled={clearing} onPress={cancel} />
                  </>
                ) : null}
              </>
            )}>
            <Text>Close other camera apps and try again.{next > 0 ? ' Your corners are still here.' : ''}</Text>
          </Panel>
        ) : step === 'find' ? (
          <Panel title={pageCheckTitle} onBack={back} largeText={largeText} padding={padding}
            footer={(
              <>
                {finds ? <Action label="Use this page" disabled={!placement || !allTicked(ticked) || clearing} onPress={acceptPage} /> : null}
                <Action label="Mark the corners myself" quiet={finds} onPress={() => update(markByHand(draft, placement))} />
                {reviewing ? <Action label={backToPause} quiet disabled={clearing || Boolean(leaving)} onPress={pauseAgain} /> : null}
                {reviewing ? <Action label="Done" quiet disabled={clearing} onPress={finish} /> : null}
                <Action label="Cancel" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {uncleared}
            {deferred ? <Notice title="Finding the page isn’t ready here" line={deferralCopy[deferred]} />
              : sighted.kind === 'problem' ? <Notice {...pageProblemCopy[sighted.problem]} />
              : sighted.kind === 'looking' ? <Text>{pageLooking}</Text> : null}
            {placement ? (
              <>
                <Text>{pageFoundLine}</Text>
                <Tick label={tickLabels.size} checked={ticked.size} onChange={(value) => tick('size', value)} />
                <Tick label={tickLabels.tall} checked={ticked.tall} onChange={(value) => tick('tall', value)} />
                <Tick label={tickLabels.near} checked={ticked.near} onChange={(value) => tick('near', value)} />
                <Tick label={tickLabels.far} checked={ticked.far} onChange={(value) => tick('far', value)} />
                <Action label="Swap near and far" quiet onPress={swapPage} />
              </>
            ) : null}
            {finds ? <Text>If the paper isn’t Letter, or doesn’t stand tall, tap Mark the corners myself.</Text> : null}
            {finds && standIn ? <Text>This page is a drawing. The live page check needs the camera on an iPhone.</Text> : null}
          </Panel>
        ) : step === 'mark' ? (
          <Panel title={next < 4 ? `Mark corner ${next + 1}, ${cornerNames[next]}` : 'All four corners'} onBack={back} largeText={largeText} padding={padding}
            footer={(
              <>
                {good ? <Action label="Next" onPress={() => update({ ...draft, step: 'confirm' })} /> : null}
                <Action label="Undo" quiet disabled={next === 0} onPress={() => update(undoCorner(draft))} />
                {fit.returning || problem?.reason === 'turned' || (problem && next === 4) ? <Action label="Refit" quiet onPress={startRefit} /> : null}
                {reviewing ? <Action label={backToPause} quiet disabled={clearing || Boolean(leaving)} onPress={pauseAgain} /> : null}
                {reviewing ? <Action label="Done" quiet disabled={clearing} onPress={finish} /> : null}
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
                <Action label="Looks right" disabled={!good || !outlines || !pictureReady} onPress={startTracing} />
                <Action label="Refit" quiet onPress={startRefit} />
                {reviewing ? <Action label={backToPause} quiet disabled={clearing || Boolean(leaving)} onPress={pauseAgain} /> : null}
                {reviewing ? <Action label="Done" quiet disabled={clearing} onPress={finish} /> : null}
                <Action label="Cancel" quiet disabled={clearing} onPress={cancel} />
              </>
            )}>
            {unsaved}
            {notice ? <Notice {...notice} /> : null}
            <ArtStatus status={art.status} onRetry={() => setAttempt(attempt + 1)} />
            {viewChoice}
            <Text>
              {fit.returning ? 'If the paper or phone moved, tap Refit. ' : ''}
              {draft.source === 'found' ? 'You checked the page the app found. ' : ''}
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
                <Action label="Done" quiet disabled={clearing} onPress={finish} />
              </>
            )}>
            {unsaved}
            {notice ? <Notice {...notice} /> : null}
            <Text>The picture is standing still. Tap Continue to see the live page again. If the paper or phone moved, tap Refit.</Text>
            {fromAbove}
          </Panel>
        ) : (
          <Panel title={sideFitModeTitle[sideFitMode(draft, { current: false })]} onBack={back} largeText={largeText} actionsFirst padding={padding}
            footer={(
              <>
                <Action label="Pause" disabled={!pictureReady || clearing} onPress={() => setPaused(true)} />
                <Action label="Refit" quiet onPress={askRefit} />
                <Action label="Done" quiet disabled={clearing} onPress={finish} />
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
