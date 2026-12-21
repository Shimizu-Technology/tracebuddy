import { NativeModule, requireOptionalNativeModule } from 'expo';

declare class TraceBuddyARModule extends NativeModule<Record<string, never>> {
  isSupported(): boolean;
  holdsPlacement?(view: number, session: number, attempt: number): boolean;
}

const module = requireOptionalNativeModule<TraceBuddyARModule>('TraceBuddyAR');

export function isTraceBuddyARSupported() {
  return module?.isSupported() ?? false;
}

/**
 * Whether the mounted AR view `view` still holds exactly placement `attempt` from its AR session `session`, read
 * synchronously without waiting for the main thread (#94). A placement answer can still be queued after the phone
 * lost that hold; child mode starts only if this says yes. False when unknown.
 */
export function holdsARPlacement(view: number, session: number, attempt: number): boolean {
  const holds = module?.holdsPlacement;
  if (typeof holds !== 'function') return false;
  return call(() => holds.call(module, view, session, attempt), false) === true;
}

const camera = requireOptionalNativeModule<{
  hasCameraCoordinator?: () => boolean;
  hasSideFit?: () => boolean;
  hasUprightPage?: () => boolean;
  hasPageFinder?: () => boolean;
  hasPageFollower?: () => boolean;
  beginCameraHandoff?: () => number;
  departCameraHandoff?: (intent: number) => boolean;
  endCameraHandoff?: (intent: number) => void;
}>('TraceBuddyCamera');

/** This build has the native camera coordinator (iOS only). Older builds keep expo-camera and no Stick to paper. */
export function hasTraceBuddyCamera() {
  return camera?.hasCameraCoordinator?.() ?? false;
}

/**
 * This build's camera can show its whole picture and say where it is (#114), and pause it or lay its page upright
 * (#115). The trial needs all of it: on a build with only the first part Pause would do nothing.
 */
export function hasTraceBuddySideFit() {
  return (camera?.hasSideFit?.() && camera.hasUprightPage?.()) ?? false;
}

/** This build's camera can also look for the sheet and say where its corners are (#117). */
export function hasTraceBuddyPageFinder() {
  return camera?.hasPageFinder?.() ?? false;
}

/** This build's camera can also follow the sheet as it moves, drawing the Fish in each frame's own pass (#119). */
export function hasTraceBuddyPageFollower() {
  return camera?.hasPageFollower?.() ?? false;
}

/** This build can bind a switch to Stick to paper to the native active period. Older builds never open it. */
export function canAuthorizeCameraRelease() {
  return typeof camera?.beginCameraHandoff === 'function' && typeof camera?.departCameraHandoff === 'function';
}

function call<T>(run: () => T, fallback: T) {
  try {
    return run();
  } catch {
    return fallback;
  }
}

/**
 * Opens a native handoff intent for Start or Try again, bound to the app's current native active period. 0 when
 * the app isn't natively active (even if JavaScript hasn't heard yet) or on older builds.
 */
export function beginCameraHandoff(): number {
  const begin = camera?.beginCameraHandoff;
  if (!begin) return 0;
  const intent = call(() => begin(), 0);
  return typeof intent === 'number' && intent > 0 ? intent : 0;
}

/**
 * Right before navigating to Stick to paper: true once, for the intent whose verified stop the preview
 * certified, and only if the app hasn't resigned active since that intent began.
 */
export function departCameraHandoff(intent: number | undefined): boolean {
  const depart = camera?.departCameraHandoff;
  if (!intent || !depart) return false;
  return call(() => depart(intent), false) === true;
}

/** Cancel, Back or leaving Stick to paper: the intent ends wherever it is. */
export function endCameraHandoff(intent: number | undefined) {
  const end = camera?.endCameraHandoff;
  if (!intent || !end) return;
  call(() => end(intent), undefined);
}
