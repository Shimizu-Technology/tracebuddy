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
  /** Where its separate round parts are: eyes, and also spots and buttons. */
  dots: Box[]
}

type Box = { left: number; top: number; width: number; height: number }
/** `piece`: its pixels, on a `pictureGrid` page. */
type Mark = Box & { piece: number[] }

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
  const dots: Box[] = []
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
    const box = { left, top, width: right - left + 1, height: bottom - top + 1 }
    if (right - left > widest || bottom - top > widest || !isRound(piece, box)) continue
    dots.push(box)
    if (!isSolid(piece, box)) continue
    // The soft edge just outside the part comes along, so an eye is as smooth as it was on the page.
    for (const index of piece) {
      const x = index % size
      for (const near of [index, x > 0 ? index - 1 : -1, x < size - 1 ? index + 1 : -1, index - size, index + size]) {
        if (near >= 0 && near < solids.length) solids[near] = rgba[near * 4 + 3]
      }
    }
  }
  return { grid, solids, dots }
}

/** Whether a piece is round when its holes are filled, like a dot or a ring. */
const isRound = (piece: number[], box: Box) => roundPiece(piece, box) !== null

function roundPiece(piece: number[], box: Box) {
  if (Math.min(box.width, box.height) < thinnest * 2 - 1) return null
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
  const whole = fill(ink)
  const wholeDepth = distanceFrom((index) => !whole.filled[index], width, height).reduce((deepest, value) => Math.max(deepest, value), 0)
  return wholeDepth < roundness * Math.sqrt(whole.area) ? null : { ink, width, height, fill, whole }
}

