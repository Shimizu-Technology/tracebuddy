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

export type NativeCameraEvent = {
  state: NativeCameraState;
  /** The screen's release key when the event was sent. */
  releaseKey: number;
  /** The app was active when the event was sent. Builds before #93's review fixes leave it out. */
  foreground?: boolean;
  /**
   * With `stopped` only: the handoff intent (the release key) while the native authority accepts this view's
   * verified stop for it (TraceBuddyHandoffAuthority). Builds before the #93 recheck leave it out, and then
   * nothing opens Stick to paper.
   */
  releaseToken?: number;
};

export type NativeCameraPhoto = { uri: string; width: number; height: number };

export type TraceBuddyCameraHandle = {
  /** Resolves only while this view's camera is live; a cancelled photo is deleted natively and rejects. */
  takePhoto(quality: number): Promise<NativeCameraPhoto>;
};

export type TraceBuddyCameraViewProps = {
  active: boolean;
  /**
   * Identifies one attempt to stop this camera for Stick to paper: the native handoff intent that Start or Try
   * again opened, or a number that names no intent. Echoed in every state event, so the screen can match a
   * "stopped" (or a failed stop) to the attempt it made.
   */
  releaseKey: number;
  onCameraState?: (event: { nativeEvent: NativeCameraEvent }) => void;
  style?: StyleProp<ViewStyle>;
  ref?: Ref<TraceBuddyCameraHandle>;
};
