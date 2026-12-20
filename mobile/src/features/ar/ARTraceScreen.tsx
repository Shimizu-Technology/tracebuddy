import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { StatusBar } from 'expo-status-bar'
import { SvgXml } from 'react-native-svg'
import { captureRef, releaseCapture } from 'react-native-view-shot'

import type { Drawing } from '@tracebuddy/shared'
import TraceBuddyARView from '../../../modules/tracebuddy-ar/src/TraceBuddyARView'
import type { TraceBuddyARViewProps } from '../../../modules/tracebuddy-ar/src/TraceBuddyAR.types'
import { holdsARPlacement, isTraceBuddyARSupported } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { nativeWorksheetTransfer } from '../transfers/nativeWorksheetTransfer'
import { transferHold, useNativeTransfer } from '../transfers/useNativeTransfer'
import { nextARViewKey } from '../paper/useStickPlacement'
import {
  answersARPlaceRequest,
  arDisplayCopy,
  arPagePresets,
  arStatusDetail,
  canEnterARChildMode,
  canLockARPlacement,
  clampARValue,
  deriveARDisplayState,
  initialARNativeState,
  isCurrentAREvent,
  currentARGuide,
  arGuideGenerationKey,
  nextARPlaceRequest,
  noARPlaceRequest,
  normalizeARNativeState,
} from './arTraceState'
import { prepareARGuide } from './arGuideCapture'
import type { ARGuideCapture, ARNativeState, ARPagePreset, ARPlaceRequest, ARPlacementMode } from './arTraceState'

type UploadedGuide = { uri: string; name: string }

type Props = {
  insetsTop: number
  insetsBottom: number
  pictureName: string
  pictureTheme: string
  selectedDrawing: Drawing
  uploadedImage: UploadedGuide | null
  permissionGranted: boolean
  canAskPermissionAgain: boolean
  requestPermission: () => Promise<unknown>
  onPicker: () => void
  onCameraFallback: () => void
  onScreenPractice: () => void
}

const markerSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" width="50mm" height="50mm" style="display:block"><rect width="800" height="800" fill="#fff"/><rect x="28" y="28" width="744" height="744" rx="42" fill="#18243a"/><rect x="76" y="76" width="648" height="648" rx="22" fill="#fff"/><path d="M76 76h238v76H152v162H76Z" fill="#ff795d"/><path d="M724 76v238h-76V152H486V76Z" fill="#56ccf2"/><path d="M724 724H486v-76h162V486h76Z" fill="#f2c94c"/><path d="M76 724V486h76v162h162v76Z" fill="#62c98c"/><circle cx="250" cy="258" r="86" fill="#18243a"/><circle cx="250" cy="258" r="42" fill="#fff"/><path d="m447 174 116 67-43 74-116-67Z" fill="#18243a"/><path d="m433 369 160 18-9 78-160-18Z" fill="#ff795d"/><path d="M210 430h108v174H210Z" fill="#56ccf2"/><path d="m388 518 86-86 86 86-86 86Z" fill="#18243a"/><circle cx="474" cy="518" r="30" fill="#f2c94c"/><path d="M133 353h70v35h-70ZM598 338h69v34h-69ZM331 123h39v67h-39ZM342 604h43v73h-43Z" fill="#18243a"/></svg>`

function waitForTwoFrames() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

function ARControlButton({ label, onPress, disabled = false, selected = false }: { label: string; onPress: () => void; disabled?: boolean; selected?: boolean }) {
  return (
    <Pressable
      style={[styles.controlButton, selected && styles.controlButtonSelected, disabled && styles.buttonDisabled]}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      accessibilityLabel={label}
    >
      <Text style={[styles.controlButtonText, selected && styles.controlButtonTextSelected]}>{label}</Text>
    </Pressable>
  )
}

