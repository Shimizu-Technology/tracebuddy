import { distanceFrom } from './distance'

/** The paper a drawing is lifted off with: a narrow border around every mark, and whatever those marks close in. */
export const pageGrid = 200
/** Border width in grid cells. */
export const paperBorder = 3
/** An outline whose two ends are this close, in half cells, still holds paper. A drawing over a picture gets more help. */
const reaches = [5, 8]
const reachesOnPicture = [...reaches, 11, 14]
/**
 * Its inside has to be this many times as wide as half the gap. A body with a gap is; the inside of a word's letters, or the
 * water between two of them or under a seahorse's chin, is not.
 */
const wideness = 3
/** A piece this small next to the biggest one is a stray dash, or a short stroke of an outline. */
const stray = 0.12
/** Marks that hold together over this much of the picture are the child's own drawing. A few loose lines or one small fin are less. */
const ownFrom = 0.15

/** `cover`: 255 where there is paper. The box is around it. `isOwn`: cut to what the child drew on a picture, not to the picture. */
export type PaperBody = { cover: Uint8Array; left: number; top: number; right: number; bottom: number; isOwn?: boolean }

const cells = pageGrid * pageGrid

/** Joins every open cell side to side and up and down with those in `found`, from place `next` on. 1 in `open` is open, and 2 is reached. */
function flood(open: Uint8Array, found: number[], next = 0) {
  for (; next < found.length; next += 1) {
    const index = found[next]
    const x = index % pageGrid
    if (x > 0 && open[index - 1] === 1) { open[index - 1] = 2; found.push(index - 1) }
    if (x < pageGrid - 1 && open[index + 1] === 1) { open[index + 1] = 2; found.push(index + 1) }
    if (index >= pageGrid && open[index - pageGrid] === 1) { open[index - pageGrid] = 2; found.push(index - pageGrid) }
    if (index < cells - pageGrid && open[index + pageGrid] === 1) { open[index + pageGrid] = 2; found.push(index + pageGrid) }
  }
  return found
}

/** Reaches everything open that is joined to the edge of the page. What stays 1 is closed in. */
function floodFromEdge(open: Uint8Array) {
  const found: number[] = []
  for (let step = 0; step < pageGrid; step += 1) {
    for (const index of [step, cells - pageGrid + step, step * pageGrid, step * pageGrid + pageGrid - 1]) {
      if (open[index] !== 1) continue
      open[index] = 2
      found.push(index)
    }
  }
  flood(open, found)
}

function fillHoles(cover: Uint8Array) {
  const water = cover.map((value) => 1 - value)
  floodFromEdge(water)
  for (let index = 0; index < cells; index += 1) if (water[index] === 1) cover[index] = 1
}

/** Each piece of paper, as its cells. */
function piecesOf(cover: Uint8Array) {
  const open = cover.slice()
  const pieces: number[][] = []
  for (let start = 0; start < cells; start += 1) {
    if (open[start] !== 1) continue
    open[start] = 2
    pieces.push(flood(open, [start]))
  }
  return pieces
}

const biggest = (pieces: number[][]) => pieces.reduce((most, { length }) => Math.max(most, length), 0)

/** How far each cell is from the drawing without its stray dashes. Null when there are none. */
function farFromDrawing(far: Float32Array, cover: Uint8Array) {
  const pieces = piecesOf(cover)
  const least = stray * biggest(pieces)
  const strays = pieces.filter(({ length }) => length < least)
  if (!strays.length) return null
  const isStray = new Uint8Array(cells)
  for (const piece of strays) for (const index of piece) isStray[index] = 1
  return distanceFrom((index) => far[index] === 0 && !isStray[index], pageGrid, pageGrid)
}

/**
 * A border around every mark, and all that the marks close in, also when they stop short of each other by twice a reach.
 * `far`: how far each cell is from a mark. `within`: here a pocket may be narrow, since the picture says it is part of the drawing.
 */
