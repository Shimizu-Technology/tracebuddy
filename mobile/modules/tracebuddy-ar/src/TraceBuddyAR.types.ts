import type { StyleProp, ViewStyle } from 'react-native';
import type { ARNativeState, ARPlacementMode } from '../../../src/features/ar/arTraceState';

export type TraceBuddyARViewProps = {
  active?: boolean;
  guideImageUri?: string;
  placementMode: ARPlacementMode;
  opacity: number;
  scale: number;
  rotationDegrees: number;
  offsetXmeters: number;
  offsetYmeters: number;
  paperWidthMeters: number;
  paperHeightMeters: number;
  placeRevision: number;
  resetRevision: number;
  /**
   * Every placement attempt up to this one is cancelled (Stick to paper). The view drops a pending or held
   * placement from those attempts, refuses them afterwards, needs a later camera observation for the next
   * attempt and acknowledges with `cancelRevision` in its state. Omitted (0) by screens that only reset.
   */
  cancelRevision?: number;
  /**
   * The native handoff intent that opened this screen from the camera screen, or 0 for an explicit route (the
   * private dev kit). The view asks for the camera only once it knows this, and its first camera start admits
   * the intent: an interrupted switch never starts AR and reports `handoff: 'expired'`.
   */
  handoffIntent: number;
  onStateChange?: (event: { nativeEvent: ARNativeState & { handoff?: 'expired' } }) => void;
  style?: StyleProp<ViewStyle>;
};
