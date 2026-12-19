export type ARPlacementMode = 'surface' | 'marker'
export type ARSessionState = 'idle' | 'running' | 'interrupted' | 'failed' | 'unsupported'
export type ARTrackingState = 'unavailable' | 'initializing' | 'normal' | 'limited'
export type ARTrackingReason = 'none' | 'initializing' | 'excessiveMotion' | 'insufficientFeatures' | 'relocalizing' | 'unknown'
export type ARAnchorState = 'none' | 'surfaceFound' | 'markerFound' | 'tracked' | 'stale'
export type ARPlacementState = 'none' | 'preview' | 'locked'

export type ARNativeState = {
  /** The mounted view this event came from (Stick to paper's viewKey; 0 when none was given, -1 when unknown). */
  viewKey: number
  /** The native AR session generation it was observed in (-1 when unknown). A placement request carries it back. */
  arSession: number
  resetRevision: number
  /** The latest placement request the native view has acted on (-1 when unknown). */
  placeRevision: number
  /** The highest placement attempt the native view has voided, acknowledging a cancellation (-1 when unknown). */
  cancelRevision: number
  guideImageUri: string | null
  session: ARSessionState
  tracking: ARTrackingState
  reason: ARTrackingReason
  anchor: ARAnchorState
  placement: ARPlacementState
  placementMissed?: boolean
  candidateFresh: boolean
  message?: string
}

/**
 * A placement request for the native view (`placeRequest`): the attempt, the view (`viewKey`) and AR session
 * (`arSession`) of the preview it was based on, and for a relock the held attempt it confirms (0 otherwise).
 */
export type ARPlaceRequest = { attempt: number; view: number; session: number; relocks: number }

export const noARPlaceRequest: ARPlaceRequest = { attempt: 0, view: 0, session: 0, relocks: 0 }

/** The private dev kit's Lock tap: the next attempt, bound to the view and AR session of the preview shown. */
export function nextARPlaceRequest(previous: ARPlaceRequest, preview: Pick<ARNativeState, 'viewKey' | 'arSession'>): ARPlaceRequest {
  return { attempt: previous.attempt + 1, view: preview.viewKey, session: preview.arSession, relocks: 0 }
}

/** Whether a native state answers this request: its attempt, from the view and AR session it was sent to. */
export function answersARPlaceRequest(state: Pick<ARNativeState, 'viewKey' | 'arSession' | 'placeRevision'>, request: ARPlaceRequest) {
  return request.attempt > 0 && state.placeRevision === request.attempt && state.viewKey === request.view && state.arSession === request.session
}

export type ARDisplayState =
  | 'checkingSupport'
  | 'initializing'
  | 'searchingSurface'
  | 'searchingMarker'
  | 'readyToPlace'
  | 'locked'
  | 'limited'
  | 'relocalizing'
  | 'interrupted'
  | 'lost'
  | 'failed'
  | 'unsupported'

export const initialARNativeState: ARNativeState = {
  viewKey: -1,
  arSession: -1,
  resetRevision: 0,
  placeRevision: -1,
  cancelRevision: -1,
  guideImageUri: null,
  session: 'idle',
  tracking: 'unavailable',
  reason: 'none',
  anchor: 'none',
  placement: 'none',
  candidateFresh: false,
}

export function deriveARDisplayState(state: ARNativeState, mode: ARPlacementMode): ARDisplayState {
  if (state.session === 'unsupported') return 'unsupported'
  if (state.session === 'failed') return 'failed'
  if (state.session === 'interrupted') return 'interrupted'
  if (state.session === 'idle') return 'checkingSupport'
  if (state.reason === 'relocalizing') return 'relocalizing'
  if (state.anchor === 'stale') return 'lost'
  if (state.tracking === 'limited') return 'limited'
  if (state.tracking === 'unavailable' || state.tracking === 'initializing') return 'initializing'
  if (canEnterARChildMode(state)) return 'locked'
  if (canLockARPlacement(state, mode)) return 'readyToPlace'
  return mode === 'marker' ? 'searchingMarker' : 'searchingSurface'
}

export const arDisplayCopy: Record<ARDisplayState, { title: string; detail: string }> = {
  checkingSupport: { title: 'Checking this device', detail: 'Getting Paper Lock ready.' },
  initializing: { title: 'Hold still for a moment', detail: 'TraceBuddy is learning where the table is.' },
  searchingSurface: { title: 'Find the table', detail: 'Move the phone slowly until the guide appears on the paper.' },
  searchingMarker: { title: 'Show the Paper Lock marker', detail: 'Keep the whole square visible beside the paper.' },
  readyToPlace: { title: 'Ready to place', detail: 'Line up the guide, then lock it to the paper.' },
  locked: { title: 'Guide locked', detail: 'Check alignment before tracing. If it drifts, stop and reset.' },
  limited: { title: 'Tracking needs a moment', detail: 'Do not trace. Check the guide on the paper, then lock it again.' },
  relocalizing: { title: 'Return to the stand position', detail: 'Do not trace. Check the guide on the paper, then lock it again.' },
  interrupted: { title: 'Tracking paused', detail: 'Come back to TraceBuddy, then line up and lock the guide again.' },
  lost: { title: 'The paper lock was lost', detail: 'Reset and line up the guide again.' },
  failed: { title: 'Paper Lock could not start', detail: 'You can retry or use regular Camera Trace.' },
  unsupported: { title: 'Paper Lock is not available here', detail: 'Regular Camera Trace still works on this device.' },
}

