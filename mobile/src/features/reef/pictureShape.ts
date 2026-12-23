import { fillResolution, guideBarriers } from '../draw/floodFill'
import { pageGrid } from './paperBody'

/**
 * What the reef takes from the picture a child colored: its shape, for cutting the paper, and its solid parts, such as eyes
 * and noses. Its lines are never drawn (#261). Without this, a picture colored with Fill is a few loose patches.
 */
export type PictureShape = {
  /** Where the picture is, in paperBody's grid. */
  grid: Uint8Array
  /** How solid each eye, nose or button is, on a `pictureGrid` page. Everything else is 0. */
  solids: Uint8Array
}

export const pictureGrid = fillResolution
/** A solid part is separate and no wider than this share of the page. */
const widest = pictureGrid * 0.22
/** From edge to middle, its thickest spot is at least this many pixels. */
const thinnest = 4
/** That spot is this much of its own size, and this much of the whole piece. A pupil is; a ring, or the stem on an apple's outline, is not. */
const solidity = 0.24
const share = 0.15
/** And the piece is round, from edge to middle over the root of its area. A circle is 0.56 and a smile about 0.25. */
const roundness = 0.39

/** `rgba`: the picture's line art, unpremultiplied, on a `pictureGrid` page. */
export function pictureShape(rgba: Uint8Array): PictureShape {
  const ink = guideBarriers(rgba)
  const size = pictureGrid
  const grid = new Uint8Array(pageGrid * pageGrid)
  const solids = new Uint8Array(size * size)
  const seen = new Uint8Array(size * size)
  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || seen[start]) continue
    // One separate piece of line art.
    const piece = [start]
    seen[start] = 1
    let [left, right, top, bottom] = [size, 0, size, 0]
    for (let next = 0; next < piece.length; next += 1) {
      const x = piece[next] % size
      const y = Math.floor(piece[next] / size)
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
      grid[Math.floor(y * pageGrid / size) * pageGrid + Math.floor(x * pageGrid / size)] = 255
      for (let toY = Math.max(0, y - 1); toY <= Math.min(size - 1, y + 1); toY += 1) {
        for (let toX = Math.max(0, x - 1); toX <= Math.min(size - 1, x + 1); toX += 1) {
          const index = toY * size + toX
          if (!ink[index] || seen[index]) continue
          seen[index] = 1
          piece.push(index)
        }
      }
    }
    if (right - left > widest || bottom - top > widest || !isSolid(piece, { left, top, width: right - left + 1, height: bottom - top + 1 })) continue
    // The soft edge just outside the part comes along, so an eye is as smooth as it was on the page.
    for (const index of piece) {
      for (const near of [index, index - 1, index + 1, index - size, index + size]) if (near >= 0 && near < solids.length) solids[near] = rgba[near * 4 + 3]
    }
  }
  return { grid, solids }
}

type Box = { left: number; top: number; width: number; height: number }

/** Whether a piece is an eye, a nose or a dot, and not lines. An eye counts whole, with its rim and sparkle. */
function isSolid(piece: number[], box: Box) {
  if (Math.min(box.width, box.height) < thinnest * 2 - 1) return false
  // One empty pixel on every side.
  const [width, height] = [box.width + 2, box.height + 2]
  const ink = new Uint8Array(width * height)
  for (const index of piece) ink[(Math.floor(index / pictureGrid) - box.top + 1) * width + index % pictureGrid - box.left + 1] = 1
  /** The same shape without its holes. */
  const fill = (shape: Uint8Array) => {
    const filled = new Uint8Array(width * height).fill(1)
    for (const index of spread(0, (index) => !shape[index], width, height)) filled[index] = 0
    return { filled, area: filled.reduce((sum, value) => sum + value, 0) }
  }
  const depth = distanceFrom((index) => !ink[index], width, height)
  const middle = depth.reduce((deepest, value, index) => value > depth[deepest] ? index : deepest, 0)
  if (depth[middle] < thinnest) return false
  const whole = fill(ink)
  const wholeDepth = distanceFrom((index) => !whole.filled[index], width, height).reduce((deepest, value) => Math.max(deepest, value), 0)
  if (wholeDepth < roundness * Math.sqrt(whole.area)) return false
  // The thickest spot, shaved down to its middle and grown back so no line joined to it counts.
  const grown = distanceFrom((index) => depth[index] >= depth[middle] / 2, width, height)
  const spot = new Uint8Array(width * height)
  for (const index of spread(middle, (index) => ink[index] === 1 && grown[index] < depth[middle] / 2, width, height)) spot[index] = 1
  const { area } = fill(spot)
  return depth[middle] >= solidity * Math.sqrt(area) && area >= share * whole.area
}

/** How far each pixel is from the nearest one that `isHere`, to within a few percent. */
function distanceFrom(isHere: (index: number) => boolean, width: number, height: number) {
  const far = new Float32Array(width * height)
  for (let index = 0; index < far.length; index += 1) far[index] = isHere(index) ? 0 : Infinity
  const pass = (index: number, step: number) => {
    const x = index % width
    const row = index - step * width
    let near = far[index]
    if (step > 0 ? x > 0 : x < width - 1) near = Math.min(near, far[index - step] + 1)
    if (row >= 0 && row < far.length) {
      near = Math.min(near, far[row] + 1)
      if (x > 0) near = Math.min(near, far[row - 1] + Math.SQRT2)
      if (x < width - 1) near = Math.min(near, far[row + 1] + Math.SQRT2)
    }
    far[index] = near
  }
  for (let index = 0; index < far.length; index += 1) pass(index, 1)
  for (let index = far.length - 1; index >= 0; index -= 1) pass(index, -1)
  return far
}

/** Every pixel reached from `start`, side to side and up and down, without leaving what `isOpen`. */
function spread(start: number, isOpen: (index: number) => boolean, width: number, height: number) {
  const reached = new Uint8Array(width * height)
  const found = [start]
  reached[start] = 1
  for (let next = 0; next < found.length; next += 1) {
    const index = found[next]
    const x = index % width
    for (const near of [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, index - width, index + width]) {
      if (near < 0 || near >= reached.length || reached[near] || !isOpen(near)) continue
      reached[near] = 1
      found.push(near)
    }
  }
  return found
}
