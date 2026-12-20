import type { Point, Size } from '../paper/paperModel'
import { frameRect, frameToView, invert, pageTransform, project, viewToFrame } from './sideFitGeometry'
import type { Corners, Homography, Rect } from './sideFitGeometry'

// The upright page (#115): the sheet taken out of the live picture and laid flat in the camera region, its top left at
// the top left. It adds one space to sideFitGeometry's three:
// - unit: the page from 0 to 1 across and down. The native view is exactly the page, so this is also its own space.
// Only points on the paper are exact. A raised hand is above it, and looks stretched away from the camera.

/** Table around the page, so its edges are seen and never under the screen's rounded ones. */
export const uprightMargin = 8

/** Where the upright page lies in the camera region: whole, centred and in its true shape. `inset` is what the system covers. */
export function uprightPage(page: Size, view: Size, inset = { top: 0, bottom: 0 }): Rect {
  const room = {
    width: Math.max(1, view.width - uprightMargin * 2),
    height: Math.max(1, view.height - inset.top - inset.bottom - uprightMargin * 2),
  }
  const rect = frameRect(room, page.width / page.height, 'fit')
  return { ...rect, x: rect.x + uprightMargin, y: rect.y + uprightMargin + inset.top }
}

/** From the unit page to the camera picture: what the native view samples, pixel by pixel. */
export function unitToFrame(corners: Corners): Homography | null {
  return pageTransform(corners, { width: 1, height: 1 })
}

/** Page millimetres to the camera region in Upright. A plain scale, so left on paper is left on screen. */
export function pageToUpright(point: Point, page: Size, rect: Rect): Point {
  return frameToView({ x: point.x / page.width, y: point.y / page.height }, rect)
}

/** The same spot on the paper, from where Angled shows it to where Upright does, and back. Null without a transform. */
export function angledToUpright(point: Point, corners: Corners, frame: Rect, rect: Rect): Point | null {
  const toFrame = unitToFrame(corners)
  const toUnit = toFrame && invert(toFrame)
  return toUnit && frameToView(project(toUnit, viewToFrame(point, frame)), rect)
}

export function uprightToAngled(point: Point, corners: Corners, frame: Rect, rect: Rect): Point | null {
  const toFrame = unitToFrame(corners)
  return toFrame && frameToView(project(toFrame, viewToFrame(point, rect)), frame)
}