export function arTrackingAdvice(state: ARNativeState) {
  if (state.message) return state.message
  switch (state.reason) {
  case 'excessiveMotion': return 'Move the phone more slowly.'
  case 'insufficientFeatures': return 'Add light or point at more of the table.'
  case 'relocalizing': return 'Return the phone to the stand position.'
  case 'initializing': return 'Hold still for a moment.'
  default: return undefined
  }
}

/** The status detail: tracking advice when the phone has some. Limited or relocalizing tracking keeps its
 *  stop-and-relock instructions after the advice instead of losing them to it (#159). */
export function arStatusDetail(display: ARDisplayState, state: ARNativeState) {
  const { detail } = arDisplayCopy[display]
  const advice = arTrackingAdvice(state)
  if (!advice) return detail
  return display === 'limited' || display === 'relocalizing' ? `${advice} ${detail}` : advice
}

export type ARPagePreset = 'letterPortrait' | 'letterLandscape' | 'a4Portrait' | 'a4Landscape'

export const arPagePresets: Record<ARPagePreset, { label: string; widthMeters: number; heightMeters: number }> = {
  letterPortrait: { label: 'Letter portrait', widthMeters: 0.2159, heightMeters: 0.2794 },
  letterLandscape: { label: 'Letter landscape', widthMeters: 0.2794, heightMeters: 0.2159 },
  a4Portrait: { label: 'A4 portrait', widthMeters: 0.21, heightMeters: 0.297 },
  a4Landscape: { label: 'A4 landscape', widthMeters: 0.297, heightMeters: 0.21 },
}

export function clampARValue(value: number, minimum: number, maximum: number) {
  if (!Number.isFinite(value)) return minimum
  return Math.min(maximum, Math.max(minimum, value))
}

export function canEnterARChildMode(state: ARNativeState) {
  return state.session === 'running'
    && state.tracking === 'normal'
    && state.reason === 'none'
    && state.anchor === 'tracked'
    && state.placement === 'locked'
    && state.candidateFresh
}

export function canLockARPlacement(state: ARNativeState, mode: ARPlacementMode) {
  return state.session === 'running'
    && state.tracking === 'normal'
    && state.reason === 'none'
    && state.candidateFresh
    && state.placement === 'preview'
    && state.anchor === (mode === 'marker' ? 'markerFound' : 'surfaceFound')
}

export type ARTraceSurface = 'camera' | 'screen' | 'ar'

export function availableARTraceSurfaces(supported: boolean): ARTraceSurface[] {
  return supported ? ['camera', 'screen', 'ar'] : ['camera', 'screen']
}

export function normalizeARNativeState(value: unknown): ARNativeState {
  if (!value || typeof value !== 'object') return initialARNativeState
  const candidate = value as Partial<ARNativeState>
  const sessions: ARSessionState[] = ['idle', 'running', 'interrupted', 'failed', 'unsupported']
  const trackingStates: ARTrackingState[] = ['unavailable', 'initializing', 'normal', 'limited']
  const reasons: ARTrackingReason[] = ['none', 'initializing', 'excessiveMotion', 'insufficientFeatures', 'relocalizing', 'unknown']
  const anchors: ARAnchorState[] = ['none', 'surfaceFound', 'markerFound', 'tracked', 'stale']
  const placements: ARPlacementState[] = ['none', 'preview', 'locked']

  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : -1
  return {
    viewKey: count(candidate.viewKey),
    arSession: count(candidate.arSession),
    resetRevision: Number.isSafeInteger(candidate.resetRevision) && (candidate.resetRevision ?? -1) >= 0 ? candidate.resetRevision! : -1,
    placeRevision: Number.isSafeInteger(candidate.placeRevision) && (candidate.placeRevision ?? -1) >= 0 ? candidate.placeRevision! : -1,
    cancelRevision: Number.isSafeInteger(candidate.cancelRevision) && (candidate.cancelRevision ?? -1) >= 0 ? candidate.cancelRevision! : -1,
    guideImageUri: typeof candidate.guideImageUri === 'string' ? candidate.guideImageUri : null,
    session: sessions.includes(candidate.session as ARSessionState) ? candidate.session as ARSessionState : 'failed',
    tracking: trackingStates.includes(candidate.tracking as ARTrackingState) ? candidate.tracking as ARTrackingState : 'unavailable',
    reason: reasons.includes(candidate.reason as ARTrackingReason) ? candidate.reason as ARTrackingReason : 'unknown',
    anchor: anchors.includes(candidate.anchor as ARAnchorState) ? candidate.anchor as ARAnchorState : 'none',
    ...(candidate.placementMissed === true ? { placementMissed: true } : {}),
    placement: placements.includes(candidate.placement as ARPlacementState) ? candidate.placement as ARPlacementState : 'none',
    candidateFresh: candidate.candidateFresh === true,
    message: typeof candidate.message === 'string' ? candidate.message.slice(0, 240) : undefined,
  }
}

// Both the reset command and the captured drawing/preset must match. Reject
// queued events before they can restore preview or child-mode readiness.
export function isCurrentAREvent(state: ARNativeState, resetRevision: number, guideUri: string | null) {
  return guideUri !== null && state.resetRevision === resetRevision && state.guideImageUri === guideUri
}

export type ARGuideCapture = { key: string; uri: string }
export function currentARGuide(capture: ARGuideCapture | null, key: string) {
  return capture?.key === key ? capture.uri : null
}

export function arGuideGenerationKey(drawing: { id: string; svg: string }, uploadUri: string | undefined, preset: ARPagePreset, generation: number) {
  return JSON.stringify([drawing.id, drawing.svg, uploadUri, preset, generation])
}
