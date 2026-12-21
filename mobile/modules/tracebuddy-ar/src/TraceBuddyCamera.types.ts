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

/** With framing 'fit' only: where the whole camera picture lies in the view, as the preview layer itself answers. */
export type NativeCameraFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The view's size when it answered, in the same points. */
  viewWidth: number;
  viewHeight: number;
  turn: 'portrait' | 'portraitUpsideDown' | 'landscapeLeft' | 'landscapeRight';
  /** Degrees across the picture's long side; 0 when the device doesn't say. */
  fieldOfView: number;
};

/** A round, enlarged piece of the live picture: what is at `x`, `y` shows at `centerX`, `centerY`. In view points. */
export type NativeLoupe = { x: number; y: number; centerX: number; centerY: number; radius: number; zoom: number };

/**
 * The sheet taken out of the live picture and drawn flat (#115). `transform` is row-major and takes the page, 0 to 1
 * across and down, to the whole camera picture, 0 to 1 as it is shown. It holds only for frames turned like `turn`.
 */
export type NativeUpright = {
  /** Where the page goes, in view points. */
  x: number;
  y: number;
  width: number;
  height: number;
  transform: readonly number[];
  turn: NativeCameraFrame['turn'];
};

/** waiting: no page on screen yet, or not while the camera is hidden. failed: it can't be drawn; ask for none, then again. */
export type NativeUprightState = 'waiting' | 'showing' | 'failed';

/**
 * One look for the sheet (#117): every rectangle the camera saw in one frame, as numbers only. Each quad is
 * x0, y0, … x3, y3, clockwise from the top left of the whole picture as it is shown, 0 to 1.
 */
export type NativePageSighting = {
  request: number;
  quads: readonly (readonly number[])[];
  turn: NativeCameraFrame['turn'];
  /** From the frame's capture to the sighting being ready. */
  ageMs: number;
};

export type NativeCameraPhoto = { uri: string; width: number; height: number };

export type TraceBuddyCameraHandle = {
  /** Resolves only while this view's camera is live; a cancelled photo is deleted natively and rejects. */
  takePhoto(quality: number): Promise<NativeCameraPhoto>;
  /**
   * The grown-up paper review (#128): one still kept in native memory under `requestId`. Resolves with the request ID
   * and size only, never the picture (read it with paperReviewContract.ts readCapture). Builds before #128 lack it.
   */
  capturePaper?(requestId: string): Promise<unknown>;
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
  /**
   * 'fit' shows the whole picture with bars. Left out, the preview fills the view and crops, as On paper does.
   * Fixed while the view is mounted: the magnifier's frames are set up once, when its camera starts.
   */
  framing?: 'fit' | 'fill';
  /** With framing 'fit': keep the focus where it has settled, so refocusing can't shift the picture under a fit. */
  holdFocus?: boolean;
  /** With framing 'fit': the magnifier, while a corner is being placed. */
  loupe?: NativeLoupe | null;
  /** With framing 'fit': the upright page instead of the preview, or null for the preview. */
  upright?: NativeUpright | null;
  /** With framing 'fit': keep the last picture on screen. The camera goes on underneath. */
  frozen?: boolean;
  /** With framing 'fit': look for the sheet under this request, or nil to stop (#117). */
  findPage?: number | null;
  onPageSighting?: (event: { nativeEvent: NativePageSighting }) => void;
  /** Only while `upright` is set. */
  onUprightState?: (event: { nativeEvent: { state: NativeUprightState } }) => void;
  onCameraFrame?: (event: { nativeEvent: NativeCameraFrame }) => void;
  style?: StyleProp<ViewStyle>;
  ref?: Ref<TraceBuddyCameraHandle>;
};
