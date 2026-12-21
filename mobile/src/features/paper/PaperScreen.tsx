import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AccessibilityInfo, AppState, BackHandler, Image, Platform, StyleSheet, useWindowDimensions, View } from 'react-native'
import type { CameraView } from 'expo-camera'
import * as Haptics from 'expo-haptics'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { router, useNavigation } from 'expo-router'
import { usePreventRemove } from 'expo-router/build/react-navigation/core'
import { StatusBar } from 'expo-status-bar'
import Animated, { useSharedValue } from 'react-native-reanimated'
import { captureRef } from 'react-native-view-shot'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { canAuthorizeCameraRelease, hasTraceBuddyCamera, isTraceBuddyARSupported } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import type { TraceBuddyCameraHandle } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { devKitEnabled, sideFitEnabled } from '../../devKit'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { discardPaperShot, savePaperKeepsake } from '../../data/paperKeepsake'
import type { PaperShot } from '../../data/paperKeepsake'
import { parentSetupSeenKey } from '../../data/storageKeys'
import { parentSetupSeenValue, parseParentSetupSeen } from '../../data/localSettings'
import { readLocalSetting, writeLocalSetting } from '../../data/nativeStorage'
import { usePictureLine } from '../../data/usePictureLine'
import { Button } from '../../ui/Button'
import { DotsThreeIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { BottomCard } from './BottomCard'
import { Celebration } from './Celebration'
import { FadeSlider } from './FadeSlider'
import { GuideLayer, GuideTouchLayer } from './GuideLayer'
import { LockBadge } from './LockBadge'
import { MoreContent } from './MoreSheet'
import { BottomBar, Pill, TopBar } from './PaperControls'
import { clampCenterOffset, fitArt, fitPage, paperTopBarVisibility, screenOrientation, sheetCover } from './paperModel'
import type { ScreenOrientation } from './paperModel'
import { cameraFreeOptions, canStickToPaper } from './paperNavigation'
import { paperStore, usePaperOptions } from './paperStore'
import type { PaperRequest } from './paperStore'
import { paperTheme } from './paperTheme'
import { PaperCamera } from './PaperCamera'
import { CameraBusyCard, CameraSwitchingCard, PermissionCard } from './PermissionCard'
import { resolvePaperPicture } from './paperPicture'
import type { PaperParams, PaperPicture } from './paperPicture'
import { SnapAim, SnapReview } from './SnapPhoto'
import { captureShot, createSnapShots, keepReviewedShot } from './snapShots'
import { TableStandIn } from './TableStandIn'
import { TipsCard } from './TipsCard'
import { useCameraAccess } from './useCameraAccess'
import { useChildModeGuard } from './useChildModeGuard'
import { usePhotoLease } from './usePhotoLease'
import { useRememberedSetup } from './useRememberedSetup'
import { useSceneLift } from './useSceneLift'
import { useSnapRetirement } from './useSnapRetirement'
import { readPose, syncRenderScale, useSyncedValue } from './syncedValue'
import { useStickHandoff } from './useStickHandoff'

const keepAwakeTag = 'tracebuddy-paper'
const barHeight = paperTheme.size.lockButton + theme.space.xxl + theme.space.xl
const uncertainPhotoNotice = 'Your photo may already be in My drawings.'

/** Snap your drawing: aiming with the live camera, then the photo just taken. */
type Snap = { step: 'aim' } | { step: 'review'; shot: PaperShot }
type KeepNotice = { text: string; surface: 'pending' | 'preview' | 'recovery' }

function imageSize(uri: string) {
  return new Promise<{ width: number; height: number }>((resolve, reject) => Image.getSize(uri, (width, height) => resolve({ width, height }), reject))
}

export function PaperScreen({ params }: { params: PaperParams }) {
  const picture = useMemo(() => resolvePaperPicture(params, currentDrawingImageUri), [params])
  if (!picture) return <MissingPicture />
  return <PaperSession key={picture.key} picture={picture} params={params} />
}

function MissingPicture() {
  return (
    <View style={styles.missing}>
      <Text variant="heading" style={styles.centerText}>This picture isn’t here anymore.</Text>
      <Button label="Pick a picture" target="adult" onPress={() => router.dismissTo('/')} />
    </View>
  )
}

function PaperSession({ picture, params }: { picture: PaperPicture; params: PaperParams }) {
  const line = usePictureLine(picture.picture)
  const insets = useSafeAreaInsets()
  const window = useWindowDimensions()
  const reduceMotion = useReduceMotion()
  const options = usePaperOptions()
  const cameraRef = useRef<CameraView>(null)
  const nativeCameraRef = useRef<TraceBuddyCameraHandle>(null)
  // iOS: the native camera, owned with Stick to paper by one coordinator. Elsewhere expo-camera.
  const [nativeCamera] = useState(() => Platform.OS === 'ios' && hasTraceBuddyCamera())
  const camera = useCameraAccess(nativeCamera ? undefined : cameraRef)
  const { restart: restartCamera } = camera
  const navigation = useNavigation()
  const [arSupported] = useState(() => Platform.OS === 'ios' && isTraceBuddyARSupported())
  // This screen's identity for the app-wide child-mode flag.
  const [owner] = useState(() => ({}))
  const [locked, setLocked] = useState(false)
  const [tips, setTips] = useState(false)
  const [done, setDone] = useState(false)
  const fromSideFit = sideFitEnabled && params.finishSnap === 'side'
  const [sideSnap, setSideSnap] = useState(fromSideFit)
  const sideSnapOpen = useRef(sideSnap)
  const [snap, setSnap] = useState<Snap | null>(() => sideSnap ? { step: 'aim' } : null)
  const [snapBusy, setSnapBusy] = useState(false)
  const [keepNotice, setKeepNotice] = useState<KeepNotice>()
  // The photo whose Keep it failed: it stays in review with Try again. A new photo never shows that error.
  const [keepFailed, setKeepFailed] = useState<string | null>(null)
  // A photo was kept this visit, and the well-done card has been shown once already.
  const [kept, setKept] = useState(false)
  const [celebrated, setCelebrated] = useState(false)
  const standInRef = useRef<View>(null)
  // Temporary photo files and capture attempts (see snapShots.ts). A capture or save is running: set
  // synchronously, so a second tap can't start another.
  const [shots] = useState(() => createSnapShots((uri) => { void discardPaperShot({ uri }) }))
  const snapWork = useRef<'capture' | 'keep' | null>(null)
  const [hint, setHint] = useState(true)
  const [toast, setToast] = useState<string | null>(null)
  // More as a bottom card. Any turn of the device closes it for good (it doesn't come back on turning back).
  const [moreCard, setMoreCard] = useState(false)
  const [moreTurn, setMoreTurn] = useState<ScreenOrientation | null>(null)

  const x = useSyncedValue(0)
  const y = useSyncedValue(0)
  const scale = useSyncedValue(1)
  const rotation = useSyncedValue(0)
  const opacity = useSyncedValue(paperTheme.fade.initial)
  const renderScale = useSharedValue(1)
  const gestureActive = useSharedValue(0)
  // JS code reads and writes the guide through `guide`; `values` are the same shared values, for worklets only.
  const guide = useMemo(() => ({ x, y, scale, rotation, opacity }), [opacity, rotation, scale, x, y])
  const values = useMemo(() => ({ x: x.shared, y: y.shared, scale: scale.shared, rotation: rotation.shared, opacity: opacity.shared }), [opacity, rotation, scale, x, y])

  // Layout: the page sits in the space between the top buttons and the bottom bar.
  const orientation = screenOrientation(window)
  const stage = useMemo(() => ({ width: window.width, height: window.height }), [window.width, window.height])
  const topLimit = insets.top + theme.space.md + paperTheme.size.topButton
  const bottomLimit = window.height - insets.bottom - barHeight
  const center = useMemo(() => ({ x: window.width / 2, y: (topLimit + bottomLimit) / 2 }), [bottomLimit, topLimit, window.width])
  // 1.x setups had no page orientation, so they convert against the tall page.
  const pageRoom = bottomLimit - topLimit
  const geometry = useMemo(() => ({ stage, rest: center, artWidth: fitArt(fitPage(stage, 'portrait', pageRoom)).width }), [center, pageRoom, stage])
  const setup = useRememberedSetup(orientation, guide, geometry, locked)
  const page = useMemo(() => fitPage(stage, setup.page, pageRoom), [pageRoom, setup.page, stage])
  useEffect(() => { syncRenderScale(renderScale, values.scale) }, [renderScale, setup.layoutKey, values])

  // Keep a photo's file while it is being traced, taking over the Picture sheet's hand-off.
  const photoUri = picture.kind === 'photo' ? picture.picture.uploadedImage?.uri : undefined
  usePhotoLease(photoUri)
  // Losing camera permission, or the camera failing (its recovery card shows and the preview is gone), ends a
  // pending switch and refuses new ones, including a stale request from More; the camera stopping for the
  // switch doesn't. The recovery card's Try again then restarts only the ordinary preview.
  const stick = useStickHandoff(params, photoUri, restartCamera, camera.granted && !camera.access)
  const { handedOff } = stick

  // The guide is hidden while snapping, so the photo is just the child's drawing.
  const showGuide = camera.cameraOn && !handedOff && setup.hydrated && !snap
  const controls = showGuide && line.status === 'ready' && !locked && !done
  // Child mode keeps the locked alignment through a turn of the device, and hides it until the device turns back.
  const turnedAway = locked && !setup.hydrated

  // Stick to paper needs the native camera's stop confirmation, and a native token for it, before AR may open.
  const [releaseAuthority] = useState(() => nativeCamera && canAuthorizeCameraRelease())
  useEffect(() => paperStore.startPicture({ canUseLightLines: picture.kind === 'drawing', stickAvailable: canStickToPaper && arSupported && releaseAuthority }), [arSupported, picture.kind, releaseAuthority])

  useEffect(() => {
    void activateKeepAwakeAsync(keepAwakeTag).catch(() => undefined)
    return () => { void deactivateKeepAwake(keepAwakeTag).catch(() => undefined) }
  }, [])

  const setChildMode = useChildModeGuard(owner, locked, useCallback(() => setToast('Hold the lock to unlock first'), []))

  // First time only, once the camera can show the paper.
  useEffect(() => {
    if (!camera.cameraOn) return undefined
    let active = true
    void readLocalSetting(parentSetupSeenKey).then((raw) => { if (active && !parseParentSetupSeen(raw)) setTips(true) }).catch(() => undefined)
    return () => { active = false }
  }, [camera.cameraOn])

  useEffect(() => {
    if (!hint) return undefined
    const hide = setTimeout(() => setHint(false), paperTheme.timing.hintMs)
    return () => clearTimeout(hide)
  }, [hint])

  useEffect(() => {
    if (!toast) return undefined
    const hide = setTimeout(() => setToast(null), paperTheme.timing.toastMs)
    return () => clearTimeout(hide)
  }, [toast])

  // Present an interrupted Keep when the family can see it. Only the recovery card present at that
  // point can show the notice. Returning from that card can move it to the preview without repeating it.
  const cameraAccess = camera.access
  if (keepNotice?.surface === 'recovery' && !cameraAccess) {
    setKeepNotice({ ...keepNotice, surface: 'preview' })
  } else if (keepNotice?.surface === 'preview' && cameraAccess) {
    setKeepNotice(undefined)
  }
  useEffect(() => {
    if (keepNotice?.surface !== 'pending') return undefined

    const present = () => {
      if (AppState.currentState !== 'active' || !navigation.isFocused()) return
      const surface = cameraAccess && keepNotice.text === uncertainPhotoNotice ? 'recovery' : 'preview'
      setKeepNotice((current) => current === keepNotice ? { ...current, surface } : current)
    }
    present()
    const app = AppState.addEventListener('change', present)
    const focus = navigation.addListener('focus', present)
    return () => { app.remove(); focus() }
  }, [cameraAccess, keepNotice, navigation])

  const presentedKeepNotice = keepNotice?.surface !== 'pending' ? keepNotice?.text : undefined
  useEffect(() => {
    if (!presentedKeepNotice) return undefined
    AccessibilityInfo.announceForAccessibility(presentedKeepNotice)
    const hide = setTimeout(() => setKeepNotice(undefined), paperTheme.timing.keepNoticeMs)
    return () => clearTimeout(hide)
  }, [presentedKeepNotice])

  useEffect(() => {
    if (!fromSideFit) return undefined
    return navigation.addListener('blur', () => setKeepNotice(undefined))
  }, [fromSideFit, navigation])

  const closeTips = useCallback(() => {
    setTips(false)
    void writeLocalSetting(parentSetupSeenKey, () => parentSetupSeenValue, () => true).catch(() => undefined)
  }, [])

  const { persist, recenter, beginEdit, finishEdit } = setup
  const { start: startStick } = stick
  const onRequest = useCallback((request: PaperRequest) => {
    if (request === 'tips') setTips(true)
    if (request === 'center') recenter()
    if (request === 'stick') startStick()
  }, [recenter, startStick])

  // A gesture in progress is an unsaved edit: a flush now (background, exit, turn) must save it.
  const onGestureStart = useCallback(() => {
    setHint(false)
    return beginEdit()
  }, [beginEdit])

  // Keep More docked on iPad and landscape phones. Include the phone's safe area in the 40% cap.
  const isPad = Platform.OS === 'ios' && Platform.isPad
  const cardSheets = isPad || (Platform.OS === 'ios' && orientation === 'landscape')
  const openMore = useCallback(() => {
    if (!cardSheets) {
      router.push('/paper/more')
      return
    }
    paperStore.set({ sheetOpen: true })
    setMoreCard(true)
  }, [cardSheets])
  const closeMore = useCallback(() => {
    paperStore.set({ sheetOpen: false, sheetTop: null })
    setMoreCard(false)
  }, [])
  if (moreTurn !== orientation) {
    setMoreTurn(orientation)
    if (moreCard) setMoreCard(false)
  }
  const moreCardOpen = moreCard

  // Turning the device with More open closes it: the sheet or card that fit the old orientation doesn't fit
  // the new one, and the guide must not end up under it. More opens again in the right form.
  const moreOrientation = useRef(orientation)
  useEffect(() => {
    if (moreOrientation.current === orientation) return
    moreOrientation.current = orientation
    if (!paperStore.get().sheetOpen) return
    paperStore.set({ sheetOpen: false, sheetTop: null })
    if (navigation.isFocused()) return
    // The native sheet is the focused route over this screen: dismiss it.
    if (router.canGoBack()) router.back()
  }, [navigation, orientation])
  const cardBottom = insets.bottom + theme.space.sm
  const onMoreHeight = useCallback((height: number) => paperStore.set({ sheetTop: stage.height - cardBottom - height }), [cardBottom, stage.height])

  useEffect(() => paperStore.connect({
    nudge: (dx, dy) => {
      if (locked) return
      const now = readPose(guide)
      const next = clampCenterOffset({ x: now.x + dx, y: now.y + dy }, center, stage)
      guide.x.write(next.x)
      guide.y.write(next.y)
      persist()
    },
    request: onRequest,
  }), [center, guide, locked, onRequest, persist, stage])

  const { style: sceneStyle, lift: sceneLift } = useSceneLift({
    open: options.sheetOpen,
    cover: sheetCover(stage.height, options.sheetTop),
    values,
    gestureActive,
    rest: center,
    page,
    stage,
    topLimit,
    reduceMotion,
  })

  const lock = useCallback(() => {
    setKeepNotice(undefined)
    // Child mode starts only over a camera that is showing the paper (or the Simulator's stand-in).
    if (!camera.cameraReady) {
      setToast('Wait for the camera, then lock')
      return
    }
    // Arm child mode here, in the same handler, before the locked UI renders: the flag (navigation is refused
    // from now on) and the swipe-back settings go in the same commit as the lock.
    setChildMode(true)
    paperStore.set({ sheetOpen: false, sheetTop: null })
    setMoreCard(false)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined)
    setHint(false)
    setLocked(true)
    setToast('Locked. Time to trace!')
  }, [camera.cameraReady, setChildMode])

  // Dev kit only: shortly after Lock, `fault=camera` makes the camera fail, `fault=leave` tries to navigate back
  // and `fault=push` pushes another screen over it, to check child mode stays sealed.
  const fault = devKitEnabled ? params.fault : undefined
  const { onMountError } = camera
  useEffect(() => {
    if (!fault || !locked) return undefined
    const fail = setTimeout(() => {
      if (fault === 'camera') onMountError()
      if (fault === 'leave') router.back()
      if (fault === 'push') router.push('/dev/kit')
    }, paperTheme.timing.toastMs)
    return () => clearTimeout(fail)
  }, [fault, locked, onMountError])

  const unlock = useCallback(() => {
    setChildMode(false)
    setLocked(false)
    setToast('Unlocked')
  }, [setChildMode])

  const finishCelebration = useCallback((next: () => void) => {
    setDone(false)
    setCelebrated(false)
    setKept(false)
    next()
  }, [])

  // A photo that wasn't kept is deleted from the cache when it's retaken or the screen closes.
  const dropShot = useCallback(() => shots.drop(), [shots])
  useEffect(() => () => shots.close(), [shots])

  const leaveSnap = useCallback(() => {
    if (sideSnap && !sideSnapOpen.current) return
    sideSnapOpen.current = false
    setSideSnap(false)
    shots.invalidate()
    dropShot()
    if (!sideSnap) setCelebrated(true)
    setSnap(null)
  }, [dropShot, shots, sideSnap])

  const reviewCanClose = useCallback(() => snapWork.current !== 'keep' && !shots.hasUnconfirmedKeep(), [shots])
  const keepUnconfirmed = sideSnap && shots.hasUnconfirmedKeep()
  const preventSnapRemoval = sideSnap && !camera.access && snap?.step === 'review' && (snapBusy || keepUnconfirmed)
  usePreventRemove(preventSnapRemoval, () => undefined)
  const skipSnap = useCallback(() => {
    if (!sideSnap || reviewCanClose()) leaveSnap()
  }, [leaveSnap, reviewCanClose, sideSnap])

  // Only an interruption can retire an unsettled side-fit Keep. Keep its notice available on return, including
  // on the camera recovery card, because the library may have published the photo before the interruption.
  const cameraLost = !camera.cameraReady || Boolean(camera.access)
  const retireSnap = useCallback(() => {
    if (sideSnapOpen.current && !reviewCanClose()) {
      setKeepNotice({ text: uncertainPhotoNotice, surface: 'pending' })
      return leaveSnap()
    }
    shots.invalidate()
    dropShot()
    setSnap((current) => (current?.step === 'review' ? { step: 'aim' } : current))
  }, [dropShot, leaveSnap, reviewCanClose, shots])
  useSnapRetirement(retireSnap, cameraLost)

  const retake = useCallback(() => {
    if (sideSnap && !sideSnapOpen.current) return
    shots.invalidate()
    dropShot()
    setKeepFailed(null)
    setSnap({ step: 'aim' })
  }, [dropShot, shots, sideSnap])

  // A swipe, Close on the permission card or a route removal retires this optional photo before the exit animation.
  useEffect(() => {
    if (!sideSnap) return undefined
    return navigation.addListener('beforeRemove', (event) => {
      if (sideSnapOpen.current && !reviewCanClose()) event.preventDefault()
      else leaveSnap()
    })
  }, [leaveSnap, navigation, reviewCanClose, sideSnap])

  // Android Back steps out of snapping instead of leaving On paper, like a picker in Draw.
  useEffect(() => {
    if (!snap) return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (snap.step === 'review' && (sideSnap ? reviewCanClose() : !snapBusy)) {
        retake()
      } else if (snap.step === 'aim') skipSnap()
      return true
    })
    return () => subscription.remove()
  }, [retake, reviewCanClose, sideSnap, skipSnap, snap, snapBusy])

  const shoot = useCallback(async () => {
    if (snapWork.current || !camera.cameraReady || !shots.isOpen()) return
    if (sideSnap && (!sideSnapOpen.current || shots.pending() !== null)) return
    snapWork.current = 'capture'
    setSnapBusy(true)
    // The Simulator has no camera: the photo is of the table stand-in, so the whole flow can be tried.
    const take = camera.camera === 'none'
      ? async () => ({ uri: await captureRef(standInRef, { format: 'jpg', quality: 0.9, result: 'tmpfile' }) })
      : async () => (nativeCamera ? nativeCameraRef.current?.takePhoto(0.85) : cameraRef.current?.takePictureAsync({ quality: 0.85, exif: false }))
    try {
      const outcome = await captureShot(shots, take, imageSize)
      if (outcome.kind === 'review' && shots.isReviewing(outcome.shot.uri)) setSnap({ step: 'review', shot: outcome.shot })
      if (outcome.kind === 'failed' && (!sideSnap || sideSnapOpen.current)) setToast('That photo didn’t work. Try again.')
    } finally {
      snapWork.current = null
      if (shots.isOpen()) setSnapBusy(false)
    }
  }, [camera.camera, camera.cameraReady, nativeCamera, shots, sideSnap])

  const keepShot = useCallback(async (shot: PaperShot) => {
    if (snapWork.current || (!sideSnap && line.status !== 'ready')) return
    const checkingEarlierKeep = sideSnap && shots.hasUnconfirmedKeep()
    snapWork.current = 'keep'
    setKeepFailed(null)
    setSnapBusy(true)
    try {
      // The Keep is canceled by anything that retires this review; the library checks that where it publishes.
      // The completed trace already has its subject. Keep can still save its raw photo if the guide can't reload.
      const guideSvg = line.status === 'ready' ? line.xml : ''
      const outcome = await keepReviewedShot(shots, shot, (isCurrent, earlier) =>
        savePaperKeepsake(picture.picture, guideSvg, shot, isCurrent, earlier))
      // Only the review this Keep came from may react. Closed or retired meanwhile (the family may be aiming again,
      // or back to tracing): no feedback, and a drawing that was published stays in My drawings.
      if (!shots.isReviewing(shot.uri)) return
      if (outcome.kind === 'kept' && outcome.reviewing) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined)
        if (checkingEarlierKeep) setKeepNotice({ text: 'This photo is in My drawings.', surface: 'pending' })
        if (!sideSnap) setKept(true)
        leaveSnap()
      } else if (outcome.kind === 'failed' || (outcome.kind === 'unconfirmed' && outcome.reviewing)) {
        // On the side finish, an unconfirmed Keep offers only Try again to check the same attempt.
        setKeepFailed(shot.uri)
      }
    } finally {
      snapWork.current = null
      if (shots.isOpen()) setSnapBusy(false)
    }
  }, [leaveSnap, line, picture.picture, shots, sideSnap])

  const sides = { left: insets.left + theme.space.lg, right: insets.right + theme.space.lg }
  const faderHeight = Math.min(paperTheme.size.fader.maxHeight, window.height * paperTheme.size.fader.heightFraction)
  const cameraShown = camera.cameraOn && !handedOff
  const guideShown = showGuide && !turnedAway && line.status === 'ready'
  const topBar = paperTopBarVisibility({
    locked,
    done,
    snapStep: snap?.step ?? null,
    cameraOn: camera.cameraOn || sideSnap,
    hasCameraAccessPrompt: Boolean(camera.access),
    handedOff,
    controls,
  })
  const cameraFree = camera.access ? cameraFreeOptions(navigation, params, picture.picture, photoUri) : undefined

  return (
    <View style={styles.screen} accessibilityViewIsModal>
      <StatusBar style="light" hidden={locked} animated />
      <Animated.View style={[StyleSheet.absoluteFill, sceneStyle]}>
        {cameraShown && camera.camera === 'none' ? (
          <View ref={standInRef} collapsable={false} pointerEvents="none" style={StyleSheet.absoluteFill}>
            <TableStandIn stage={stage} page={page} center={center} />
          </View>
        ) : null}
        {/* The native camera stays mounted while handed off, to confirm that its session stopped. */}
        {(nativeCamera ? camera.cameraOn : cameraShown) && camera.camera !== 'none' ? (
          <PaperCamera
            native={nativeCamera}
            wanted={!handedOff}
            releaseKey={stick.releaseKey}
            expoRef={cameraRef}
            nativeRef={nativeCameraRef}
            onCamera={camera.onNativeCamera}
            onReleased={stick.released}
            onBlocked={stick.blocked}
            onCameraLost={retireSnap}
            onCameraReady={camera.onCameraReady}
            onMountError={camera.onMountError}
          />
        ) : null}
        {guideShown ? (
          <GuideLayer
            picture={picture}
            guideSvg={line.xml}
            values={values}
            renderScale={renderScale}
            page={page}
            center={center}
            locked={locked}
            lightLines={options.lightLines && picture.kind === 'drawing'}
            mirror={options.mirror}
            reduceMotion={reduceMotion}
          />
        ) : null}
      </Animated.View>
      {guideShown ? (
        <GuideTouchLayer
          pictureName={picture.name}
          values={values}
          guide={guide}
          renderScale={renderScale}
          page={page}
          center={center}
          stage={stage}
          locked={locked}
          gestureActive={gestureActive}
          lift={sceneLift}
          sceneStyle={sceneStyle}
          onGestureStart={onGestureStart}
          onGestureEnd={finishEdit}
          onAdjust={persist}
        />
      ) : null}

      {/* Nothing that leads away is on screen in child mode, even if the camera stops. */}
      {topBar.visible ? (
        <TopBar
          top={insets.top + theme.space.sm}
          {...sides}
          onClose={() => router.back()}
          action={topBar.showMore ? { glyph: DotsThreeIcon, label: 'More options', onPress: openMore } : undefined}
        />
      ) : null}
      {showGuide && line.status !== 'ready' ? <Pill text={line.status === 'loading' ? 'Getting your picture ready…' : 'This picture couldn’t open.'}
        announce style={[styles.absolute, { top: topLimit + theme.space.sm }]} /> : null}
      {controls && hint ? <Pill text="Pinch to resize · twist to turn" style={[styles.absolute, { top: topLimit + theme.space.sm }]} /> : null}
      {turnedAway ? <Pill text="Turn the device back to keep tracing" announce style={[styles.absolute, { top: insets.top + theme.space.xl }]} /> : null}
      {setup.loadFailed && !locked && !done && !snap && !handedOff ? <Pill text="Couldn’t open your saved setup. Trying again…" announce style={[styles.absolute, { top: topLimit + theme.space.sm }]} /> : null}
      {locked && !camera.cameraOn ? <Pill text="The camera stopped. Ask a grown-up to unlock." announce style={[styles.absolute, { top: insets.top + theme.space.xl }]} /> : null}
      {controls ? (
        <FadeSlider
          opacity={opacity}
          fadeSync={setup.fadeSync}
          onChangeStart={beginEdit}
          onChangeEnd={finishEdit}
          onStep={persist}
          style={[styles.absolute, { right: insets.right + theme.space.md, top: center.y - faderHeight / 2, height: faderHeight }]}
        />
      ) : null}
      {controls ? (
        <BottomBar
          bottom={insets.bottom + theme.space.md}
          {...sides}
          page={setup.page}
          lockDimmed={!camera.cameraReady}
          onPage={() => {
            setup.changePage(setup.page === 'portrait' ? 'landscape' : 'portrait')
            setToast(setup.page === 'portrait' ? 'Wide page' : 'Tall page')
          }}
          onLock={lock}
          onDone={() => { setKeepNotice(undefined); setDone(true) }}
        />
      ) : null}

      {toast ? <Pill text={toast} announce style={[styles.absolute, { bottom: insets.bottom + barHeight }]} /> : null}
      {keepNotice?.surface === 'preview' && !toast && !camera.access && !done && !snap && !locked ? (
        <Pill text={keepNotice.text} style={[styles.absolute, { bottom: insets.bottom + barHeight }]} />
      ) : null}
      {locked ? <LockBadge onUnlock={unlock} style={[styles.absolute, { right: insets.right + theme.space.lg, bottom: insets.bottom + theme.space.lg }]} /> : null}

      {!locked && camera.access ? (
        <PermissionCard
          access={camera.access}
          reduceMotion={reduceMotion}
          onAllow={camera.retry}
          onOpenSettings={camera.openSettings}
          keepNotice={keepNotice?.surface === 'recovery' ? keepNotice.text : undefined}
          cameraFree={sideSnap && cameraFree ? {
            ...cameraFree,
            onDraw: () => { leaveSnap(); cameraFree.onDraw() },
            onSteps: () => { leaveSnap(); cameraFree.onSteps() },
          } : cameraFree}
        />
      ) : null}
      {/* Permission choices come first: nothing below covers them. */}
      {stick.stuck && !camera.access && !locked ? <CameraBusyCard reduceMotion={reduceMotion} onRetry={stick.retry} onBack={stick.cancel} /> : null}
      {handedOff && !stick.stuck && !camera.access && !locked ? <CameraSwitchingCard reduceMotion={reduceMotion} onBack={stick.cancel} /> : null}
      {moreCardOpen && controls ? (
        <BottomCard reduceMotion={reduceMotion} onDismiss={closeMore} onHeight={onMoreHeight}
          maxHeight={isPad ? undefined : Math.max(0, stage.height * paperTheme.moreSheetDetent - cardBottom)} accessibilityLabel="More options">
          <MoreContent onClose={closeMore} />
        </BottomCard>
      ) : null}
      {tips && controls && !moreCardOpen ? <TipsCard reduceMotion={reduceMotion} onClose={closeTips} /> : null}
      {done && !snap && !camera.access ? (
        <Celebration
          picture={picture}
          reduceMotion={reduceMotion}
          kept={kept}
          returning={celebrated}
          onSnap={() => { setKeepNotice(undefined); setSnap({ step: 'aim' }) }}
          onKeepTracing={() => finishCelebration(() => undefined)}
          onNewPicture={() => finishCelebration(() => router.dismissTo('/'))}
        />
      ) : null}
      {snap?.step === 'aim' && (camera.cameraOn || sideSnap) && !camera.access ? (
        <SnapAim page={page} center={center} ready={camera.cameraReady} busy={snapBusy}
          onShoot={() => void shoot()} onBack={skipSnap} onSkip={sideSnap ? skipSnap : undefined} />
      ) : null}
      {snap?.step === 'review' && !camera.access ? (
        <SnapReview shot={snap.shot} saving={snapBusy} keepFailed={keepFailed === snap.shot.uri}
          keepUnconfirmed={keepUnconfirmed}
          onRetake={() => { if (!sideSnap || reviewCanClose()) retake() }}
          onKeep={() => void keepShot(snap.shot)}
          onSkip={sideSnap ? skipSnap : undefined} />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: paperTheme.colors.backdrop, overflow: 'hidden' },
  missing: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, padding: theme.space.xl, backgroundColor: theme.colors.background },
  centerText: { textAlign: 'center' },
  absolute: { position: 'absolute' },
})
