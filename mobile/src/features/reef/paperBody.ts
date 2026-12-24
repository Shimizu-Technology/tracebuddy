import { distanceFrom } from './distance'

/** The paper a drawing is lifted off with: a narrow border around every mark, and whatever those marks close in. */
export const pageGrid = 200
/** Border width in grid cells. */
export const paperBorder = 3
/** An outline whose two ends are this close, in half cells, still holds paper. A drawing over a picture gets more help. */
const reaches = [5, 8]
const reachesOnPicture = [...reaches, 11, 14]
/** That paper has to be this share of a free drawing's box. A child's own circle is; the inside of a letter C is not. */
const worthClosing = 0.25
/** A drawing this big next to the picture it was made on stands by itself. */
const standsAlone = 0.65

/** `cover`: 255 where there is paper. The rest is the box around it. */
export type PaperBody = { cover: Uint8Array; left: number; top: number; right: number; bottom: number }

const isMark = (alpha: Uint8Array) => (index: number) => alpha[index] >= 24
const area = (cover: Uint8Array) => cover.reduce((sum, value) => sum + value, 0)

/** Every cell joined to one in `from` without leaving what `isOpen`, side to side and up and down. Marks them in `reached`. */
function flood(from: readonly number[], isOpen: (index: number) => boolean, reached: Uint8Array) {
  const found: number[] = []
  const visit = (index: number) => {
    if (reached[index] || !isOpen(index)) return
    reached[index] = 1
    found.push(index)
  }
  from.forEach(visit)
  for (let next = 0; next < found.length; next += 1) {
    const index = found[next]
    const x = index % pageGrid
    if (x > 0) visit(index - 1)
    if (x < pageGrid - 1) visit(index + 1)
    if (index >= pageGrid) visit(index - pageGrid)
    if (index < pageGrid * (pageGrid - 1)) visit(index + pageGrid)
  }
  return found
}

const pageEdge = Array.from({ length: pageGrid }, (_, step) => [step, (pageGrid - 1) * pageGrid + step, step * pageGrid, step * pageGrid + pageGrid - 1]).flat()

/**
 * A border around every mark, and all that the marks close in, also when they stop short of each other by twice a reach.
 * `within`: a gap is only closed around paper that is mostly in here, so the water under a seahorse's chin stays water.
 */
function paperAround(far: Float32Array, helping: readonly number[] = [], within?: Uint8Array) {
  const cover = Uint8Array.from(far, (distance) => distance <= paperBorder ? 1 : 0)
  const fillHoles = () => {
    const water = new Uint8Array(cover.length)
    flood(pageEdge, (index) => !cover[index], water)
    water.forEach((isWater, index) => { if (!isWater) cover[index] = 1 })
  }
  fillHoles()
  for (const reach of helping) {
    const isOpen = (index: number) => far[index] > reach
    const seen = new Uint8Array(cover.length)
    flood(pageEdge, isOpen, seen)
    const pocket = new Uint8Array(cover.length)
    let hasPocket = false
    for (let start = 0; start < seen.length; start += 1) {
      // Most outlines meet, and have their paper already.
      if (cover[start] || seen[start] || !isOpen(start)) continue
      const cells = flood([start], isOpen, seen)
      if (within && cells.filter((index) => within[index]).length < cells.length / 2) continue
      hasPocket = true
      for (const index of cells) pocket[index] = 1
    }
    if (!hasPocket) continue
    // It grows back to the marks around it, and no further out through the gap.
    const toPocket = distanceFrom((index) => pocket[index] === 1, pageGrid, pageGrid)
    toPocket.forEach((distance, index) => { if (distance <= reach) cover[index] = 1 })
    fillHoles()
  }
  return cover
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
 * The picture a drawing was made on, in the same cells. `lines`: its line art. `byHand`: the drawing's marks without Fill, and
 * the very same array when it has none.
 */
export type PictureUnder = { lines: Uint8Array; byHand: Uint8Array }

/**
 * `marks`: how solid the drawing is in each cell of the page, row by row. Null when there is nothing in it. A child who drew
 * the fish gets the fish they drew. The picture's own shape only holds loose marks and Fill's colors together, so those are
 * still one fish (#267).
 */
export function paperBody(marks: Uint8Array, picture?: PictureUnder): PaperBody | null {
  const toMarks = (alpha: Uint8Array) => distanceFrom(isMark(alpha), pageGrid, pageGrid)
  const far = toMarks(marks)
  const alone = paperAround(far)
  const plain = boxed(alone)
  if (!plain) return null
  if (!picture) {
    const closed = paperAround(far, reaches)
    const isWorthIt = area(closed) - area(alone) >= worthClosing * (plain.right - plain.left) * (plain.bottom - plain.top)
    return isWorthIt ? boxed(closed) : plain
  }
  const { lines, byHand } = picture
  const whole = paperAround(toMarks(lines))
  const cut = (distance: Float32Array) => paperAround(distance, reachesOnPicture, whole)
  const drawn = cut(toMarks(byHand))
  if (area(drawn) >= standsAlone * area(whole)) return boxed(byHand === marks ? drawn : cut(far))
  return boxed(paperAround(toMarks(marks.map((value, index) => Math.max(value, lines[index])))))
}