function GuideTexture({
  captureTarget,
  pagePreset,
  selectedDrawing,
  uploadedImage,
  onReady,
  onError,
}: {
  captureTarget: RefObject<View | null>
  pagePreset: ARPagePreset
  selectedDrawing: Drawing
  uploadedImage: UploadedGuide | null
  onReady: () => void
  onError: () => void
}) {
  const page = arPagePresets[pagePreset]
  const width = 720
  const height = Math.round(width * page.heightMeters / page.widthMeters)
  return (
    <View pointerEvents="none" style={styles.captureStage}>
      <View ref={captureTarget} collapsable={false} style={[styles.capturePage, { width, height }]} onLayout={uploadedImage ? undefined : onReady}>
        <View style={styles.captureGuide}>
          {uploadedImage ? (
            <Image
              key={`${uploadedImage.uri}:${pagePreset}`}
              source={{ uri: uploadedImage.uri }}
              resizeMode="contain"
              style={styles.captureImage}
              onLoad={onReady}
              onError={onError}
            />
          ) : (
            <SvgXml xml={selectedDrawing.svg} width="100%" height="100%" />
          )}
        </View>
      </View>
    </View>
  )
}

/** One mounted AR view with its own key, so every Lock tap names the view (and session) it was made on (#94). */
function DevKitARView({ onView, ...props }: TraceBuddyARViewProps & { onView: (key: number) => void }) {
  const [viewKey] = useState(nextARViewKey)
  useLayoutEffect(() => { onView(viewKey) }, [onView, viewKey])
  return <TraceBuddyARView {...props} viewKey={viewKey} />
}

export default function ARTraceScreen(props: Props) {
  // A different drawing starts a new capture/native generation, even if the
  // parent changes A → B → A before an earlier capture has completed.
  const drawingKey = JSON.stringify([props.selectedDrawing.id, props.selectedDrawing.svg, props.uploadedImage?.uri])
  return <ARTraceSession key={drawingKey} {...props} />
}

