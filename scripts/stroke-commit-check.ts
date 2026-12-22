import assert from 'node:assert/strict'
import type { InkProps } from '../mobile/src/features/draw/inkTypes'
import type { PracticeStroke } from '../mobile/practiceStorageModel'
import * as inkTypes from '../mobile/src/features/draw/inkTypes'
import { mountCanvas } from './native-canvas-harness'
import { blank, settle } from './native-draw-save-fixtures'
import { createHookRuntime, loadHookModule } from './paper-hook-harness'

type Mark = { path: string; blend: string }
type Picture = Mark[]
type Shared<T> = { get: () => T; set: (value: T) => void }
type Node = { type: string; props: { children?: (Node | false) | (Node | false)[]; picture?: Picture | Shared<Picture>; path?: Shared<string>; blendMode?: string } }

function mountInk() {
  const runtime = createHookRuntime()
  const queue: (() => void)[] = []
  const skia = {
    Canvas: 'Canvas', Group: 'Group', Picture: 'Picture', Path: 'Path', DashPathEffect: 'DashPathEffect',
    BlendMode: { DstOut: 'dstOut', Multiply: 'multiply' },
    PaintStyle: {}, StrokeCap: {}, StrokeJoin: {},
    Skia: {
      Color: (color: string) => color,
      XYWHRect: () => ({}),
      Path: { MakeFromSVGString: (path: string) => path },
      Paint: () => {
        const paint = {
          blend: 'srcOver',
          setBlendMode: (blend: string) => { paint.blend = blend },
          setAntiAlias() {}, setStyle() {}, setStrokeCap() {}, setStrokeJoin() {}, setStrokeWidth() {},
          setColor() {}, setAlphaf() {}, setPathEffect() {},
        }
        return paint
      },
      PathEffect: { MakeDash: () => ({}) },
      PictureRecorder: () => {
        const picture: Picture = []
        return {
          beginRecording: () => ({
            drawPicture: (history: Picture) => picture.push(...history),
            drawPath: (path: string, paint: { blend: string }) => picture.push({ path, blend: paint.blend }),
          }),
          finishRecordingAsPicture: () => picture,
          dispose() {},
        }
      },
    },
  }
  const recordInk = loadHookModule('mobile/src/features/draw/recordInk.ts', { '@shopify/react-native-skia': skia })
  const jsx = (type: string | ((props: InkProps) => Node), props: InkProps) =>
    typeof type === 'function' ? type(props) : { type, props }
  const { PracticeInk } = loadHookModule<{ PracticeInk: (props: InkProps) => Node }>(
    'mobile/src/features/draw/PracticeInk.native.tsx', {
      react: { ...runtime.React, memo: (component: unknown) => component },
      'react/jsx-runtime': { jsx, jsxs: jsx },
      '@shopify/react-native-skia': skia,
      'react-native-reanimated': {
        useSharedValue: <T,>(initial: T) => runtime.React.useState(() => {
          let value = initial
          return { get: () => value, set: (next: T) => { value = next } }
        })[0],
        useDerivedValue: (make: () => Picture) => ({ get: make }),
      },
      'react-native-worklets': {
        scheduleOnUI: (run: (...args: unknown[]) => void, ...args: unknown[]) => queue.push(() => run(...args)),
      },
      './recordInk': recordInk,
      './inkTypes': inkTypes,
    },
  )

  let tree: Node
  function marks(node: Node | false | undefined): Picture {
    if (!node) return []
    if (node.type === 'Picture') {
      const picture = node.props.picture!
      return Array.isArray(picture) ? picture : picture.get()
    }
    if (node.type === 'Path') {
      const path = node.props.path!.get()
      return path.includes(' L ') ? [{ path, blend: node.props.blendMode! }] : []
    }
    const children = node.props.children
    return (Array.isArray(children) ? children : [children]).flatMap(marks)
  }
  return {
    render(props: InkProps) { tree = runtime.render(PracticeInk, props) },
    publish() { while (queue.length) queue.shift()!() },
    frame: () => marks(tree),
  }
}

export async function checkStrokeCommitFrames(brushToolId: NonNullable<ReturnType<typeof blank>['brushToolId']>, blend: string) {
  const knownInk: PracticeStroke = { mode: 'draw', path: 'M 30 40 L 220 70', color: '#123456', width: 16, opacity: 1 }
  const session = { ...blank(), brushToolId, strokes: [knownInk] }
  const pen = mountCanvas(session, { ui: 'queued' })
  const ink = mountInk()
  pen.runUI()
  ink.render(pen.ink)
  ink.publish()
  pen.draw(1, 50)
  await settle()
  const finished = pen.strokes[0]
  assert.ok(finished, `${brushToolId} reached the save callback`)
  const expected = [{ path: knownInk.path, blend: 'srcOver' }, { path: finished.path, blend }]
  const updated = { ...session, strokes: [knownInk, finished] }

  // React has committed, but delay publishing the replacement Skia picture until the next frame.
  pen.setSession(updated)
  pen.runUI()
  assert.deepEqual(ink.frame(), expected, `${brushToolId} must remain visible while Skia still has the old committed picture`)
  ink.render(pen.ink)
  ink.publish()
  assert.deepEqual(ink.frame(), expected, `${brushToolId} must appear exactly once after publishing`)

  ink.render({ ...pen.ink, strokes: session.strokes })
  ink.publish()
  assert.deepEqual(ink.frame(), expected.slice(0, 1), 'Undo must not bring the preview back')
  ink.render(pen.ink)
  ink.publish()
  assert.deepEqual(ink.frame(), expected, 'Redo must replay the stroke exactly once')

  pen.draw(2, 80)
  pen.down({ id: 3, x: 110, y: 130 })
  pen.move({ id: 3, x: 160, y: 160 })
  const held = pen.handle.hold()
  pen.runUI()
  await held
  assert.equal(pen.strokes.length, 3, 'Hold must send the in-progress stroke to the save callback')
  const queued = [...expected, ...pen.strokes.slice(1).map(({ path }) => ({ path, blend }))]
  assert.deepEqual(ink.frame(), queued, 'Starting or settling another stroke must preserve the earlier pending stroke')
  pen.setSession({ ...session, strokes: [knownInk, ...pen.strokes] })
  ink.render(pen.ink)
  ink.publish()
  assert.deepEqual(ink.frame(), queued, 'A picture can acknowledge multiple strokes at once')
}
