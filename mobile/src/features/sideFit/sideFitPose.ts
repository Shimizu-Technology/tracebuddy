import type { PageOrientation, Point, Size } from '../paper/paperModel'
import { pageSize } from './sideFitGeometry'
import type { Corners, PaperSize } from './sideFitGeometry'

export type Hand = 'right' | 'left'

/** Where the camera stands around the sheet, from the research spike's model (research-p3-side-view.md). */
export type Pose = {
  heightMm: number
  /** Along the table from the middle of the sheet. */
  offsetMm: number
  /** 180 is the child's left, 270 is the child, 0 is the child's right. */
  azimuthDeg: number
  fieldOfView: number
  aspect: number
}

/** How high the steps say to stand it. The spike's poses are 2 and 1 cm lower, where A4 leaves almost no room around it. */
export const standHeight = {
  phone: { mm: 300, words: '12 inches (30 cm)' },
  tablet: { mm: 350, words: '14 inches (35 cm)' },
} as const

/** Near the bottom corner on the side away from the drawing hand. The phone stands upright on its stand. */
export function recommendedPose(hand: Hand, device: 'phone' | 'tablet', aspect = 3 / 4): Pose {
  const azimuthDeg = hand === 'right' ? 240 : 300
  return device === 'phone'
    ? { heightMm: 280, offsetMm: 220, azimuthDeg, fieldOfView: 71.6, aspect }
    : { heightMm: 340, offsetMm: 250, azimuthDeg, fieldOfView: 61.7, aspect }
}

/**
 * A page point, seen by a pinhole camera in this pose aimed at the middle of the sheet, in frame coordinates.
 * For the stand-in without a camera, the corner pictures and the checks; a real fit only uses marked corners.
 */
export function seePagePoint(point: Point, page: Size, pose: Pose): Point {
  const turn = (pose.azimuthDeg * Math.PI) / 180
  const distance = Math.hypot(pose.offsetMm, pose.heightMm)
  const sin = pose.offsetMm / distance
  const cos = pose.heightMm / distance
  // On the table: how far right of the camera's line, and how far past the middle of the sheet along it.
  const x = point.x - page.width / 2
  const y = page.height / 2 - point.y
  const right = -x * Math.sin(turn) + y * Math.cos(turn)
  const away = -x * Math.cos(turn) - y * Math.sin(turn)
  const depth = distance + away * sin
  const focal = 0.5 / Math.tan((pose.fieldOfView * Math.PI) / 360)
  const width = pose.aspect >= 1 ? 1 : pose.aspect
  const height = pose.aspect >= 1 ? 1 / pose.aspect : 1
  return { x: 0.5 + (focal * right) / depth / width, y: 0.5 - (focal * away * cos) / depth / height }
}

export function seeSheet(size: PaperSize, orientation: PageOrientation, pose: Pose): Corners {
  const page = pageSize(size, orientation)
  const { width, height } = page
  return [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }]
    .map((corner) => seePagePoint(corner, page, pose)) as unknown as Corners
}

/** The little corner picture, in a square of `size`: where its badges and the child go. */
export const cornerMap = { size: 160, badge: 14, child: 9 } as const

export function cornerMapPoints(hand: Hand): { corners: readonly Point[]; child: Point } {
  // Centred, so the corner nearest the edge keeps its whole badge with either hand.
  const box = { x: 14, y: -16, width: 132, height: 176 }
  const corners = seeSheet('letter', 'portrait', recommendedPose(hand, 'phone'))
    .map(({ x, y }) => ({ x: box.x + x * box.width, y: box.y + y * box.height }))
  const child = { x: (corners[2].x + corners[3].x) / 2 + (hand === 'right' ? 18 : -18), y: (corners[2].y + corners[3].y) / 2 + 18 }
  return { corners, child }
}