function ARTraceSession(props: Props) {
  const {
    insetsTop,
    insetsBottom,
    pictureName,
    pictureTheme,
    selectedDrawing,
    uploadedImage,
    permissionGranted,
    canAskPermissionAgain,
    requestPermission,
    onPicker,
    onCameraFallback,
    onScreenPractice,
  } = props
  const [setupChecks, setSetupChecks] = useState({ stable: false, page: false, light: false })
  const [setupComplete, setSetupComplete] = useState(false)
  const [supported] = useState(() => Platform.OS === 'ios' && isTraceBuddyARSupported())
  const [nativeState, setNativeState] = useState<ARNativeState>(initialARNativeState)
  const [placementMode, setPlacementMode] = useState<ARPlacementMode>('surface')
  const [pagePreset, setPagePreset] = useState<ARPagePreset>('letterPortrait')
  const [guideCapture, setGuideCapture] = useState<ARGuideCapture | null>(null)
  const [captureReadyKey, setCaptureReadyKey] = useState<string | null>(null)
  const [captureErrorKey, setCaptureErrorKey] = useState<string | null>(null)
  const [captureAttempt, setCaptureAttempt] = useState(0)
  const [opacity, setOpacity] = useState(0.72)
  const [scale, setScale] = useState(0.88)
  const [rotation, setRotation] = useState(0)
  const [offsetX, setOffsetX] = useState(0)
  const [offsetY, setOffsetY] = useState(0)
  // The latest Lock tap, bound to the view and AR session of the preview it was made on: one delayed across a
  // lost and recovered marker, a restart or a remount is refused by the native view (#94).
  const [placeRequest, setPlaceRequest] = useState<ARPlaceRequest>(noARPlaceRequest)
  const [mountedView, setMountedView] = useState(0)
  const mountedViewRef = useRef(0)
  const [resetRevision, setResetRevision] = useState(0)
  const expectedResetRevision = useRef(0)
  const [controlsOpen, setControlsOpen] = useState(true)
  const [childRequest, setChildRequest] = useState<ARPlaceRequest | null>(null)
  // The report the phone's hold check refused Start on: the lock is already gone there, so Start stays off and the
  // status says so until the phone reports again (#159).
  const [refusedReport, setRefusedReport] = useState<ARNativeState | null>(null)
  // Loss can arrive in the same JS turn as Start, before React commits the selected request.
  const admitted = useRef<ARPlaceRequest | null>(null)
  const admitChild = useCallback((request: ARPlaceRequest | null) => {
    admitted.current = request
    setChildRequest(request)
  }, [])
  const captureTarget = useRef<View>(null)
  const page = arPagePresets[pagePreset]
  const setupReady = Object.values(setupChecks).every(Boolean)
  const guideKey = arGuideGenerationKey(selectedDrawing, uploadedImage?.uri, pagePreset, captureAttempt)
  const guideUri = currentARGuide(guideCapture, guideKey)
  const expectedGuide = useRef({ key: guideKey, uri: guideUri })
  useLayoutEffect(() => { expectedGuide.current = { key: guideKey, uri: guideUri } }, [guideKey, guideUri])
  const currentNativeState = isCurrentAREvent(nativeState, resetRevision, guideUri) && nativeState.viewKey === mountedView ? nativeState : initialARNativeState
  const displayState = deriveARDisplayState(currentNativeState, placementMode)
  const startRefused = refusedReport === nativeState
  const status = startRefused
    ? { title: arDisplayCopy.lost.title, detail: arDisplayCopy.limited.detail }
    : { title: arDisplayCopy[displayState].title, detail: arStatusDetail(displayState, currentNativeState) }
  const placementReady = canLockARPlacement(currentNativeState, placementMode)
  // Only the answer to the latest tap counts as locked.
  const childModeReady = canEnterARChildMode(currentNativeState) && answersARPlaceRequest(currentNativeState, placeRequest) && !startRefused

  const resetPlacement = useCallback(() => {
    // Advance synchronously, before native receives the prop or queued events.
    expectedResetRevision.current += 1
    setResetRevision(expectedResetRevision.current)
    setNativeState(initialARNativeState)
    admitChild(null)
    setControlsOpen(true)
  }, [admitChild])

  // Child trace starts only while the phone still holds this tap's placement: the loss may still be queued (#94).
  const startChildTrace = useCallback(() => {
    if (!holdsARPlacement(placeRequest.view, placeRequest.session, placeRequest.attempt)) {
      setRefusedReport(nativeState)
      return
    }
    setControlsOpen(false)
    admitChild(placeRequest)
  }, [admitChild, nativeState, placeRequest])

  // A newly mounted native view: its own events from now on, and nothing from the one before.
  const attachView = useCallback((key: number) => {
    mountedViewRef.current = key
    admitChild(null)
    setMountedView(key)
    setNativeState(initialARNativeState)
  }, [admitChild])

  const handleCaptureReady = useCallback(() => {
    if (expectedGuide.current.key === guideKey) setCaptureReadyKey(guideKey)
  }, [guideKey])

  useEffect(() => {
    if (captureReadyKey !== guideKey || !captureTarget.current) return
    let cancelled = false
    void waitForTwoFrames().then(async () => {
      if (cancelled || !captureTarget.current) return
      const uri = await prepareARGuide({
        capture: () => captureRef(captureTarget, { format: 'png', quality: 1, result: 'tmpfile' }),
        isCurrent: () => !cancelled && expectedGuide.current.key === guideKey,
        release: releaseCapture,
      })
      if (!uri) return
      setNativeState(initialARNativeState)
      admitChild(null)
      setGuideCapture({ key: guideKey, uri })
      setCaptureErrorKey(null)
    }).catch(() => {
      if (!cancelled && expectedGuide.current.key === guideKey) {
        setGuideCapture(null)
        setCaptureErrorKey(guideKey)
      }
    })
    return () => { cancelled = true }
  }, [admitChild, captureReadyKey, guideKey, captureAttempt])

  useEffect(() => () => {
    if (guideCapture) releaseCapture(guideCapture.uri)
  }, [guideCapture])

  const retryGuide = useCallback(() => {
    setCaptureErrorKey(null)
    setCaptureReadyKey(null)
    setCaptureAttempt((value) => value + 1)
  }, [])

  const changePlacementMode = useCallback((nextMode: ARPlacementMode) => {
    resetPlacement()
    setPlacementMode(nextMode)
    setOffsetX(nextMode === 'marker' ? page.widthMeters / 2 + 0.04 : 0)
    setOffsetY(nextMode === 'marker' ? page.heightMeters / 2 - 0.025 : 0)
  }, [page.heightMeters, page.widthMeters, resetPlacement])

  const childModeActive = childRequest === placeRequest && childModeReady
  const markerTransfer = useNativeTransfer(
    setupComplete && permissionGranted && controlsOpen && !childModeActive && placementMode === 'marker' ? 'paper lock marker' : null,
  )
  const requestMarker = (tag: number | null) => markerTransfer.start(tag, nativeWorksheetTransfer(
    'print', 'paper-lock-marker', '50 mm TraceBuddy Paper Lock marker', `<!doctype html><html><body style="font-family:-apple-system;margin:20mm;color:#18243a"><h1>TraceBuddy Paper Lock marker</h1><p>Print at 100% scale. Cut out the 50 mm square. Align its top edge with the paper’s top edge and leave a 15 mm gap between its right edge and the paper’s left edge. Keep the printed top upright.</p><div style="width:50mm;height:50mm">${markerSvg}</div><p>Keep the entire marker visible to the camera while tracing. Marker Lock tries to follow the marker. Attach it to the page and check alignment after any movement.</p></body></html>`, true,
  ))

  const requestCamera = useCallback(async () => {
    if (!canAskPermissionAgain) {
      await Linking.openSettings()
      return
    }
    await requestPermission()
  }, [canAskPermissionAgain, requestPermission])

  if (!supported) {
    return (
      <ScrollView style={styles.setupScreen} contentContainerStyle={[styles.fallback, { paddingTop: insetsTop + 24, paddingBottom: insetsBottom + 24 }]}>
        <StatusBar style="dark" />
        <Text style={styles.fallbackEyebrow}>PAPER LOCK (BETA)</Text>
        <Text style={styles.fallbackTitle}>Paper Lock is not available on this device.</Text>
        <Text style={styles.fallbackCopy}>You can still trace this picture with the regular camera overlay or practice on the screen.</Text>
        <Pressable style={styles.primaryButton} onPress={onCameraFallback} accessibilityRole="button"><Text style={styles.primaryButtonText}>Use Camera Trace</Text></Pressable>
        <Pressable style={styles.secondaryButton} onPress={onScreenPractice} accessibilityRole="button"><Text style={styles.secondaryButtonText}>Practice on screen</Text></Pressable>
        <Pressable style={styles.textButton} onPress={onPicker} accessibilityRole="button"><Text style={styles.textButtonText}>Back to pictures</Text></Pressable>
      </ScrollView>
    )
  }

  if (!setupComplete) {
    return (
      <ScrollView style={styles.setupScreen} contentContainerStyle={[styles.setupContent, { paddingTop: insetsTop + 24, paddingBottom: insetsBottom + 32 }]}>
        <StatusBar style="dark" />
        <Text style={styles.setupEyebrow}>PARENT SETUP · PAPER LOCK (BETA)</Text>
        <Text style={styles.setupTitle}>Make the tracing space safe and steady.</Text>
        <Text style={styles.setupCopy}>Paper Lock (Beta) uses the table or a printed marker to position the guide. It can drift or lose tracking. Use a stand and check alignment before tracing. Stay with your child: Surface Lock cannot detect a covered or moved page; Marker Lock detects marker loss.</Text>
        {([
          ['stable', 'Stand is stable', 'The device cannot tip or fall into the drawing area.'],
          ['page', 'Whole page is visible', 'Leave room around every edge so tracking can recover.'],
          ['light', 'Light is even', 'Avoid dark shadows, glare, and a bright window behind the page.'],
        ] as const).map(([key, title, detail], index) => (
          <Pressable key={key} style={[styles.setupCheck, setupChecks[key] && styles.setupCheckSelected]} onPress={() => setSetupChecks((current) => ({ ...current, [key]: !current[key] }))} accessibilityRole="checkbox" accessibilityState={{ checked: setupChecks[key] }}>
            <View style={[styles.checkNumber, setupChecks[key] && styles.checkNumberSelected]}><Text style={styles.checkNumberText}>{setupChecks[key] ? '✓' : index + 1}</Text></View>
            <View style={styles.checkCopy}><Text style={styles.checkTitle}>{title}</Text><Text style={styles.checkDetail}>{detail}</Text></View>
          </Pressable>
        ))}
        {!permissionGranted ? (
          <View style={styles.permissionCard}>
            <Text style={styles.permissionTitle}>Camera permission</Text>
            <Text style={styles.permissionCopy}>The camera tracks the table or marker to position the guide. Frames and tracking data stay on this device.</Text>
            <Pressable style={styles.secondaryButton} onPress={() => { void requestCamera() }} accessibilityRole="button"><Text style={styles.secondaryButtonText}>{canAskPermissionAgain ? 'Allow camera' : 'Open Settings'}</Text></Pressable>
          </View>
        ) : null}
        <Pressable style={[styles.primaryButton, (!setupReady || !permissionGranted) && styles.buttonDisabled]} disabled={!setupReady || !permissionGranted} accessibilityState={{ disabled: !setupReady || !permissionGranted }} onPress={() => setSetupComplete(true)} accessibilityRole="button"><Text style={styles.primaryButtonText}>Start Paper Lock</Text></Pressable>
        <Pressable style={styles.textButton} onPress={onCameraFallback} accessibilityRole="button"><Text style={styles.textButtonText}>Use regular Camera Trace instead</Text></Pressable>
        <Pressable style={styles.textButton} onPress={onPicker} accessibilityRole="button"><Text style={styles.textButtonText}>Back to pictures</Text></Pressable>
      </ScrollView>
    )
  }

  return (
    <View style={styles.shell}>
      {markerTransfer.sheet}
      <StatusBar style="light" hidden={childModeActive} />
      <GuideTexture key={guideKey} captureTarget={captureTarget} pagePreset={pagePreset} selectedDrawing={selectedDrawing} uploadedImage={uploadedImage} onReady={handleCaptureReady} onError={() => { if (expectedGuide.current.key === guideKey) setCaptureErrorKey(guideKey) }} />
      {guideUri ? (
        <DevKitARView
          key={guideUri}
          onView={attachView}
          style={StyleSheet.absoluteFill}
          active
          // An explicit choice of this screen: no switch from the camera screen to admit.
          handoffIntent={0}
          guideImageUri={guideUri}
          placementMode={placementMode}
          opacity={opacity}
          scale={scale}
          rotationDegrees={rotation}
          offsetXmeters={offsetX}
          offsetYmeters={offsetY}
          paperWidthMeters={page.widthMeters}
          paperHeightMeters={page.heightMeters}
          placeRequest={placeRequest}
          resetRevision={resetRevision}
          onStateChange={(event) => {
            const nextState = normalizeARNativeState(event.nativeEvent)
            if (nextState.viewKey !== mountedViewRef.current) return
            if (!isCurrentAREvent(nextState, expectedResetRevision.current, expectedGuide.current.uri)) return
            setNativeState(nextState)
            if (admitted.current && !(canEnterARChildMode(nextState) && answersARPlaceRequest(nextState, admitted.current))) {
              admitChild(null)
              setControlsOpen(true)
            }
          }}
        />
      ) : <View style={styles.preparing}>
        <Text style={styles.preparingText}>{captureErrorKey === guideKey ? 'The guide could not be prepared.' : `Preparing ${pictureName}…`}</Text>
      </View>}

      {!childModeActive ? (
        <View style={[styles.header, { paddingTop: insetsTop + 10 }]} pointerEvents="box-none">
          <Pressable style={styles.headerButton} onPress={onPicker} accessibilityRole="button" accessibilityLabel="Back to picture picker"><Text style={styles.headerButtonText}>Pictures</Text></Pressable>
          <View style={styles.titleCard}><Text style={styles.title} numberOfLines={1}>{pictureName}</Text><Text style={styles.subtitle} numberOfLines={1}>{pictureTheme} · Paper Lock (Beta)</Text></View>
          <Pressable style={styles.headerButton} onPress={onCameraFallback} accessibilityRole="button" accessibilityLabel="Switch to regular Camera Trace"><Text style={styles.headerButtonText}>Camera</Text></Pressable>
        </View>
      ) : (
        <Pressable style={[styles.childExit, { top: insetsTop + 10 }]} onPress={() => admitChild(null)} accessibilityRole="button"><Text style={styles.childExitText}>Exit child mode</Text></Pressable>
      )}

      <View style={[styles.statusCard, { top: insetsTop + (childModeActive ? 66 : 76) }]} accessibilityRole="alert" accessibilityLiveRegion="polite">
        <View style={[styles.statusDot, displayState === 'locked' && !startRefused && styles.statusDotReady]} />
        <View style={styles.statusCopy}><Text style={styles.statusTitle}>{status.title}</Text><Text style={styles.statusDetail}>{status.detail}</Text></View>
      </View>

      {!childModeActive ? (
        <View style={[styles.controlsDock, { paddingBottom: insetsBottom + 10 }]} pointerEvents="box-none">
          {!controlsOpen ? (
            <Pressable style={styles.openControls} onPress={() => setControlsOpen(true)} accessibilityRole="button"><Text style={styles.openControlsText}>Adjust Paper Lock</Text></Pressable>
          ) : (
            <ScrollView style={styles.controlsSheet} contentContainerStyle={styles.controlsContent} showsVerticalScrollIndicator={false}>
              <View style={styles.sheetHeader}><View><Text style={styles.sheetTitle}>Adjust Paper Lock</Text><Text style={styles.sheetCopy}>Place the guide with the center square. Artwork has an inset margin.</Text></View><ARControlButton label="Hide" onPress={() => setControlsOpen(false)} /></View>
              {captureErrorKey === guideKey ? <Pressable style={styles.secondaryButton} onPress={retryGuide} accessibilityRole="button"><Text style={styles.secondaryButtonText}>Retry guide</Text></Pressable> : null}
              <View style={styles.segmentRow}>
                <ARControlButton label="Surface Lock" selected={placementMode === 'surface'} onPress={() => changePlacementMode('surface')} />
                <ARControlButton label="Marker Lock" selected={placementMode === 'marker'} onPress={() => changePlacementMode('marker')} />
              </View>
              {placementMode === 'marker' ? <Pressable style={styles.markerButton} {...transferHold('Print the 50 mm Paper Lock marker', requestMarker)} accessibilityRole="button"><Text style={styles.markerButtonText}>Hold to print the 50 mm Paper Lock marker</Text></Pressable> : <Text style={styles.modeNote}>Surface Lock stays on the table and cannot detect a covered or moved page. Stay with your child; stop if the page is hidden, and reset if it moves.</Text>}
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.presetRow} accessibilityLabel="Paper size">
                {(Object.keys(arPagePresets) as ARPagePreset[]).map((preset) => <ARControlButton key={preset} label={arPagePresets[preset].label} selected={pagePreset === preset} onPress={() => { if (preset === pagePreset) return; const nextPage = arPagePresets[preset]; resetPlacement(); setGuideCapture(null); setCaptureReadyKey(null); setCaptureErrorKey(null); setCaptureAttempt((value) => value + 1); expectedGuide.current.uri = null; setPagePreset(preset); if (placementMode === 'marker') { setOffsetX(nextPage.widthMeters / 2 + 0.04); setOffsetY(nextPage.heightMeters / 2 - 0.025) } }} />)}
              </ScrollView>
              <View style={styles.adjustGrid}>
                <View style={styles.adjustGroup}><Text style={styles.adjustLabel}>Opacity · {Math.round(opacity * 100)}%</Text><View style={styles.segmentRow}><ARControlButton label="Less opacity" onPress={() => setOpacity((value) => clampARValue(value - 0.08, 0.12, 1))} /><ARControlButton label="More opacity" onPress={() => setOpacity((value) => clampARValue(value + 0.08, 0.12, 1))} /></View></View>
                <View style={styles.adjustGroup}><Text style={styles.adjustLabel}>Page scale · {Math.round(scale * 100)}%</Text><View style={styles.segmentRow}><ARControlButton label="Smaller" onPress={() => setScale((value) => clampARValue(value - 0.05, 0.35, 1.15))} /><ARControlButton label="Larger" onPress={() => setScale((value) => clampARValue(value + 0.05, 0.35, 1.15))} /></View></View>
                <View style={styles.adjustGroup}><Text style={styles.adjustLabel}>Rotation · {Math.round(rotation)}°</Text><View style={styles.segmentRow}><ARControlButton label="Rotate left" onPress={() => setRotation((value) => clampARValue(value - 5, -180, 180))} /><ARControlButton label="Rotate right" onPress={() => setRotation((value) => clampARValue(value + 5, -180, 180))} /></View></View>
              </View>
              <View style={styles.nudgeGroup}><Text style={styles.adjustLabel}>Precise nudge</Text><View style={styles.segmentRow}><ARControlButton label="Nudge left" onPress={() => setOffsetX((value) => clampARValue(value - 0.005, -0.25, 0.25))} /><ARControlButton label="Nudge up" onPress={() => setOffsetY((value) => clampARValue(value - 0.005, -0.25, 0.25))} /><ARControlButton label="Nudge down" onPress={() => setOffsetY((value) => clampARValue(value + 0.005, -0.25, 0.25))} /><ARControlButton label="Nudge right" onPress={() => setOffsetX((value) => clampARValue(value + 0.005, -0.25, 0.25))} /></View></View>
              <View style={styles.actionRow}>
                <Pressable style={[styles.placeButton, !placementReady && styles.buttonDisabled]} disabled={!placementReady} accessibilityState={{ disabled: !placementReady }} onPress={() => setPlaceRequest((previous) => nextARPlaceRequest(previous, currentNativeState))} accessibilityRole="button"><Text style={styles.placeButtonText}>Lock to paper</Text></Pressable>
                <Pressable style={styles.resetButton} onPress={resetPlacement} accessibilityRole="button"><Text style={styles.resetButtonText}>Reset</Text></Pressable>
              </View>
              <Pressable style={[styles.childButton, !childModeReady && styles.buttonDisabled]} disabled={!childModeReady} accessibilityState={{ disabled: !childModeReady }} onPress={startChildTrace} accessibilityRole="button"><Text style={[styles.childButtonText, !childModeReady && styles.disabledButtonText]}>Start child trace</Text></Pressable>
            </ScrollView>
          )}
        </View>
      ) : null}
    </View>
  )
}

