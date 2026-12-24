import { fillResolution, guideBarriers } from '../draw/floodFill'
import { distanceFrom } from './distance'
import { pageGrid } from './paperBody'

/**
 * What the reef takes from the picture under a drawing: its shape, which holds a picture colored with Fill together, and its
 * solid parts, such as eyes and noses. Its lines are never drawn (#261).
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
      const x = index % size
      for (const near of [index, x > 0 ? index - 1 : -1, x < size - 1 ? index + 1 : -1, index - size, index + size]) {
        if (near >= 0 && near < solids.length) solids[near] = rgba[near * 4 + 3]
      }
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

/** Two colors this far apart, over red, green and blue together, are different marks. A crossing in one marker is not. */
const otherColor = 180

/**
 * The picture's eyes that a drawing still needs: none off its paper, and none where the child drew their own. `marks`: the
 * child's marks without Fill, premultiplied, on a `pictureGrid` page. `cover`: the paper, in paperBody's grid.
 */
export function missingSolids(solids: Uint8Array, marks: Uint8Array, cover: Uint8Array) {
  const kept = solids.slice()
  const seen = new Uint8Array(solids.length)
  const onPaper = (index: number) =>
    cover[Math.floor(Math.floor(index / pictureGrid) * pageGrid / pictureGrid) * pageGrid + Math.floor(index % pictureGrid * pageGrid / pictureGrid)] > 0
  for (let start = 0; start < solids.length; start += 1) {
    if (!solids[start] || seen[start]) continue
    const part = spread(start, (index) => solids[index] > 0, pictureGrid, pictureGrid)
    for (const index of part) seen[index] = 1
    if (!part.every(onPaper) || hasOwnMark(part, marks)) for (const index of part) kept[index] = 0
  }
  return kept
}

/** The child's marks that Fill hasn't covered since. Both are premultiplied pixels of the same page. */
export function stillSeen(byHand: Uint8Array, all: Uint8Array) {
  const seen = byHand.slice()
  for (let pixel = 0; pixel < seen.length; pixel += 4) {
    if (!seen[pixel + 3]) continue
    let change = 0
    for (let offset = 0; offset < 3; offset += 1) change += Math.abs(all[pixel + offset] - byHand[pixel + offset])
    if (change >= otherColor / 2) seen.fill(0, pixel, pixel + 4)
  }
  return seen
}

/** Whether the child put a mark of its own around here: one that starts and ends near this part, and isn't coloring in. */
function hasOwnMark(part: number[], marks: Uint8Array) {
  const [xs, ys] = [part.map((index) => index % pictureGrid), part.map((index) => Math.floor(index / pictureGrid))]
  const extent = (values: number[]) => {
    const [from, to] = values.reduce(([low, high], value) => [Math.min(low, value), Math.max(high, value)], [pictureGrid, 0])
    const around = Math.max(14, (to - from) * 0.6)
    return [Math.max(0, Math.floor(from - around)), Math.min(pictureGrid - 1, Math.ceil(to + around))]
  }
  const [[left, right], [top, bottom]] = [extent(xs), extent(ys)]
  const [width, height] = [right - left + 1, bottom - top + 1]
  const at = (index: number) => ((top + Math.floor(index / width)) * pictureGrid + left + index % width) * 4
  /** On white paper, since a see-through marker is lighter there. */
  const channel = (pixel: number, offset: number) => marks[pixel + offset] + 255 - marks[pixel + 3]
  const isMark = (index: number) => marks[at(index) + 3] >= 24
  const seen = new Uint8Array(width * height)
  for (let start = 0; start < seen.length; start += 1) {
    if (seen[start] || !isMark(start)) continue
    const color = at(start)
    const isSame = (index: number) => isMark(index)
      && [0, 1, 2].reduce((sum, offset) => sum + Math.abs(channel(at(index), offset) - channel(color, offset)), 0) < otherColor
    const mark = new Set(spread(start, isSame, width, height))
    let [leaves, isThick] = [false, false]
    for (const index of mark) {
      seen[index] = 1
      const [x, y] = [index % width, Math.floor(index / width)]
      // At the edge of the page a mark ends.
      leaves ||= (x === 0 && left > 0) || (y === 0 && top > 0)
        || (x === width - 1 && right < pictureGrid - 1) || (y === height - 1 && bottom < pictureGrid - 1)
      // A soft edge between two colors is only a pixel or two.
      isThick ||= [1, 2, width, width + 1, width + 2, 2 * width, 2 * width + 1, 2 * width + 2].every((step) => mark.has(index + step))
    }
    if (isThick && !leaves) return true
  }
  return false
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
