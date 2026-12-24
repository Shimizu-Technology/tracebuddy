/** How far each pixel is from the nearest one that `isHere`, to within a few percent. */
export function distanceFrom(isHere: (index: number) => boolean, width: number, height: number) {
  const far = new Float32Array(width * height)
  for (let index = 0; index < far.length; index += 1) far[index] = isHere(index) ? 0 : Infinity
  // Down the page and back up. Each pixel hears from the neighbors that are already done.
  for (const step of [1, -1]) {
    for (let done = 0; done < far.length; done += 1) {
      const index = step > 0 ? done : far.length - 1 - done
      let near = far[index]
      if (near === 0) continue
      const x = index % width
      const row = index - step * width
      const hasLast = step > 0 ? x > 0 : x < width - 1
      if (hasLast && far[index - step] + 1 < near) near = far[index - step] + 1
      if (row >= 0 && row < far.length) {
        if (far[row] + 1 < near) near = far[row] + 1
        if (x > 0 && far[row - 1] + Math.SQRT2 < near) near = far[row - 1] + Math.SQRT2
        if (x < width - 1 && far[row + 1] + Math.SQRT2 < near) near = far[row + 1] + Math.SQRT2
      }
      far[index] = near
    }
  }
  return far
}
