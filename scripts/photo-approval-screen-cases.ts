// #103 with #106: the My drawings menu and the paper keepsake, run from source with a fake router and held reads. A loaded
// drawing counts only for the id and attempt it was read for, so Save to Photos never holds another drawing's item.
import assert from 'node:assert/strict'

import type { SavedPracticeSession } from '../mobile/practiceStorageModel'
import * as drawingsModel from '../mobile/src/features/drawings/drawingsModel'
import { createHookRuntime, loadHookModule, stubbedModules, ticks } from './paper-hook-harness'
import { deferred } from './photo-approval-native-double'

type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' }
const theme = { colors: {}, space: {}, radius: {}, pastels: {}, target: {}, size: {}, layout: {}, fontFamily: {} }
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}
const drawing = (sessionId: string) => ({
  sessionId, source: { kind: 'drawing', drawingId: 'fish' }, strokes: [], stickers: [], paperPhoto: { uri: `file:///${sessionId}.jpg` },
}) as unknown as SavedPracticeSession

for (const name of ['DrawingMenu', 'PaperKeepsakeScreen'] as const) {
  const runtime = createHookRuntime()
  let sessionId = 'a'
  const reads: { id: string; result: ReturnType<typeof deferred<SavedPracticeSession | null>> }[] = []
  const { default: Screen } = loadHookModule<{ default: () => unknown }>(`mobile/src/features/drawings/${name}.tsx`, stubbedModules({
    react: runtime.React, 'react/jsx-runtime': jsxRuntime,
    'react-native': { StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {} }, View: 'View', ScrollView: 'ScrollView', ActivityIndicator: 'ActivityIndicator', Image: 'Image', Alert: {} },
    'expo-router': { router: {}, useLocalSearchParams: () => ({ sessionId }) },
    '../../ui/theme': { theme }, '../paper/paperTheme': { paperTheme: theme }, '../../ui/Button': { Button: 'Button' },
    '../../data/drawingLibrary': { readDrawing: (id: string) => { const result = deferred<SavedPracticeSession | null>(); reads.push({ id, result }); return result.promise } },
    '../../data/drawingImageFiles': { keepDrawingImages: () => () => undefined },
    '../draw/usePhotoExport': { usePhotoExport: (session: SavedPracticeSession | null) => { offered = session?.sessionId ?? null; return { end: () => undefined } } },
    '../photos/PhotoSaveButton': { PhotoSaveButton: 'PhotoSaveButton' },
    './drawingMenuChange': { createDrawingMenuChange: () => ({ attachPhotos: () => undefined, canStartPhotos: () => true }) },
    './drawingsModel': drawingsModel,
    './usePaperCopy': { usePaperCopy: () => ({ open: () => undefined, cancel: () => undefined, busy: false, preparing: false, returnFocus: { current: null }, modal: null }) },
  }))
  /** The drawing whose Save to Photos the menu holds, or the keepsake on screen. */
  let offered: string | null = null
  const render = () => {
    const tree = elements(runtime.render(Screen))
    if (name === 'PaperKeepsakeScreen') offered = (tree[0].props.session as SavedPracticeSession | undefined)?.sessionId ?? null
    return { offered, loading: tree.some(({ type }) => type === 'ActivityIndicator'), retry: tree.find(({ type, props }) => type === 'Button' && props.label === 'Try again') }
  }
  const state = () => { const { offered: id, loading, retry } = render(); return [id, loading, Boolean(retry)] }
  const settle = async (index: number, value: SavedPracticeSession | null) => { reads[index].result.resolve(value); await ticks() }

  assert.deepEqual(state(), [null, true, false], `${name}: loading`)
  await settle(0, drawing('a'))
  assert.deepEqual(state(), ['a', false, false], `${name}: A is shown`)
  sessionId = 'b'
  assert.deepEqual(state(), [null, true, false], `${name}: B is requested, so A goes in the same render`)
  sessionId = 'c'
  render()
  await settle(1, drawing('b'))
  assert.deepEqual(state(), [null, true, false], `${name}: a late answer for B is never shown for C`)
  // C can't be read; Try again asks again, and only the new read counts.
  reads[2].result.resolve(Promise.reject(new Error('busy')) as never)
  await ticks()
  const failed = render()
  assert.deepEqual([failed.offered, failed.loading, Boolean(failed.retry)], [null, false, true], `${name}: failed, with Try again`)
  ;(failed.retry!.props.onPress as () => void)()
  assert.deepEqual(state(), [null, true, false], `${name}: trying again`)
  assert.deepEqual(reads.map(({ id }) => id), ['a', 'b', 'c', 'c'])
  await settle(3, drawing('c'))
  assert.deepEqual(state(), ['c', false, false], `${name}: C is shown`)
  runtime.unmount()
}

// CanvasButton takes its own hint (the drawing tools) and the hold's (Save to Photos): neither erases the other.
{
  const { CanvasButton } = loadHookModule<typeof import('../mobile/src/ui/CanvasButton')>('mobile/src/ui/CanvasButton.tsx', {
    'react/jsx-runtime': jsxRuntime, 'react-native': { StyleSheet: { create: <T,>(styles: T) => styles }, View: 'View' },
    './Icon': { Icon: 'Icon' }, './PressTarget': { PressTarget: 'PressTarget' }, './Text': { Text: 'Text' }, './theme': { theme },
  })
  const hint = (props: object) => (CanvasButton as unknown as (props: object) => Element)({ label: 'Save', ...props }).props.accessibilityHint
  assert.equal(hint({ hold: { accessibilityHint: 'Touch and hold' } }), 'Touch and hold')
  assert.equal(hint({ accessibilityHint: 'Opens more tools' }), 'Opens more tools')
  assert.equal(hint({}), undefined)
}
console.log('Photos approval screens: a drawing is offered only for the id and attempt it was read for; the hold keeps its spoken hint')
