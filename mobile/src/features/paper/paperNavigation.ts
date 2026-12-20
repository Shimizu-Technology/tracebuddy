import { router } from 'expo-router'
import type { StackActionType } from 'expo-router/build/react-navigation/routers'

import { paperLockEnabled, traceBuddy2Enabled } from '../../devKit'
import type { Picture } from '../../data/catalog'
import { cameraFreePlan, onPaperOnTop } from './cameraFree'
import { drawInsteadAction } from './drawInstead'
import type { AppStack } from './drawInstead'
import { pictureRouteParams } from './paperPicture'
import type { PaperParams } from './paperPicture'
import type { CameraFree } from './PermissionCard'
import { photoHandoff } from './usePhotoLease'

type Navigation = {
  dispatch: (action: StackActionType) => void
  getParent: () => Navigation | undefined
  getState: () => AppStack | undefined
}

/** "Draw on the screen instead" exists only where the 2.0 Draw route does. */
const canDrawInstead = traceBuddy2Enabled

/** Stick to paper (Paper Lock) stays off in 2.0 until it passes the physical accuracy test. */
export const canStickToPaper = paperLockEnabled

/**
 * Both tracing screens send "Draw on the screen instead" to Draw with the same picture, without stacking a
 * second Draw (see drawInsteadAction). A new Draw gets the photo, if any, handed over so its file is kept
 * through the switch.
 */
export function drawOnScreenInstead(navigation: Navigation, params: PaperParams, photoUri?: string) {
  // On paper's routes are a nested stack, one group in the app's stack.
  const appStack = navigation.getParent() ?? navigation
  const state = appStack.getState()
  if (!onPaperOnTop(state)) return
  const next = drawInsteadAction(state, params)
  if (next.kind === 'replace') photoHandoff.handOff(photoUri)
  appStack.dispatch(next.action)
}

/**
 * What the camera card offers without the camera: the same picture on the screen, or its step cards. Neither
 * asks for the camera. Undefined where the 2.0 routes don't exist.
 */
export function cameraFreeOptions(navigation: Navigation, params: PaperParams, picture: Picture, photoUri?: string): CameraFree | undefined {
  if (!canDrawInstead) return undefined
  const appStack = navigation.getParent() ?? navigation
  const plan = cameraFreePlan(appStack.getState(), params, picture)
  return {
    fromDrawing: plan.draw.kind === 'back',
    steps: plan.steps.kind,
    onDraw: () => drawOnScreenInstead(navigation, params, photoUri),
    onSteps: () => {
      if (plan.steps.kind === 'open' && onPaperOnTop(appStack.getState())) appStack.dispatch(plan.steps.action)
    },
  }
}

/**
 * The Stick to paper (Paper Lock) route for the same picture, over On paper, carrying the native handoff intent
 * the AR screen must admit at its camera start (see useStickHandoff).
 */
export function openStickToPaper(params: PaperParams, photoUri: string | undefined, handoff: number) {
  if (!canStickToPaper) return
  photoHandoff.handOff(photoUri)
  router.push({ pathname: '/paper/stick/[id]', params: { ...pictureRouteParams(params), handoff: String(handoff) } })
}
