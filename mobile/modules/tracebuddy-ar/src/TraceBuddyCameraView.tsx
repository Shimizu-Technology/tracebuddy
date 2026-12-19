import { requireNativeView } from 'expo';
import * as React from 'react';
import { Platform } from 'react-native';

import type { TraceBuddyCameraViewProps } from './TraceBuddyCamera.types';

let NativeView: React.ComponentType<TraceBuddyCameraViewProps> | null = null;

/** The ordinary iOS camera, owned with the AR view by one native coordinator. */
export default function TraceBuddyCameraView(props: TraceBuddyCameraViewProps) {
  if (Platform.OS !== 'ios') return null;
  NativeView ??= requireNativeView<TraceBuddyCameraViewProps>('TraceBuddyCamera');
  return <NativeView {...props} />;
}
