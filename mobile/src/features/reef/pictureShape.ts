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
/** From its edge to its middle it is at least this many pixels, and this share of its size: a pupil is, a ring or an apple's outline is not. */
const thinnest = 4
const solidity = 0.24
/** And it fills this share of the piece it is in: a pupil fills its eye, a stem does not fill its apple. */
const share = 0.15
/** The widest gap a sparkle leaves in a pupil's rim, as a share of the pupil's thickness. */
const gap = 0.8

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
    if (right - left > widest || bottom - top > widest) continue
    // The soft edge just outside the part comes along, so an eye is as smooth as it was on the page.
    for (const index of solidPart(piece, { left, top, width: right - left + 1, height: bottom - top + 1 })) {
      for (const near of [index, index - 1, index + 1, index - size, index + size]) if (near >= 0 && near < solids.length) solids[near] = rgba[near * 4 + 3]
    }
  }
  return { grid, solids }
}

type Box = { left: number; top: number; width: number; height: number }

/** The thick middle of a piece, such as the pupil without its eyelid and lashes. Nothing if the piece is only lines. */
function solidPart(piece: number[], box: Box) {
  const thinSide = Math.min(box.width, box.height)
  if (thinSide < thinnest * 2 - 1) return []
  // Room around the piece, so nothing below meets the edge.
  const room = Math.ceil(thinSide / 2) + 1
  const [width, height] = [box.width + room * 2, box.height + room * 2]
  const ink = new Uint8Array(width * height)
  for (const index of piece) ink[(Math.floor(index / pictureGrid) - box.top + room) * width + index % pictureGrid - box.left + room] = 1
  const depth = distanceFrom((index) => !ink[index], width, height)
  const middle = depth.reduce((deepest, value, index) => value > depth[deepest] ? index : deepest, 0)
  const thickness = depth[middle]
  if (thickness < thinnest) return []
  // Shaved down to its middle and grown back, a line joined to the part is gone and the part is not.
  const grown = distanceFrom((index) => depth[index] >= thickness / 2, width, height)
  const part = spread(middle, (index) => ink[index] === 1 && grown[index] < thickness / 2, width, height)
  const inPart = new Uint8Array(width * height)
  for (const index of part) inPart[index] = 1
  const filled = (inside: Uint8Array) => width * height - spread(0, (index) => !inside[index], width, height).length
  const size = filled(inPart)
  if (thickness < solidity * Math.sqrt(size) || size < share * filled(ink)) return []
  // The sparkle in an eye leaves a rim too thin to survive that. An eye that is nearly all pupil comes whole. In any other,
  // close the gap the sparkle left and take the ink there back.
  if (part.length > piece.length * 0.7) return piece
  const beyond = distanceFrom((index) => inPart[index] === 1, width, height)
  const open = distanceFrom((index) => beyond[index] > thickness * gap, width, height)
  return Array.from(ink.keys()).filter((index) => ink[index] && (inPart[index] || open[index] > thickness * gap))
    .map((index) => (Math.floor(index / width) + box.top - room) * pictureGrid + index % width + box.left - room)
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
