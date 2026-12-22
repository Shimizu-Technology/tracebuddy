import { NativeModule, requireNativeView, requireOptionalNativeModule } from 'expo';
import * as React from 'react';
import { Platform } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';

import type { NativeLoupe } from './TraceBuddyCamera.types';

// The grown-up paper review (#128): requests whose photo stays in native memory, and the view that draws it. Every
// value from here is unchecked: read it through src/features/reef/paperReviewContract.ts.

declare class TraceBuddyPaperReviewModule extends NativeModule<{ onPaperReviewEnded: (event: unknown) => void }> {
  isAvailable(): boolean;
  syntheticAllowed(): boolean;
  begin(source: string): Promise<unknown>;
  end(requestId: string): Promise<void>;
  requestAccess(requestId: string): Promise<unknown>;
  loadExisting(requestId: string, uri: string | null, viewTag: number | null): Promise<unknown>;
  encodePostcard(requestId: string, revision: number, preview: string): Promise<unknown>;
  readPostcardScene(): Promise<string>;
  readPostcardURL(id: string, checksum: string): Promise<string>;
  /**
   * Removes exactly `names` from the reef folder, for a grown-up's removal only (#248). `request` is JSON
   * `{ scene, setting, keep, names }`: see removeReefFiles in nativeStorage.ts.
   */
  removeReefFiles(request: string): Promise<void>;
  /** `carried`: the reef setting a migration moves into the file, whose postcards may already miss their picture (#248). */
  writePostcardScene(record: string, requestId: string | null, carried: string | null): Promise<'saved' | 'revoked' | 'full'>;
  loadSynthetic(requestId: string): Promise<unknown>;
  setCrop(requestId: string, revision: number, quad: number[]): Promise<unknown>;
  /** Only for the preview version that the page and all four edges are drawing now. */
  confirmCrop(requestId: string, revision: number, quad: number[], preview: string): Promise<unknown>;
}

const module = Platform.OS === 'ios' ? requireOptionalNativeModule<TraceBuddyPaperReviewModule>('TraceBuddyPaperReview') : null;

/** The native review, or null where this build or device has none (Android, web, builds before #128). */
export const paperReviewModule = module && typeof module.isAvailable === 'function' && module.isAvailable() ? module : null;

/** Which part of the review to draw. The edges fill their views, so a view larger than the page magnifies its edge. */
export type PaperReviewPart = 'frame' | 'page' | 'top' | 'right' | 'bottom' | 'left' | 'postcard';

export type TraceBuddyPaperReviewViewProps = {
  requestId: string;
  part: PaperReviewPart;
  /** For the page and its edges: the crop revision to show. Any other revision shows nothing. */
  revision?: number;
  /** For the frame: the magnifier while a corner moves. */
  loupe?: NativeLoupe | null;
  onReviewState?: (event: { nativeEvent: unknown }) => void;
  onImageFrame?: (event: { nativeEvent: unknown }) => void;
  style?: StyleProp<ViewStyle>;
};

let NativeView: React.ComponentType<TraceBuddyPaperReviewViewProps> | null = null;

export function TraceBuddyPaperReviewView(props: TraceBuddyPaperReviewViewProps) {
  if (!paperReviewModule) return null;
  NativeView ??= requireNativeView<TraceBuddyPaperReviewViewProps>('TraceBuddyPaperReview');
  return React.createElement(NativeView, props);
}
