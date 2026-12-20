import type { Point } from '../paper/paperModel'

// The Fish's line art is filled outlines (SVG paths). Mapping every point of them through the sheet's own
// transform keeps the lines sharp and puts the guide flat on the paper, with nothing lifted or resampled.

type Affine = readonly [number, number, number, number, number, number]

const identity: Affine = [1, 0, 0, 1, 0, 0]

function multiply(m: Affine, n: Affine): Affine {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ]
}

const numbers = (text: string) => (text.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number)

function parseTransform(text: string | undefined): Affine {
  let result = identity
  for (const [, name, body] of (text ?? '').matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const [a = 0, b, ...rest] = numbers(body)
    if (name === 'translate') result = multiply(result, [1, 0, 0, 1, a, b ?? 0])
    else if (name === 'scale') result = multiply(result, [a, 0, 0, b ?? a, 0, 0])
    else if (name === 'matrix' && rest.length === 4) result = multiply(result, [a, b, ...rest] as unknown as Affine)
    else throw new Error(`Can't lay ${name} on the page`)
  }
  return result
}

/** One closed or open line of points. */
export type Outline = Point[]

/** Short enough that a curve stays smooth after the perspective squeezes or stretches it. */
const curveSteps = 6

function flatten(d: string, place: Affine): Outline[] {
  const outlines: Outline[] = []
  let outline: Outline = []
  let at: Point = { x: 0, y: 0 }
  let start = at
  // The last curve's second control point, which a smooth curve right after it mirrors.
  let control = null as Point | null
  const add = ({ x, y }: Point) => {
    outline.push({ x: place[0] * x + place[2] * y + place[4], y: place[1] * x + place[3] * y + place[5] })
  }
  const line = (to: Point) => {
    add(to)
    at = to
    control = null
  }
  const curve = (c1: Point, c2: Point, to: Point) => {
    for (let step = 1; step <= curveSteps; step += 1) {
      const t = step / curveSteps
      const u = 1 - t
      const mix = (a: number, b: number, c: number, e: number) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * e
      add({ x: mix(at.x, c1.x, c2.x, to.x), y: mix(at.y, c1.y, c2.y, to.y) })
    }
    at = to
    control = c2
  }
  for (const [, command, body] of d.matchAll(/([a-z])([^a-df-z]*)/gi)) {
    const values = numbers(body)
    const kind = command.toUpperCase()
    const size = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Z: 0 }[kind]
    if (size === undefined) throw new Error(`Can't lay path command ${command} on the page`)
    if (size === 0) {
      at = start
      control = null
      continue
    }
    for (let index = 0; index + size <= values.length; index += size) {
      const base = command === kind ? { x: 0, y: 0 } : at
      const point = (offset: number) => ({ x: base.x + values[index + offset], y: base.y + values[index + offset + 1] })
      if (kind === 'M' && index === 0) {
        outline = []
        outlines.push(outline)
        line(point(0))
        start = at
      } else if (kind === 'M' || kind === 'L') line(point(0))
      else if (kind === 'H') line({ x: base.x + values[index], y: at.y })
      else if (kind === 'V') line({ x: at.x, y: base.y + values[index] })
      else if (kind === 'C') curve(point(0), point(2), point(4))
      else {
        const last = control ?? at
        curve({ x: 2 * at.x - last.x, y: 2 * at.y - last.y }, point(0), point(2))
      }
    }
  }
  return outlines
}

/** Every outline of a line picture with its viewBox scaled to 0 to 1, one list per path. */
export function readOutlines(svg: string): Outline[][] {
  const box = numbers(/viewBox="([^"]*)"/.exec(svg)?.[1] ?? '')
  if (box.length !== 4 || box[2] <= 0 || box[3] <= 0) throw new Error('The picture has no size')
  const unit: Affine = [1 / box[2], 0, 0, 1 / box[3], -box[0] / box[2], -box[1] / box[3]]
  const transforms: Affine[] = [unit]
  const paths: Outline[][] = []
  for (const [tag, closing, name] of svg.matchAll(/<(\/?)(\w+)[^>]*>/g)) {
    if (name === 'g') {
      if (closing) transforms.pop()
      else transforms.push(multiply(transforms[transforms.length - 1], parseTransform(/\stransform="([^"]*)"/.exec(tag)?.[1])))
    } else if (name === 'path') {
      const place = multiply(transforms[transforms.length - 1], parseTransform(/\stransform="([^"]*)"/.exec(tag)?.[1]))
      paths.push(flatten(/\sd="([^"]*)"/.exec(tag)?.[1] ?? '', place))
    } else if (name !== 'svg') throw new Error(`Can't lay <${name}> on the page`)
  }
  if (!paths.some((path) => path.length > 0)) throw new Error('The picture has no lines')
  return paths
}

/** The outlines as one SVG path each, with every point moved by `place`. */
export function outlinePaths(paths: Outline[][], place: (point: Point) => Point): string[] {
  return paths.map((outlines) => outlines.map((outline) => `M${outline.map((point) => {
    const { x, y } = place(point)
    return `${x.toFixed(2)} ${y.toFixed(2)}`
  }).join('L')}Z`).join(''))
}
