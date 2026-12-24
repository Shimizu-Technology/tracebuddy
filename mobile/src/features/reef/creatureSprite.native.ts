import { AlphaType, BlendMode, ColorType, FilterMode, MipmapMode, Skia, TileMode } from '@shopify/react-native-skia'
import type { SkCanvas, SkImage, SkPicture } from '@shopify/react-native-skia'

import { theme } from '../../ui/theme'
import { supportsFill } from '../draw/fillGuide'
import { recordInk } from '../draw/recordInk'
import { pageGrid, paperBody } from './paperBody'
import type { PaperBody } from './paperBody'
import { missingSolids, pictureGrid, pictureShape } from './pictureShape'
import type { PictureShape } from './pictureShape'
import { hasFace } from './reefCreature'
import { coveringFill, withoutCovered } from './reefModel'
import type { ReefAppearance } from './reefModel'

/** One drawing, lifted off the page: its marks on their own paper, cut to size with room around it to bend. */
export type CreatureSprite = {
  image: SkImage
  /** The drawing's size on a 1000-unit page, without the room around it. */
  width: number; height: number
  /** The image's size as a share of the drawing's, so 1.3 has 15% room on each side. */
  roomX: number; roomY: number
}

type DrawMarks = (canvas: SkCanvas) => void

const page = 1000
const longestSide = 720
/** Room to bend, as a share of the longest side. */
export const room = 0.16

function withSurface<T>(width: number, height: number, draw: (canvas: SkCanvas, snapshot: () => SkImage) => T): T {
  const surface = Skia.Surface.Make(width, height)
  if (!surface) throw new Error('Could not create a reef surface')
  try {
    const canvas = surface.getCanvas()
    canvas.clear(Skia.Color('transparent'))
    return draw(canvas, () => {
      surface.flush()
      return surface.makeImageSnapshot()
    })
  } finally {
    surface.dispose()
  }
}

/** One value for every cell of the page, as a white picture of that solidness. */
function maskImage(cells: Uint8Array, size: number) {
  const pixels = new Uint8Array(cells.length * 4)
  for (let index = 0; index < cells.length; index += 1) if (cells[index]) pixels.fill(cells[index], index * 4, index * 4 + 4)
  const mask = Skia.Image.MakeImage(
    { width: size, height: size, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888 },
    Skia.Data.fromBytes(pixels), size * 4,
  )
  if (!mask) throw new Error('Could not read a reef mask')
  return mask
}

/** The cover as a picture whose edge is smooth at any size: a soft small mask, blown up and then cut at a level. */
function drawPaper(canvas: SkCanvas, cover: Uint8Array, color: string, level: number) {
  const { [0]: red, [1]: green, [2]: blue } = Skia.Color(color)
  const paint = Skia.Paint()
  const soft = Skia.ImageFilter.MakeBlur(page / pageGrid * 1.1, page / pageGrid * 1.1, TileMode.Decal, null)
  const cut = Skia.ColorFilter.MakeMatrix([
    0, 0, 0, 0, red, 0, 0, 0, 0, green, 0, 0, 0, 0, blue, 0, 0, 0, 14, -14 * level,
  ])
  paint.setImageFilter(Skia.ImageFilter.MakeColorFilter(cut, soft))
  const mask = maskImage(cover, pageGrid)
  try {
    canvas.drawImageRectOptions(mask, Skia.XYWHRect(0, 0, pageGrid, pageGrid), Skia.XYWHRect(0, 0, page, page),
      FilterMode.Linear, MipmapMode.None, paint)
  } finally {
    mask.dispose()
  }
}

/** The page's pixels, row by row, on a square of this size. */
function readPage(drawMarks: (canvas: SkCanvas) => void, size: number, alphaType: AlphaType) {
  return withSurface(size, size, (canvas, snapshot) => {
    canvas.scale(size / page, size / page)
    drawMarks(canvas)
    const image = snapshot()
    try {
      const pixels = image.readPixels(0, 0, { width: size, height: size, alphaType, colorType: ColorType.RGBA_8888 })
      if (!(pixels instanceof Uint8Array)) throw new Error('Could not read a reef drawing')
      return pixels
    } finally {
      image.dispose()
    }
  })
}

/** How solid the page is in each cell of a square grid. */
function readAlpha(drawMarks: (canvas: SkCanvas) => void, size: number) {
  const pixels = readPage(drawMarks, size, AlphaType.Premul)
  const alpha = new Uint8Array(size * size)
  for (let index = 0; index < alpha.length; index += 1) alpha[index] = pixels[index * 4 + 3]
  return alpha
}

