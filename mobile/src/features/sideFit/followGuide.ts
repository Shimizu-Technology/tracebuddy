import type { NativeFollow } from '../../../modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import { fitArt } from '../paper/paperModel'
import type { PageOrientation, Point } from '../paper/paperModel'
import { pageSize } from './sideFitGeometry'
import type { PaperSize } from './sideFitGeometry'
import type { Outline } from './warpSvg'

// What the native view needs to follow the sheet and draw the Fish itself (#119): numbers only. The Fish is the same
// centred square of line art PageGuide lays on the page (FitOverlay.tsx), as outlines from 0 to 1 across and down the
// page, so the upright page's own passes draw exactly what the screen would.

/** `#rrggbb` as red, green and blue from 0 to 1. */
export function inkNumbers(hex: string): number[] {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) throw new Error(`${hex} is not a colour`)
  return match.slice(1).map((part) => parseInt(part, 16) / 255)
}

/** The Fish's outlines on the page, 0 to 1: per path, each outline's point count, then its x and y pairs. */
export function guideNumbers(outlines: Outline[][], page: { width: number; height: number }): number[][] {
  const art = fitArt(page)
  const place = ({ x, y }: Point) => [((page.width - art.width) / 2 + x * art.width) / page.width, ((page.height - art.height) / 2 + y * art.height) / page.height]
  return outlines.map((path) => path.filter((outline) => outline.length >= 3).flatMap((outline) => [outline.length, ...outline.flatMap(place)]))
}

/** The follow request for one run, from the fit the grown-up confirmed. */
export function followRequest({ session, corners, size, orientation, outlines, fade, ink }: {
  session: number
  corners: readonly Point[]
  size: PaperSize
  orientation: PageOrientation
  outlines: Outline[][]
  fade: number
  ink: string
}): NativeFollow {
  const page = pageSize(size, orientation)
  return {
    session,
    corners: corners.flatMap(({ x, y }) => [x, y]),
    page: [page.width, page.height],
    guide: guideNumbers(outlines, page),
    fade,
    ink: inkNumbers(ink),
  }
}
