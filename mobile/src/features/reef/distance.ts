/** How far each pixel is from the nearest one that `isHere`, to within a few percent. */
export function distanceFrom(isHere: (index: number) => boolean, width: number, height: number) {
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