/** Every cell with any mark in it at all, however small or faint. */
function readFaintAlpha(drawMarks: (canvas: SkCanvas) => void) {
  const cells = new Uint8Array(pageGrid * pageGrid)
  const cell = page / pageGrid
  readAlpha(drawMarks, page).forEach((alpha, index) => {
    if (alpha) cells[Math.floor(index / page / cell) * pageGrid + Math.floor(index % page / cell)] = 255
  })
  return cells
}

/**
 * The paper for what `drawMarks` paints on a 1000-unit page. Null when it leaves nothing to see. `picture`: the lines under it,
 * and how to paint only what the child drew, and only the Fill, if there is more.
 */
function cutPaper(drawMarks: DrawMarks, picture?: { lines: Uint8Array; drawByHand: DrawMarks | null; drawFill: DrawMarks | null }) {
  const cut = (marks: Uint8Array) => paperBody(marks, picture && {
    lines: picture.lines, byHand: picture.drawByHand ? readAlpha(picture.drawByHand, pageGrid) : marks,
    filled: picture.drawFill && readAlpha(picture.drawFill, pageGrid),
  })
  // The faint edge an eraser leaves gets no paper, unless faint marks are all there is.
  return cut(readAlpha(drawMarks, pageGrid)) ?? cut(readFaintAlpha(drawMarks))
}

function makeSprite(drawMarks: DrawMarks, body: PaperBody, longest = longestSide): CreatureSprite {
  const unit = page / pageGrid
  const [left, top] = [body.left * unit, body.top * unit]
  const [width, height] = [(body.right - body.left) * unit, (body.bottom - body.top) * unit]
  const margin = Math.max(width, height) * room
  const scale = longest / (Math.max(width, height) + 2 * margin)
  const [outerWidth, outerHeight] = [width + 2 * margin, height + 2 * margin]
  const image = withSurface(Math.ceil(outerWidth * scale), Math.ceil(outerHeight * scale), (canvas, snapshot) => {
    canvas.scale(scale, scale)
    canvas.translate(margin - left, margin - top)
    drawPaper(canvas, body.cover, '#2C6E8F', 0.2)
    drawPaper(canvas, body.cover, theme.colors.background, 0.42)
    canvas.clipRect(Skia.XYWHRect(0, 0, page, page), 1, true)
    drawMarks(canvas)
    const texture = snapshot()
    try {
      const raster = texture.makeNonTextureImage()
      if (raster && raster !== texture) texture.dispose()
      return raster ?? texture
    } catch {
      return texture
    }
  })
  return { image, width, height, roomX: outerWidth / width, roomY: outerHeight / height }
}

/** The last few pictures' shapes, since many drawings are made on the same one. */
const shapes = new Map<string, PictureShape>()
const mostShapes = 6

/** The shape of the picture under a drawing. A picture that can't be read just isn't there. */
function readShape(guideSvg: string | undefined) {
  if (!guideSvg || !supportsFill(guideSvg, false)) return null
  const known = shapes.get(guideSvg)
  if (known) return known
  const svg = Skia.SVG.MakeFromString(guideSvg)
  if (!svg) return null
  try {
    const shape = pictureShape(readPage((canvas) => canvas.drawSvg(svg, page, page), pictureGrid, AlphaType.Unpremul))
    shapes.set(guideSvg, shape)
    for (const oldest of shapes.keys()) if (shapes.size > mostShapes) shapes.delete(oldest)
    return shape
  } catch {
    return null
  } finally {
    svg.dispose()
  }
}

/**
 * A saved drawing's own marks and shapes, on paper cut to what the child drew. The picture under it is never drawn (#261). It
 * only holds loose colors together, and lends an eye to a drawing without one. `longest`: the picture's longest side in pixels.
 */
