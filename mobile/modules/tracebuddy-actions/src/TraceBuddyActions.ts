import { NativeModule, requireOptionalNativeModule } from 'expo'
import { Platform } from 'react-native'

import type { PhotoActionsNative, PhotoBinding, PhotoRevokeResult } from '../../../src/features/photos/photoSaveFlow'

declare class TraceBuddyActionsModule extends NativeModule<Record<string, never>> {
  isAvailable(): boolean
  open(binding: PhotoBinding): Promise<string | null>
  decide(id: string, binding: PhotoBinding): Promise<boolean>
  requestAccess(id: string, binding: PhotoBinding): Promise<'granted' | 'denied' | 'revoked'>
  check(id: string, binding: PhotoBinding): Promise<boolean>
  save(id: string, binding: PhotoBinding, fileUri: string): Promise<'saved' | 'denied' | 'revoked' | 'failed'>
  /** Synchronous: recorded natively before it returns. */
  revoke(id: string): PhotoRevokeResult
}

// iOS and Android binaries built with modules/tracebuddy-actions have the gate. Web never does.
const module = Platform.OS === 'ios' || Platform.OS === 'android'
  ? requireOptionalNativeModule<TraceBuddyActionsModule>('TraceBuddyActions')
  : null

/**
 * The native final gate for saving to Photos, or null where it isn't built in (web, or an older binary without the
 * module). There is no fallback: without it, Save to Photos explains that it isn't available.
 */
export const traceBuddyPhotoActions: PhotoActionsNative | null = module?.isAvailable() ? {
  open: (binding) => module.open(binding),
  decide: (id, binding) => module.decide(id, binding),
  requestAccess: (id, binding) => module.requestAccess(id, binding),
  check: (id, binding) => module.check(id, binding),
  save: (id, binding, fileUri) => module.save(id, binding, fileUri),
  revoke: (id) => module.revoke(id),
} : null
