/**
 * The paper a drawing is lifted off with: a narrow border around every mark, and whatever those marks close in. The picture a
 * child colored counts as marks here (pictureShape.ts), so a fish is one whole fish even when only parts of it are colored.
 */
export const pageGrid = 200
/** Border width in grid cells. It also closes a gap of twice this in an outline that doesn't quite meet. */
export const paperBorder = 3

export type PaperBody = { cover: Uint8Array; left: number; top: number; right: number; bottom: number }

/** `alpha`: how solid the marks are in each cell of the page, row by row. Returns null when there are no marks. */
export function paperBody(alpha: Uint8Array, size = pageGrid, border = paperBorder): PaperBody | null {
  const cover = new Uint8Array(size * size)
  const reach: [number, number][] = []
  for (let y = -border; y <= border; y += 1) {
    for (let x = -border; x <= border; x += 1) if (x * x + y * y <= border * border + 1) reach.push([x, y])
  }
  let left = size
  let top = size
  let right = -1
  let bottom = -1
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (alpha[y * size + x] < 24) continue
      for (const [dx, dy] of reach) {
        const nextX = x + dx
        const nextY = y + dy
        if (nextX >= 0 && nextY >= 0 && nextX < size && nextY < size) cover[nextY * size + nextX] = 255
      }
      left = Math.min(left, x - border)
      right = Math.max(right, x + border)
      top = Math.min(top, y - border)
      bottom = Math.max(bottom, y + border)
    }
  }
  if (right < 0) return null

  // Water reaches everything it can from the edge of the page. What it can't reach is inside the drawing, so it is paper.
  const water = new Uint8Array(size * size)
  const queue: number[] = []
  const flood = (index: number) => {
    if (water[index] || cover[index]) return
    water[index] = 1
    queue.push(index)
  }
  for (let step = 0; step < size; step += 1) {
    flood(step)
    flood((size - 1) * size + step)
    flood(step * size)
    flood(step * size + size - 1)
  }
  while (queue.length) {
    const index = queue.pop()!
    const x = index % size
    if (x > 0) flood(index - 1)
    if (x < size - 1) flood(index + 1)
    if (index >= size) flood(index - size)
    if (index < size * (size - 1)) flood(index + size)
  }
  for (let index = 0; index < cover.length; index += 1) if (!water[index]) cover[index] = 255
  return {
    cover, left: Math.max(0, left), top: Math.max(0, top), right: Math.min(size, right + 1), bottom: Math.min(size, bottom + 1),
  }
}
