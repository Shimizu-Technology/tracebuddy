import { AlphaType, BlendMode, ColorType, ImageFormat, PaintStyle, Skia, StrokeCap, StrokeJoin } from '@shopify/react-native-skia'
import type { SkCanvas, SkImage, SkPaint, SkPath, SkPicture } from '@shopify/react-native-skia'
import type { PracticeStroke } from '../../../practiceStorageModel'
import type { InkPreview } from './inkTypes'

const parsedStrokes = new WeakMap<PracticeStroke, { path: SkPath; paint: SkPaint } | null>()

function makeInkStroke(stroke: PracticeStroke) {
  'worklet'
  const path = Skia.Path.MakeFromSVGString(stroke.path)
  if (!path) return null
  const paint = Skia.Paint()
  paint.setAntiAlias(true)
  paint.setStyle(stroke.kind === 'fill' ? PaintStyle.Fill : PaintStyle.Stroke)
  paint.setStrokeCap(StrokeCap.Round)
  paint.setStrokeJoin(StrokeJoin.Round)
  paint.setStrokeWidth(stroke.width)
  if (stroke.mode === 'erase') {
    paint.setBlendMode(BlendMode.DstOut)
  } else {
    try { paint.setColor(Skia.Color(stroke.color)) } catch { paint.setColor(Skia.Color('#18243A')) }
    paint.setAlphaf(stroke.opacity)
    if (stroke.blend === 'multiply') paint.setBlendMode(BlendMode.Multiply)
    const dash = stroke.dasharray
    if (dash?.length && dash.every((size) => Number.isFinite(size) && size >= 0) && dash.some((size) => size > 0)) {
      paint.setPathEffect(Skia.PathEffect.MakeDash(dash.length % 2 === 0 ? dash : [...dash, ...dash], 0))
    }
  }
  return { path, paint }
}

function parseStroke(stroke: PracticeStroke) {
  if (parsedStrokes.has(stroke)) return parsedStrokes.get(stroke)
  const parsed = makeInkStroke(stroke)
  parsedStrokes.set(stroke, parsed)
  return parsed
}

function recordInkPicture(draw: (canvas: SkCanvas) => void) {
  'worklet'
  const recorder = Skia.PictureRecorder()
  try {
    const canvas = recorder.beginRecording(Skia.XYWHRect(0, 0, 1000, 1000))
    draw(canvas)
    return recorder.finishRecordingAsPicture()
  } finally {
    recorder.dispose()
  }
}

export function recordInk(strokes: readonly PracticeStroke[]) {
  return recordInkPicture((canvas) => {
    for (const stroke of strokes) {
      const parsed = parseStroke(stroke)
      if (parsed) canvas.drawPath(parsed.path, parsed.paint)
    }
  })
}

export function recordInkFrame(picture: SkPicture, { pending, active }: InkPreview) {
  'worklet'
  if (!pending.length && !active) return picture

  return recordInkPicture((canvas) => {
    canvas.drawPicture(picture)
    for (const { stroke } of pending) {
      const parsed = makeInkStroke(stroke)
      if (parsed) canvas.drawPath(parsed.path, parsed.paint)
    }
    if (active) {
      const parsed = makeInkStroke(active)
      if (parsed) canvas.drawPath(parsed.path, parsed.paint)
    }
  })
}

export function renderInkPng(strokes: readonly PracticeStroke[], size: number) {
  return readInkSurface(strokes, size, (image) => image.encodeToBytes(ImageFormat.PNG))
}

export function inkPngDataUri(strokes: readonly PracticeStroke[], size: number) {
  return 'data:image/png;base64,' + readInkSurface(strokes, size, (image) => image.encodeToBase64(ImageFormat.PNG))
}

// RGBA_8888 puts alpha in the fourth byte, independent of the host's word order.
const inkAlphaMask = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 0xff000000 : 0x000000ff

export type VisibleInkCheck = { visible: boolean; path: 'sample' | 'full' }

export function checkVisibleInk(strokes: readonly PracticeStroke[]): VisibleInkCheck {
  const size = 1000
  const first = strokes[0]
  // Without an eraser, later marks cannot remove alpha. Check a few pixels from
  // the first mark at full resolution before replaying the whole drawing.
  if (first && !strokes.some((stroke) => stroke.mode === 'erase')) {
    const parsed = parseStroke(first)
    if (parsed && parsed.path.countPoints() > 0) {
      const { x, y } = parsed.path.getPoint(0)
      if (x >= 0 && x < size && y >= 0 && y < size) {
        const side = 8
        // Keep the 8x8 sample strictly inside the 1000x1000 page so off-page ink can never make the sample return true.
        const start = (point: number) => Math.min(Math.max(0, Math.floor(point) - side / 2), size - side)
        const crop = { x: start(x), y: start(y), side }
        if (readInkSurface([first], size, (image) => readInkAlpha(image, side), crop)) {
          return { visible: true, path: 'sample' }
        }
      }
    }
  }
  return { visible: readInkSurface(strokes, size, (image) => readInkAlpha(image, size)), path: 'full' }
}

export function hasVisibleInk(strokes: readonly PracticeStroke[]) {
  return checkVisibleInk(strokes).visible
}

function readInkAlpha(image: SkImage, size: number) {
  // The surface already stores premultiplied colors, and eligibility only needs alpha.
  const pixels = image.readPixels(0, 0, {
    width: size, height: size, alphaType: AlphaType.Premul, colorType: ColorType.RGBA_8888,
  })
  if (!(pixels instanceof Uint8Array)) throw new Error('Could not read ink surface')
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / Uint32Array.BYTES_PER_ELEMENT)
  for (let index = 0; index < words.length; index += 1) {
    if ((words[index] & inkAlphaMask) !== 0) return true
  }
  return false
}

function readInkSurface<T>(
  strokes: readonly PracticeStroke[], size: number, read: (image: SkImage) => T,
  crop = { x: 0, y: 0, side: size },
): T {
  const surface = Skia.Surface.Make(crop.side, crop.side)
  if (!surface) throw new Error('Could not create ink surface')
  try {
    const canvas = surface.getCanvas()
    canvas.clear(Skia.Color('transparent'))
    canvas.translate(-crop.x, -crop.y)
    canvas.scale(size / 1000, size / 1000)
    const picture = recordInk(strokes)
    try {
      canvas.drawPicture(picture)
      surface.flush()
      const image = surface.makeImageSnapshot()
      try {
        return read(image)
      } finally {
        image.dispose()
      }
    } finally {
      picture.dispose()
    }
  } finally {
    surface.dispose()
  }
}