/** Whether a piece is an eye, a nose or a dot, and not lines. An eye counts whole, with its rim and sparkle. */
function isSolid(piece: number[], box: Box) {
  const round = roundPiece(piece, box)
  if (!round) return false
  const { ink, width, height, fill, whole } = round
  const depth = distanceFrom((index) => !ink[index], width, height)
  const middle = depth.reduce((deepest, value, index) => value > depth[deepest] ? index : deepest, 0)
  if (depth[middle] < thinnest) return false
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
 * child's marks that no Fill covers, premultiplied, on a `pictureGrid` page. `cover`: the paper, in paperBody's grid. `own`: for
 * a drawing on its own paper, those marks without shapes, and the picture's `dots`. Once a child draws an
 * eye of their own, all its eyes are theirs, wherever they are.
 */
export function missingSolids(solids: Uint8Array, marks: Uint8Array, cover: Uint8Array, own?: { marks: Uint8Array; dots: Box[] } | null) {
  const kept = solids.slice()
  const seen = new Uint8Array(solids.length)
  const parts: number[][] = []
  const onPaper = (index: number) =>
    cover[Math.floor(Math.floor(index / pictureGrid) * pageGrid / pictureGrid) * pageGrid + Math.floor(index % pictureGrid * pageGrid / pictureGrid)] > 0
  for (let start = 0; start < solids.length; start += 1) {
    if (!solids[start] || seen[start]) continue
    const part = spread(start, (index) => solids[index] > 0, pictureGrid, pictureGrid)
    for (const index of part) seen[index] = 1
    parts.push(part)
  }
  const isReplaced = own && ownEyes(parts.map(boxOf), roundMarks(own.marks), own.dots)
  parts.forEach((part, number) => {
    if (!part.every(onPaper) || hasOwnMark(part, marks) || isReplaced?.[number]) for (const index of part) kept[index] = 0
  })
  return kept
}

/** The child's own eye is no further from the picture's than this share of the page, and at most this many times as big. */
const eyeReach = pictureGrid * 0.25
const eyeGrowth = 2.5

/** A round mark this near one of the picture's spots, and no more than twice as big or small, is that spot, traced. */
const traceReach = pictureGrid * 0.04

const apart = (one: Box, other: Box) => Math.hypot(
  one.left + one.width / 2 - other.left - other.width / 2, one.top + one.height / 2 - other.top - other.height / 2,
)
const sizeOf = ({ width, height }: Box) => Math.max(width, height)

const middleOf = ({ left, top, width, height }: Box) => [left + width / 2, top + height / 2]
const holdsMiddle = (box: Box, other: Box) => {
  const [x, y] = middleOf(other)
  return x > box.left && x < box.left + box.width && y > box.top && y < box.top + box.height
}
/** Whether this eye would show in the hole of a mark. */
function goesAround(mark: Mark, eye: Box) {
  const [x, y] = middleOf(eye).map(Math.floor)
  return holdsMiddle(mark, eye) && !mark.piece.includes(y * pictureGrid + x)
}

/**
 * Which of the picture's eyes the child's round marks take the place of. A mark most like one of them is that eye. One most
 * like another round part of the picture is that part, traced. Any other of about an eye's size, near one, is an eye of the
 * child's own, and then they all are.
 */
function ownEyes(eyes: Box[], marks: Mark[], dots: Box[]) {
  const isReplaced = eyes.map(() => false)
  const isThe = (dot: Box, eye: Box) => apart(dot, eye) <= 3 && Math.abs(sizeOf(dot) - sizeOf(eye)) <= 4
  for (const mark of marks) {
    const unlike = (dot: Box) => apart(dot, mark) + Math.abs(sizeOf(dot) - sizeOf(mark))
    // A dab in the middle of an eye is that eye, however small.
    const [over] = dots
      .filter((dot) => apart(dot, mark) <= traceReach && sizeOf(mark) <= 2 * sizeOf(dot)
        && (sizeOf(dot) <= 2 * sizeOf(mark) || eyes.some((eye) => isThe(dot, eye))))
      .sort((one, other) => unlike(one) - unlike(other))
    // The ring around an eye is only traced by a ring around it. Anything else there is the eye.
    const isOver = (eye: Box) => over !== undefined && (isThe(over, eye) || (holdsMiddle(over, eye) && !goesAround(mark, eye)))
    const isOwn = !over
      && eyes.some((eye) => sizeOf(mark) <= sizeOf(eye) * eyeGrowth + pictureGrid * 0.02 && apart(mark, eye) <= eyeReach)
    eyes.forEach((eye, number) => { isReplaced[number] ||= isOwn || isOver(eye) })
  }
  return isReplaced
}

function boxOf(piece: number[]): Box {
  let [left, right, top, bottom] = [pictureGrid, 0, pictureGrid, 0]
  for (const index of piece) {
    const [x, y] = [index % pictureGrid, Math.floor(index / pictureGrid)]
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  return { left, top, width: right - left + 1, height: bottom - top + 1 }
}

/** Every separate round mark of one color on a page, no wider than a picture's solid part can be. */
function roundMarks(marks: Uint8Array): Mark[] {
  const seen = new Uint8Array(pictureGrid * pictureGrid)
  const channel = (index: number, offset: number) => marks[index * 4 + offset] + 255 - marks[index * 4 + 3]
  const dots: Mark[] = []
  for (let start = 0; start < seen.length; start += 1) {
    if (seen[start] || marks[start * 4 + 3] < 24) continue
    const [red, green, blue] = [channel(start, 0), channel(start, 1), channel(start, 2)]
    const piece = [start]
    seen[start] = 1
    for (let next = 0; next < piece.length; next += 1) {
      const index = piece[next]
      const x = index % pictureGrid
      for (const near of [x > 0 ? index - 1 : -1, x < pictureGrid - 1 ? index + 1 : -1, index - pictureGrid, index + pictureGrid]) {
        if (near < 0 || near >= seen.length || seen[near] || marks[near * 4 + 3] < 24) continue
        if (Math.abs(channel(near, 0) - red) + Math.abs(channel(near, 1) - green) + Math.abs(channel(near, 2) - blue) >= otherColor) continue
        seen[near] = 1
        piece.push(near)
      }
    }
    const box = boxOf(piece)
    if (sizeOf(box) <= widest && isRound(piece, box)) dots.push({ ...box, piece })
  }
  return dots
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
