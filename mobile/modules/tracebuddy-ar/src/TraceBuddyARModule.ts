import { NativeModule, requireOptionalNativeModule } from 'expo';

declare class TraceBuddyARModule extends NativeModule<Record<string, never>> {
  isSupported(): boolean;
}

const module = requireOptionalNativeModule<TraceBuddyARModule>('TraceBuddyAR');

export function isTraceBuddyARSupported() {
  return module?.isSupported() ?? false;
}

const camera = requireOptionalNativeModule<{ hasCameraCoordinator?: () => boolean }>('TraceBuddyCamera');

/** This build has the native camera coordinator (iOS only). Older builds keep expo-camera and no Stick to paper. */
export function hasTraceBuddyCamera() {
  return camera?.hasCameraCoordinator?.() ?? false;
}
