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
/** A drawing this big next to the picture it was made on stands by itself. */
const standsAlone = 0.65
/** So does one whose lines meet around this much of it, stripes and all. */
const closesIn = 0.33
/**
 * And so does a smaller one, from this much of it on, when its lines close in nearly as much of their own box as the picture's
 * do. A whole tracing does at any size, and so does one whole wing. Half a fish stays open where it stops.
 */
const smallest = 0.2
const asFull = 0.8
/** So does one with a gap that has this much of its inside well away from any mark. */
const opensUp = 0.12
const wellInside = 8

/** `cover`: 255 where there is paper. The rest is the box around it. */
export type PaperBody = { cover: Uint8Array; left: number; top: number; right: number; bottom: number }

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

/**
 * A border around every mark, and all that the marks close in, also when they stop short of each other by twice a reach. `far`:
 * how far each cell is from a mark. `within`: here a pocket may be narrow, since the picture says it is part of the drawing.
 */
function paperAround(far: Float32Array, helping: readonly number[] = [], within?: Uint8Array) {
  const cover = new Uint8Array(cells)
  for (let index = 0; index < cells; index += 1) if (far[index] <= paperBorder) cover[index] = 1
  fillHoles(cover)
  for (const reach of helping) {
    const open = new Uint8Array(cells)
    for (let index = 0; index < cells; index += 1) if (far[index] > reach) open[index] = 1
    floodFromEdge(open)
    const pocket = new Uint8Array(cells)
    let hasPocket = false
    for (let start = 0; start < cells; start += 1) {
      // Most outlines meet, and have their paper already.
      if (open[start] !== 1 || cover[start]) continue
      open[start] = 2
      const found = flood(open, [start])
      let [widest, inside] = [0, 0]
      for (const index of found) {
        widest = Math.max(widest, far[index])
        if (within?.[index]) inside += 1
      }
      if (widest < wideness * reach && inside * 2 < found.length) continue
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

/** How many cells have paper. `beyond`: only those further than this from a mark. */
function area(cover: Uint8Array, far?: Float32Array, beyond = 0) {
  let count = 0
  for (let index = 0; index < cells; index += 1) if (cover[index] && (!far || far[index] > beyond)) count += 1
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

/** How much the marks close in, with the lines between and around it. A line that stops short closes in nothing. */
function closedArea(far: Float32Array) {
  const open = new Uint8Array(cells)
  for (let index = 0; index < cells; index += 1) if (far[index] > 1) open[index] = 1
  floodFromEdge(open)
  const toClosed = distanceFrom((index) => open[index] === 1, pageGrid, pageGrid)
  let closed = 0
  for (let index = 0; index < cells; index += 1) if (toClosed[index] <= paperBorder) closed += 1
  return closed
}

/** The picture's own paper, how much its lines close in, and how much of their box that is. */
type Whole = { cover: Uint8Array; size: number; closed: number; fullness: number }

/** Whether the child's own marks are a drawing of their own, and not loose marks on the picture. */
function isOwnDrawing(drawn: Uint8Array, far: Float32Array, { size, closed: wholeClosed, fullness }: Whole) {
  if (area(drawn) >= standsAlone * size || area(drawn, far, wellInside) >= opensUp * size) return true
  const closed = closedArea(far)
  return closed >= closesIn * size || (closed >= smallest * wholeClosed && closed >= asFull * fullness * boxArea(far))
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
 * shapes, and the very same array when there are none.
 */
export type PictureUnder = { lines: Uint8Array; byHand: Uint8Array }

const toMarks = (alpha: Uint8Array) => distanceFrom((index) => alpha[index] >= 24, pageGrid, pageGrid)
/** Many drawings are made on the same picture. */
const wholes = new WeakMap<Uint8Array, Whole>()

function wholeOf(lines: Uint8Array) {
  const known = wholes.get(lines)
  if (known) return known
  const far = toMarks(lines)
  const cover = paperAround(far)
  const closed = closedArea(far)
  const whole = { cover, size: area(cover), closed, fullness: closed / Math.max(1, boxArea(far)) }
  wholes.set(lines, whole)
  return whole
}

/**
 * `marks`: how solid the drawing is in each cell of the page, row by row. Null when there is nothing in it. A child who drew
 * the fish gets the fish they drew, at its own size and place. The picture's own shape only holds loose marks and Fill's colors
 * together, so those are still one fish (#267).
 */
export function paperBody(marks: Uint8Array, picture?: PictureUnder): PaperBody | null {
  const far = toMarks(marks)
  if (far[0] === Infinity) return null
  if (!picture) return boxed(paperAround(far, reaches))
  const { lines, byHand } = picture
  const whole = wholeOf(lines)
  const farByHand = byHand === marks ? far : toMarks(byHand)
  // A few small marks can't be a drawing of their own.
  if (boxArea(farByHand) >= opensUp * whole.size) {
    const drawn = paperAround(farByHand, reachesOnPicture, whole.cover)
    // Its Fill and shapes come along whole, also where they go over its lines: a child's color is never cut off.
    if (isOwnDrawing(drawn, farByHand, whole)) return boxed(byHand === marks ? drawn : paperAround(far, reachesOnPicture, whole.cover))
  }
  return boxed(paperAround(toMarks(marks.map((value, index) => Math.max(value, lines[index])))))
}
