import { NativeModule, requireOptionalNativeModule } from 'expo';

declare class TraceBuddyARModule extends NativeModule<Record<string, never>> {
  isSupported(): boolean;
}

const module = requireOptionalNativeModule<TraceBuddyARModule>('TraceBuddyAR');

export function isTraceBuddyARSupported() {
  return module?.isSupported() ?? false;
}

const camera = requireOptionalNativeModule<{
  hasCameraCoordinator?: () => boolean;
  consumeCameraRelease?: (token: number) => boolean;
}>('TraceBuddyCamera');

/** This build has the native camera coordinator (iOS only). Older builds keep expo-camera and no Stick to paper. */
export function hasTraceBuddyCamera() {
  return camera?.hasCameraCoordinator?.() ?? false;
}

/** This build can certify the ordinary camera's stop for Stick to paper. Older builds never open it. */
export function canAuthorizeCameraRelease() {
  return typeof camera?.consumeCameraRelease === 'function';
}

/**
 * Uses the native token for the ordinary camera's verified stop. True once, and only if the app hasn't resigned
 * active since that stop, even if JavaScript hasn't heard about it yet. False on older builds or without a token.
 */
export function consumeCameraRelease(token: number | undefined) {
  if (token === undefined || !camera?.consumeCameraRelease) return false;
  try {
    return camera.consumeCameraRelease(token) === true;
  } catch {
    return false;
  }
}
