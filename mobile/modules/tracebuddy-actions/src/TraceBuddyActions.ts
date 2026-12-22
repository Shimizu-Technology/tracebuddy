import { NativeModule, requireOptionalNativeModule } from 'expo'
import { Platform } from 'react-native'

import type { PhotoActionsNative, PhotoBinding, PhotoRevokeResult } from '../../../src/features/photos/photoSaveFlow'

declare class TraceBuddyActionsModule extends NativeModule<{ onSurfaceInterrupted: (event: { flowId: string; reason?: string }) => void }> {
  isAvailable(): boolean
  /** Android only: watch the sheet's own window for this flow; `order` increases per flow. True: watched and focused. */
  watch(flowId: string, surface: number | null, order: number): Promise<boolean>
  /** `surface`: the decision sheet's view tag (Android watches that window's focus; iOS ignores it). */
  open(binding: PhotoBinding, surface: number | null): Promise<string | null>
  decide(id: string, binding: PhotoBinding): Promise<boolean>
  requestAccess(id: string, binding: PhotoBinding): Promise<'granted' | 'denied' | 'revoked'>
  check(id: string, binding: PhotoBinding): Promise<boolean>
  save(id: string, binding: PhotoBinding, source: string): Promise<'saved' | 'denied' | 'revoked' | 'failed' | 'uncertain'>
  /** Synchronous: recorded natively before it returns. */
  revoke(id: string): PhotoRevokeResult
  transferEpoch(): number
  cancelTransfers(): void
  shareFile(epoch: number, source: string, mime: string, title: string): Promise<boolean>
  printFile(epoch: number, source: string): Promise<boolean>
  clearTemporaryFiles(): Promise<void>
  sanitizeImage(sourceUri: string, destinationUri: string, maxSide: number, quality: number): Promise<SanitizedPhotoFile | null>
  sanitizeImageToBase64(sourceUri: string, maxSide: number, quality: number): Promise<SanitizedPhotoBase64 | null>
  isCleanImageFile(sourceUri: string): Promise<boolean>
  replaceImageAtomically(tempUri: string, destinationUri: string): Promise<boolean>
  /** Android only: true once the window of view `view` has focus (a newer call answers an older one false). */
  whenFocused(view: number): Promise<boolean>
}

// iOS and Android binaries built with modules/tracebuddy-actions have the gate. Web never does.
const module = Platform.OS === 'ios' || Platform.OS === 'android'
  ? requireOptionalNativeModule<TraceBuddyActionsModule>('TraceBuddyActions')
  : null

/** No Expo share/print fallback: an older native binary cannot cancel a queued OS handoff. */
export const nativeFileTransfers = module && typeof module.cancelTransfers === 'function'
  && typeof module.transferEpoch === 'function' && typeof module.shareFile === 'function'
  && typeof module.printFile === 'function' ? module : null

export type SanitizedPhotoFile = { uri: string; width: number; height: number; ext: 'jpg' | 'png' }
export type SanitizedPhotoBase64 = { base64: string; width: number; height: number; ext: 'jpg' | 'png' }

export type NativePhotoSanitizer = {
  sanitizeImage: (sourceUri: string, destinationUri: string, maxSide: number, quality: number) => Promise<SanitizedPhotoFile | null>
  sanitizeImageToBase64: (sourceUri: string, maxSide: number, quality: number) => Promise<SanitizedPhotoBase64 | null>
  isCleanImageFile?: (sourceUri: string) => Promise<boolean>
  replaceImageAtomically?: (tempUri: string, destinationUri: string) => Promise<boolean>
}

/** Native pixel re-encoder that strips all camera metadata and bakes EXIF orientation into upright pixels. */
export const nativePhotoSanitizer: NativePhotoSanitizer | null = module
  && typeof module.sanitizeImage === 'function' && typeof module.sanitizeImageToBase64 === 'function'
  ? {
      sanitizeImage: (sourceUri, destinationUri, maxSide, quality) => module.sanitizeImage(sourceUri, destinationUri, maxSide, quality),
      sanitizeImageToBase64: (sourceUri, maxSide, quality) => module.sanitizeImageToBase64(sourceUri, maxSide, quality),
      ...(typeof module.isCleanImageFile === 'function'
        ? { isCleanImageFile: (sourceUri: string) => module.isCleanImageFile(sourceUri) }
        : {}),
      ...(typeof module.replaceImageAtomically === 'function'
        ? { replaceImageAtomically: (tempUri: string, destinationUri: string) => module.replaceImageAtomically(tempUri, destinationUri) }
        : {}),
    }
  : null

export async function clearNativeTemporaryFiles() {
  if (typeof module?.clearTemporaryFiles === 'function') await module.clearTemporaryFiles()
}

/**
 * The native final gate for saving to Photos, or null where it isn't built in (web, or an older binary without the
 * module). There is no fallback: without it, Save to Photos explains that it isn't available.
 */
export const traceBuddyPhotoActions: PhotoActionsNative | null = module?.isAvailable() ? {
  open: (binding, surface) => module.open(binding, surface),
  decide: (id, binding) => module.decide(id, binding),
  requestAccess: (id, binding) => module.requestAccess(id, binding),
  check: (id, binding) => module.check(id, binding),
  save: (id, binding, source) => module.save(id, binding, source),
  revoke: (id) => module.revoke(id),
  // Android watches the sheet's window (the notification shade over the question). iOS hears that as inactive.
  ...(Platform.OS === 'android' ? {
    watch: (flowId: string, surface: number | null, order: number) => module.watch(flowId, surface, order),
    whenFocused: typeof module.whenFocused === 'function' ? (view: number) => module.whenFocused(view) : undefined,
    // `reason` tells the sheet's own dismissal ('expired') from an interruption; an older binary sends none.
    onInterrupted: (listener: (flowId: string, reason: string) => void) => {
      const subscription = module.addListener('onSurfaceInterrupted', ({ flowId, reason }) => listener(flowId, reason ?? 'unknown'))
      return () => subscription.remove()
    },
  } : {}),
} : null
