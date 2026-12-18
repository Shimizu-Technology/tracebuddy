import type { Ref } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

/**
 * What the native ordinary camera is doing. `stopped` and `stopping` answer `active={false}`; `blocked` means
 * another camera hasn't let go (or took over) and the screen should offer Try again or a way back.
 */
export type NativeCameraState =
  | 'stopped'
  | 'stopping'
  | 'waiting'
  | 'starting'
  | 'live'
  | 'interrupted'
  | 'blocked'
  | 'none'
  | 'denied'
  | 'failed';

export type NativeCameraEvent = { state: NativeCameraState; releaseKey: number };

export type NativeCameraPhoto = { uri: string; width: number; height: number };

export type TraceBuddyCameraHandle = {
  /** Resolves only while this view's camera is live; a cancelled photo is deleted natively and rejects. */
  takePhoto(quality: number): Promise<NativeCameraPhoto>;
};

export type TraceBuddyCameraViewProps = {
  active: boolean;
  /** Echoed in every state event, so the screen can match a "stopped" to the request it made. */
  releaseKey: number;
  onCameraState?: (event: { nativeEvent: NativeCameraEvent }) => void;
  style?: StyleProp<ViewStyle>;
  ref?: Ref<TraceBuddyCameraHandle>;
};