const colors = { ink: '#18243A', coral: '#FF795D', paper: '#FFF7EA', border: '#D9E1E8', muted: '#5E6878', mint: '#DDF4E7' }

const styles = StyleSheet.create({
  shell: { flex: 1, backgroundColor: '#101927', overflow: 'hidden' },
  captureStage: { position: 'absolute', left: -2200, top: 0 },
  capturePage: { backgroundColor: 'transparent', alignItems: 'center', justifyContent: 'center' },
  captureGuide: { width: '88%', height: '88%', alignItems: 'center', justifyContent: 'center' },
  captureImage: { width: '100%', height: '100%' },
  preparing: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: '#101927' },
  preparingText: { color: '#fff', fontSize: 18, fontWeight: '800' },
  header: { position: 'absolute', left: 10, right: 10, flexDirection: 'row', gap: 8, alignItems: 'center' },
  headerButton: { minHeight: 48, minWidth: 70, paddingHorizontal: 12, borderRadius: 18, backgroundColor: 'rgba(16,25,39,0.82)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', alignItems: 'center', justifyContent: 'center' },
  headerButtonText: { color: '#fff', fontSize: 13, fontWeight: '900' },
  titleCard: { flex: 1, minHeight: 54, paddingHorizontal: 14, justifyContent: 'center', borderRadius: 20, backgroundColor: 'rgba(16,25,39,0.82)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)' },
  title: { color: '#fff', fontSize: 15, fontWeight: '900' },
  subtitle: { color: 'rgba(255,255,255,0.72)', fontSize: 12, marginTop: 2, fontWeight: '700' },
  statusCard: { position: 'absolute', left: 18, right: 18, minHeight: 62, flexDirection: 'row', alignItems: 'center', gap: 11, padding: 12, borderRadius: 20, backgroundColor: 'rgba(16,25,39,0.86)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)' },
  statusDot: { width: 13, height: 13, borderRadius: 7, backgroundColor: '#F2C94C', borderWidth: 2, borderColor: '#fff' },
  statusDotReady: { backgroundColor: '#62C98C' },
  statusCopy: { flex: 1 },
  statusTitle: { color: '#fff', fontSize: 14, fontWeight: '900' },
  statusDetail: { color: 'rgba(255,255,255,0.75)', fontSize: 12, lineHeight: 17, marginTop: 2, fontWeight: '600' },
  controlsDock: { position: 'absolute', left: 10, right: 10, bottom: 0, alignItems: 'center' },
  controlsSheet: { width: '100%', maxHeight: 500, borderRadius: 28, backgroundColor: 'rgba(255,255,255,0.97)' },
  controlsContent: { padding: 14, gap: 10 },
  sheetHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 },
  sheetTitle: { color: colors.ink, fontSize: 19, fontWeight: '900' },
  sheetCopy: { color: colors.muted, fontSize: 12, marginTop: 2, fontWeight: '700' },
  segmentRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  controlButton: { minHeight: 46, minWidth: 58, flexGrow: 1, paddingHorizontal: 11, borderRadius: 16, backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  controlButtonSelected: { backgroundColor: colors.ink, borderColor: colors.ink },
  controlButtonText: { color: colors.ink, fontSize: 12, fontWeight: '900', textAlign: 'center' },
  controlButtonTextSelected: { color: '#fff' },
  markerButton: { minHeight: 48, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 8, backgroundColor: '#EAF5FB', alignItems: 'center', justifyContent: 'center' },
  markerButtonText: { color: colors.ink, fontSize: 13, fontWeight: '900' },
  modeNote: { color: colors.muted, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  presetRow: { gap: 8 },
  adjustGrid: { gap: 9 },
  adjustGroup: { padding: 10, gap: 7, borderRadius: 18, backgroundColor: colors.paper },
  adjustLabel: { color: colors.ink, fontSize: 12, fontWeight: '900', textTransform: 'uppercase', letterSpacing: 0.3 },
  nudgeGroup: { padding: 10, gap: 7, borderRadius: 18, backgroundColor: '#F1F8F4' },
  actionRow: { flexDirection: 'row', gap: 8 },
  placeButton: { flex: 2, minHeight: 50, borderRadius: 18, backgroundColor: colors.coral, alignItems: 'center', justifyContent: 'center' },
  placeButtonText: { color: colors.ink, fontSize: 15, fontWeight: '900' },
  resetButton: { flex: 1, minHeight: 50, borderRadius: 18, backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  resetButtonText: { color: colors.ink, fontSize: 14, fontWeight: '900' },
  childButton: { minHeight: 52, borderRadius: 18, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center' },
  childButtonText: { color: '#fff', fontSize: 15, fontWeight: '900' },
  openControls: { minHeight: 54, borderRadius: 999, paddingHorizontal: 22, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  openControlsText: { color: colors.ink, fontSize: 15, fontWeight: '900' },
  childExit: { position: 'absolute', right: 12, minHeight: 48, borderRadius: 999, paddingHorizontal: 16, backgroundColor: 'rgba(16,25,39,0.84)', justifyContent: 'center' },
  childExitText: { color: '#fff', fontSize: 13, fontWeight: '900' },
  setupScreen: { flex: 1, backgroundColor: colors.paper },
  setupContent: { paddingHorizontal: 20, gap: 13 },
  setupEyebrow: { color: colors.ink, fontSize: 12, fontWeight: '900', letterSpacing: 1.2 },
  setupTitle: { color: colors.ink, fontSize: 34, lineHeight: 38, fontWeight: '900', letterSpacing: -1.2 },
  setupCopy: { color: colors.muted, fontSize: 16, lineHeight: 23, marginBottom: 6 },
  setupCheck: { minHeight: 88, flexDirection: 'row', gap: 12, alignItems: 'center', padding: 14, borderRadius: 22, backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border },
  setupCheckSelected: { backgroundColor: colors.mint, borderColor: '#9BCBAD' },
  checkNumber: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center' },
  checkNumberSelected: { backgroundColor: '#267449' },
  checkNumberText: { color: '#fff', fontSize: 17, fontWeight: '900' },
  checkCopy: { flex: 1 },
  checkTitle: { color: colors.ink, fontSize: 16, fontWeight: '900' },
  checkDetail: { color: colors.muted, fontSize: 13, lineHeight: 18, marginTop: 3 },
  permissionCard: { padding: 15, borderRadius: 22, backgroundColor: '#EAF5FB', gap: 8 },
  permissionTitle: { color: colors.ink, fontSize: 16, fontWeight: '900' },
  permissionCopy: { color: colors.muted, fontSize: 13, lineHeight: 19 },
  primaryButton: { minHeight: 54, borderRadius: 18, paddingHorizontal: 18, backgroundColor: colors.coral, alignItems: 'center', justifyContent: 'center' },
  primaryButtonText: { color: colors.ink, fontSize: 16, fontWeight: '900' },
  secondaryButton: { minHeight: 50, borderRadius: 18, paddingHorizontal: 18, backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  secondaryButtonText: { color: colors.ink, fontSize: 15, fontWeight: '900' },
  textButton: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  textButtonText: { color: colors.ink, fontSize: 14, fontWeight: '900', textDecorationLine: 'underline' },
  disabledButtonText: { color: colors.ink },
  buttonDisabled: { backgroundColor: '#E1E4E8', borderColor: '#D9E1E8' },
  fallback: { flexGrow: 1, padding: 24, justifyContent: 'center', gap: 13, backgroundColor: colors.paper },
  fallbackEyebrow: { color: colors.ink, fontSize: 12, fontWeight: '900', letterSpacing: 1.2 },
  fallbackTitle: { color: colors.ink, fontSize: 32, lineHeight: 37, fontWeight: '900' },
  fallbackCopy: { color: colors.muted, fontSize: 16, lineHeight: 23, marginBottom: 6 },
})