export function drawingSprite({ document: { strokes, stickers }, guideSvg, pictureId }: Pick<ReefAppearance, 'document' | 'guideSvg' | 'pictureId'>, longest = longestSide) {
  const drawStickers: DrawMarks = (canvas) => {
    for (const { svg, x, y, width, height, opacity, rotation } of stickers) {
      const shape = Skia.SVG.MakeFromString(svg)
      if (!shape) continue
      try {
        const paint = Skia.Paint()
        paint.setAlphaf(opacity)
        canvas.save()
        canvas.translate(x + width / 2, y + height / 2)
        canvas.rotate(rotation, 0, 0)
        canvas.translate(-width / 2, -height / 2)
        canvas.saveLayer(paint)
        canvas.drawSvg(shape, width, height)
        canvas.restore()
        canvas.restore()
      } finally {
        shape.dispose()
      }
    }
  }
  const drawInk = (ink: SkPicture, blend = BlendMode.SrcOver): DrawMarks => (canvas) => {
    // The eraser only removes ink, never a shape or the paper.
    const layer = Skia.Paint()
    layer.setBlendMode(blend)
    canvas.saveLayer(layer)
    canvas.drawPicture(ink)
    canvas.restore()
  }
  const byHand = strokes.filter(({ kind }) => kind !== 'fill')
  const made: { dispose: () => void }[] = []
  const keep = <T extends { dispose: () => void }>(one: T) => {
    made.push(one)
    return one
  }
  try {
    const ink = drawInk(keep(recordInk(strokes)))
    const inkByHand = byHand.length < strokes.length ? drawInk(keep(recordInk(byHand))) : ink
    const withStickers = (drawing: DrawMarks): DrawMarks => (canvas) => {
      drawStickers(canvas)
      drawing(canvas)
    }
    const draw = withStickers(ink)
    const shape = readShape(guideSvg)
    const fill = inkByHand === ink ? null : keep(recordInk(coveringFill(strokes)))
    const body = cutPaper(draw, shape ? {
      lines: shape.grid, drawByHand: inkByHand === ink && !stickers.length ? null : inkByHand, drawFill: fill && drawInk(fill),
    } : undefined)
    if (!body) return null
    let eyes: SkImage | null = null
    if (shape && hasFace(pictureId) && shape.solids.some(Boolean)) {
      let seen = draw
      let lines = ink
      if (fill) {
        // Neither a line nor a shape under Fill can be the child's eye.
        const covering = drawInk(fill, BlendMode.DstOut)
        const uncovered = drawInk(keep(recordInk(withoutCovered(strokes))))
        lines = uncovered
        seen = (canvas) => {
          drawStickers(canvas)
          covering(canvas)
          uncovered(canvas)
        }
      }
      const read = (marks: DrawMarks) => readPage(marks, pictureGrid, AlphaType.Premul)
      const marks = read(seen)
      const own = body.isOwn ? { marks: stickers.length ? read(lines) : marks, dots: shape.dots } : null
      eyes = keep(maskImage(missingSolids(shape.solids, marks, body.cover, own), pictureGrid))
    }
    return makeSprite((canvas) => {
      draw(canvas)
      if (!eyes) return
      const paint = Skia.Paint()
      paint.setColorFilter(Skia.ColorFilter.MakeBlend(Skia.Color(theme.colors.ink), BlendMode.SrcIn))
      canvas.drawImageRectOptions(eyes, Skia.XYWHRect(0, 0, pictureGrid, pictureGrid), Skia.XYWHRect(0, 0, page, page),
        FilterMode.Linear, MipmapMode.None, paint)
    }, body, longest)
  } finally {
    for (const one of made) one.dispose()
  }
}

/** An approved paper cutout. Its pixels are already cut to the child's marks. */
export function cutoutSprite(image: SkImage) {
  const [imageWidth, imageHeight] = [image.width(), image.height()]
  const scale = (page * 0.9) / Math.max(imageWidth, imageHeight)
  const [width, height] = [imageWidth * scale, imageHeight * scale]
  const draw = (canvas: SkCanvas) => canvas.drawImageRectOptions(image, Skia.XYWHRect(0, 0, imageWidth, imageHeight),
    Skia.XYWHRect((page - width) / 2, (page - height) / 2, width, height), FilterMode.Linear, MipmapMode.Linear)
  const body = cutPaper(draw)
  return body && makeSprite(draw, body)
}

export function artSprite(svg: string, width: number, height: number) {
  const art = Skia.SVG.MakeFromString(svg)
  if (!art) return null
  const scale = longestSide / 2 / Math.max(width, height) / (1 + 2 * room)
  const margin = Math.max(width, height) * room
  const [outerWidth, outerHeight] = [width + 2 * margin, height + 2 * margin]
  const image = withSurface(Math.ceil(outerWidth * scale), Math.ceil(outerHeight * scale), (canvas, snapshot) => {
    canvas.scale(scale, scale)
    canvas.translate(margin, margin)
    canvas.drawSvg(art, width, height)
    const texture = snapshot()
    return texture.makeNonTextureImage() ?? texture
  })
  return { image, width, height, roomX: outerWidth / width, roomY: outerHeight / height }
}
