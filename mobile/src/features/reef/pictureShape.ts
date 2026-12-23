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
/** A solid part is separate, no wider than this share of the page, and at least this thick from edge to middle. */
const widest = pictureGrid * 0.22
const thickest = 6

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
    if (right - left > widest || bottom - top > widest || !isThick(piece, ink, size)) continue
    // The soft edge just outside the piece comes along, so an eye is as smooth as it was on the page.
    for (const index of piece) {
      for (const near of [index, index - 1, index + 1, index - size, index + size]) if (near >= 0 && near < solids.length) solids[near] = rgba[near * 4 + 3]
    }
  }
  return { grid, solids }
}

/** Whether a square of ink fits inside the piece somewhere. Lines are too thin for one. */
function isThick(piece: number[], ink: Uint8Array, size: number) {
  return piece.some((index) => {
    const x = index % size
    const y = Math.floor(index / size)
    const reach = Math.round(thickest * 0.75)
    if (x < reach || y < reach || x >= size - reach || y >= size - reach) return false
    for (let dy = -reach; dy <= reach; dy += 1) {
      for (let dx = -reach; dx <= reach; dx += 1) if (!ink[index + dy * size + dx]) return false
    }
    return true
  })
}