function paperAround(far: Float32Array, helping: readonly number[] = [], within?: Uint8Array) {
  const cover = new Uint8Array(cells)
  for (let index = 0; index < cells; index += 1) if (far[index] <= paperBorder) cover[index] = 1
  fillHoles(cover)
  const farFromMain = helping.length ? farFromDrawing(far, cover) : null
  for (const reach of helping) {
    const open = new Uint8Array(cells)
    for (let index = 0; index < cells; index += 1) if (far[index] > reach) open[index] = 1
    floodFromEdge(open)
    // What stays open to the edge of the page when the strays are not there.
    const openToMain = farFromMain && Uint8Array.from(farFromMain, (away) => away > reach ? 1 : 0)
    if (openToMain) floodFromEdge(openToMain)
    const pocket = new Uint8Array(cells)
    let hasPocket = false
    for (let start = 0; start < cells; start += 1) {
      // Most outlines meet, and have their paper already.
      if (open[start] !== 1 || cover[start]) continue
      open[start] = 2
      const found = flood(open, [start])
      let [widest, inside, needsStray] = [0, 0, false]
      for (const index of found) {
        widest = Math.max(widest, far[index])
        if (within?.[index]) inside += 1
        needsStray ||= openToMain?.[index] === 2
      }
      // Short strokes can close a body. The narrow water between a drawing and a stray dash is not one, wherever the picture is.
      if (widest < wideness * reach && (needsStray || inside * 2 < found.length)) continue
      hasPocket = true
      for (const index of found) pocket[index] = 1
    }
    if (!hasPocket) continue
    // It grows back to the marks around it, and no further out through the gap.
    const toPocket = distanceFrom((index) => pocket[index] === 1, pageGrid, pageGrid)
    for (let index = 0; index < cells; index += 1) if (toPocket[index] <= reach) cover[index] = 1
    fillHoles(cover)
  }
  return cover
}

/** How many cells have paper. `without`: not those that have it here too. */
function area(cover: Uint8Array, without?: Uint8Array) {
  let count = 0
  for (let index = 0; index < cells; index += 1) if (cover[index] && !without?.[index]) count += 1
  return count
}

/** The most that marks could cover: their box and its border. */
function boxArea(far: Float32Array) {
  let [left, top, right, bottom] = [pageGrid, pageGrid, 0, 0]
  for (let index = 0; index < cells; index += 1) {
    if (far[index] > paperBorder) continue
    const [x, y] = [index % pageGrid, Math.floor(index / pageGrid)]
    if (x < left) left = x
    if (x >= right) right = x + 1
    if (y < top) top = y
    bottom = y + 1
  }
  return Math.max(0, right - left) * Math.max(0, bottom - top)
}

function boxed(cover: Uint8Array): PaperBody | null {
  let [left, top, right, bottom] = [pageGrid, pageGrid, 0, 0]
  cover.forEach((value, index) => {
    if (!value) return
    const [x, y] = [index % pageGrid, Math.floor(index / pageGrid)]
    left = Math.min(left, x)
    right = Math.max(right, x + 1)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y + 1)
  })
  return right ? { cover: cover.map((value) => value * 255), left, top, right, bottom } : null
}

/**
 * The picture a drawing was made on, in the same cells. `lines`: its line art. `byHand`: what the child drew, without Fill and
 * shapes, and the very same array when there are none. `filled`: only the Fill, if there is any.
 */
export type PictureUnder = { lines: Uint8Array; byHand: Uint8Array; filled?: Uint8Array | null }

const toMarks = (alpha: Uint8Array) => distanceFrom((index) => alpha[index] >= 24, pageGrid, pageGrid)
/** Many drawings are made on the same picture. */
const wholes = new WeakMap<Uint8Array, { cover: Uint8Array; size: number }>()

function wholeOf(lines: Uint8Array) {
  const known = wholes.get(lines)
  if (known) return known
  const cover = paperAround(toMarks(lines))
  const whole = { cover, size: area(cover) }
  wholes.set(lines, whole)
  return whole
}

/**
 * `marks`: how solid the drawing is in each cell of the page, row by row. Null when there is nothing in it. A child who drew
 * the fish gets the fish they drew, at its own size and place, finished or not. The picture's own shape only holds together a few
 * loose marks, and the colors of a child who tapped Fill on the picture itself (#267).
 */
export function paperBody(marks: Uint8Array, picture?: PictureUnder): PaperBody | null {
  const far = toMarks(marks)
  if (far[0] === Infinity) return null
  if (!picture) return boxed(paperAround(far, reaches))
  const { lines, byHand, filled } = picture
  const whole = wholeOf(lines)
  const least = ownFrom * whole.size
  const farByHand = byHand === marks ? far : toMarks(byHand)
  if (boxArea(farByHand) >= least) {
    const drawn = paperAround(farByHand, reachesOnPicture, whole.cover)
    const isOnPicture = filled && area(paperAround(toMarks(filled)), drawn) >= least
    // Its Fill and shapes come along whole, also where they go over its lines: a child's color is never cut off.
    if (biggest(piecesOf(drawn)) >= least && !isOnPicture) {
      const body = boxed(byHand === marks ? drawn : paperAround(far, reachesOnPicture, whole.cover))
      return body && { ...body, isOwn: true }
    }
  }
  return boxed(paperAround(toMarks(marks.map((value, index) => Math.max(value, lines[index])))))
}
