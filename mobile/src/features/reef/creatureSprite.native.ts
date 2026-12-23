import { AlphaType, BlendMode, ColorType, FilterMode, MipmapMode, Skia, TileMode } from '@shopify/react-native-skia'
import type { SkCanvas, SkImage } from '@shopify/react-native-skia'

import type { ReefSnapshot } from '../../data/reefSnapshot'
import { theme } from '../../ui/theme'
import { recordInk } from '../draw/recordInk'
import { pageGrid, paperBody } from './paperBody'

/** One drawing, lifted off the page: its marks on their own paper, cut to size with room around it to bend. */
export type CreatureSprite = {
  image: SkImage
  /** The drawing's size on a 1000-unit page, without the room around it. */
  width: number; height: number
  /** The image's size as a share of the drawing's, so 1.3 has 15% room on each side. */
  roomX: number; roomY: number
}

const page = 1000
const longestSide = 720
/** Room to bend, as a share of the longest side. */
const room = 0.16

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

/** The cover as a picture whose edge is smooth at any size: a soft small mask, blown up and then cut at a level. */
function drawPaper(canvas: SkCanvas, cover: Uint8Array, color: string, level: number) {
  const pixels = new Uint8Array(cover.length * 4)
  for (let index = 0; index < cover.length; index += 1) pixels.fill(cover[index], index * 4, index * 4 + 4)
  const mask = Skia.Image.MakeImage(
    { width: pageGrid, height: pageGrid, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888 },
    Skia.Data.fromBytes(pixels), pageGrid * 4,
  )
  if (!mask) throw new Error('Could not read a reef mask')
  const { [0]: red, [1]: green, [2]: blue } = Skia.Color(color)
  const paint = Skia.Paint()
  const soft = Skia.ImageFilter.MakeBlur(page / pageGrid * 1.1, page / pageGrid * 1.1, TileMode.Decal, null)
  const cut = Skia.ColorFilter.MakeMatrix([
    0, 0, 0, 0, red, 0, 0, 0, 0, green, 0, 0, 0, 0, blue, 0, 0, 0, 14, -14 * level,
  ])
  paint.setImageFilter(Skia.ImageFilter.MakeColorFilter(cut, soft))
  canvas.drawImageRectOptions(mask, Skia.XYWHRect(0, 0, pageGrid, pageGrid), Skia.XYWHRect(0, 0, page, page),
    FilterMode.Linear, MipmapMode.None, paint)
  mask.dispose()
}

/** How solid the page is in each cell of a square grid. */
function readAlpha(drawMarks: (canvas: SkCanvas) => void, size: number) {
  return withSurface(size, size, (canvas, snapshot) => {
    canvas.scale(size / page, size / page)
    drawMarks(canvas)
    const image = snapshot()
    const pixels = image.readPixels(0, 0, { width: size, height: size, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888 })
    image.dispose()
    if (!(pixels instanceof Uint8Array)) throw new Error('Could not read a reef drawing')
    const alpha = new Uint8Array(size * size)
    for (let index = 0; index < alpha.length; index += 1) alpha[index] = pixels[index * 4 + 3]
    return alpha
  })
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

/** `drawMarks` paints on a 1000-unit page. Null when it leaves nothing to see. */
function makeSprite(drawMarks: (canvas: SkCanvas) => void): CreatureSprite | null {
  // The faint edge an eraser leaves gets no paper, unless faint marks are all there is.
  const body = paperBody(readAlpha(drawMarks, pageGrid)) ?? paperBody(readFaintAlpha(drawMarks))
  if (!body) return null

  const unit = page / pageGrid
  const [left, top] = [body.left * unit, body.top * unit]
  const [width, height] = [(body.right - body.left) * unit, (body.bottom - body.top) * unit]
  const margin = Math.max(width, height) * room
  const scale = longestSide / (Math.max(width, height) + 2 * margin)
  const [outerWidth, outerHeight] = [width + 2 * margin, height + 2 * margin]
  const image = withSurface(Math.ceil(outerWidth * scale), Math.ceil(outerHeight * scale), (canvas, snapshot) => {
    canvas.scale(scale, scale)
    canvas.translate(margin - left, margin - top)
    drawPaper(canvas, body.cover, '#2C6E8F', 0.2)
    drawPaper(canvas, body.cover, theme.colors.background, 0.42)
    canvas.clipRect(Skia.XYWHRect(0, 0, page, page), 1, true)
    drawMarks(canvas)
    const texture = snapshot()
    const raster = texture.makeNonTextureImage()
    if (!raster) return texture
    if (raster !== texture) texture.dispose()
    return raster
  })
  return { image, width, height, roomX: outerWidth / width, roomY: outerHeight / height }
}

/** A saved drawing's own marks and shapes. The tracing outline in the snapshot is never read (#261). */
export function drawingSprite({ strokes, stickers }: Pick<ReefSnapshot['document'], 'strokes' | 'stickers'>) {
  const ink = recordInk(strokes)
  try {
    return makeSprite((canvas) => {
      for (const { svg, x, y, width, height, opacity, rotation } of stickers) {
        const shape = Skia.SVG.MakeFromString(svg)
        if (!shape) continue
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
      }
      // The eraser only removes ink, never a shape or the paper.
      const layer = Skia.Paint()
      layer.setBlendMode(BlendMode.SrcOver)
      canvas.saveLayer(layer)
      canvas.drawPicture(ink)
      canvas.restore()
    })
  } finally {
    ink.dispose()
  }
}

/** An approved paper cutout. Its pixels are already cut to the child's marks. */
export function cutoutSprite(image: SkImage) {
  const [imageWidth, imageHeight] = [image.width(), image.height()]
  const scale = (page * 0.9) / Math.max(imageWidth, imageHeight)
  const [width, height] = [imageWidth * scale, imageHeight * scale]
  return makeSprite((canvas) => canvas.drawImageRectOptions(image, Skia.XYWHRect(0, 0, imageWidth, imageHeight),
    Skia.XYWHRect((page - width) / 2, (page - height) / 2, width, height), FilterMode.Linear, MipmapMode.Linear))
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
