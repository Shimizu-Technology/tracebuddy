import type { Size } from '../paper/paperModel'
import { cameraLongOverShort } from './sideFitGeometry'

type Insets = { top: number; right: number; bottom: number; left: number }

/** Room the controls need beside and under the camera. */
export const panelWidth = { min: 300, max: 400 } as const
/** While tracing only a few controls are left, so a phone held upright gives the camera more. */
const panelShare = { fitting: 0.42, tracing: 0.3 } as const

/**
 * The camera gets one part of the screen and the controls the other, so no button ever covers a corner. The split
 * depends only on the window and whether the family is tracing: a longer message scrolls inside the panel instead of moving the picture.
 */
export function sideFitLayout(window: Size, insets: Insets, tracing = false): { beside: boolean; camera: Size; panel: Size } {
  if (window.width > window.height) {
    const usable = { width: window.width - insets.left, height: window.height }
    const panel = Math.min(panelWidth.max, Math.max(panelWidth.min + insets.right, usable.width * 0.36))
    return { beside: true, camera: { width: usable.width - panel, height: usable.height }, panel: { width: panel, height: usable.height } }
  }
  const usable = window.height - insets.top
  const camera = Math.min(window.width * cameraLongOverShort, usable - window.height * panelShare[tracing ? 'tracing' : 'fitting'])
  return { beside: false, camera: { width: window.width, height: camera }, panel: { width: window.width, height: usable - camera } }
}
