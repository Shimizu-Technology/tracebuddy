import assert from 'node:assert/strict'
import type { NativeCameraEvent, NativeCameraState } from '../mobile/modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import * as nativeCameraModule from '../mobile/src/features/paper/nativeCamera'
import { nativeCameraStartMs, readNativeCamera } from '../mobile/src/features/paper/nativeCamera'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

// The ordinary iOS camera's events on On paper (#93). Synthetic events only.

// 1. Reading an event: a stale release key changes nothing; while handed off only the stop (or a failed stop)
//    matters; while wanted, the preview's state follows the native camera and denial rereads permission.
{
  const event = (state: NativeCameraState, releaseKey = 2): NativeCameraEvent => ({ state, releaseKey })
  const handedOff = { active: false, releaseKey: 2 }
  const wanted = { active: true, releaseKey: 2 }
  assert.deepEqual(readNativeCamera(event('stopped', 1), handedOff), { kind: 'ignore' }, 'a stop for an earlier key is stale')
  assert.deepEqual(readNativeCamera(event('stopped'), handedOff), { kind: 'released' })
  assert.deepEqual(readNativeCamera(event('failed'), handedOff), { kind: 'blocked' })
  for (const state of ['stopping', 'live', 'waiting', 'starting', 'interrupted'] as const) {
    assert.deepEqual(readNativeCamera(event(state), handedOff), { kind: 'ignore' }, `${state} while handed off`)
  }
  assert.deepEqual(readNativeCamera(event('live', 3), wanted), { kind: 'ignore' })
  assert.deepEqual(readNativeCamera(event('live'), wanted), { kind: 'camera', camera: 'live', recheckPermission: false })
  assert.deepEqual(readNativeCamera(event('none'), wanted), { kind: 'camera', camera: 'none', recheckPermission: false }, 'no camera: the stand-in')
  assert.deepEqual(readNativeCamera(event('failed'), wanted), { kind: 'camera', camera: 'error', recheckPermission: false })
  assert.deepEqual(readNativeCamera(event('blocked'), wanted), { kind: 'camera', camera: 'error', recheckPermission: false }, 'busy: offer Try again')
  assert.deepEqual(readNativeCamera(event('denied'), wanted), { kind: 'camera', camera: 'error', recheckPermission: true })
  for (const state of ['stopped', 'stopping', 'waiting', 'starting', 'interrupted'] as const) {
    assert.deepEqual(readNativeCamera(event(state), wanted), { kind: 'camera', camera: 'starting', recheckPermission: false }, `${state} is not ready`)
  }
}

// 2. PaperCamera itself: a hand-off reaches the screen once, for the current key; a waiting camera offers
//    Try again after a while but never starts anything; another screen covering On paper stops the camera, its
//    own More sheet doesn't.
{
  const runtime = createHookRuntime()
  const timers = createFakeTimers()
  const listeners = new Map<string, () => void>()
  let topRoute = 'more'
  const navigation = {
    addListener: (name: string, listener: () => void) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    getState: () => ({ index: 1, routes: [{ name: '[id]' }, { name: topRoute }] }),
  }
  type Element = { type: unknown; props: Record<string, unknown> }
  const NativeView = Symbol('TraceBuddyCameraView')
  const { PaperCamera } = loadHookModule<typeof import('../mobile/src/features/paper/PaperCamera')>(
    'mobile/src/features/paper/PaperCamera.tsx',
    {
      react: runtime.React,
      'react/jsx-runtime': { jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }) },
      'react-native': { StyleSheet: { absoluteFill: {} } },
      'expo-camera': { CameraView: 'CameraView' },
      'expo-router': { useNavigation: () => navigation },
      '../../../modules/tracebuddy-ar/src/TraceBuddyCameraView': { __esModule: true, default: NativeView },
      './nativeCamera': nativeCameraModule,
    },
    timers,
  )
  const calls = { camera: [] as [string, boolean][], released: [] as number[], blocked: [] as number[] }
  const onCamera = (camera: string, recheck: boolean) => { calls.camera.push([camera, recheck]) }
  const onReleased = (key: number) => { calls.released.push(key) }
  const onBlocked = (key: number) => { calls.blocked.push(key) }
  const props = { native: true, wanted: true, releaseKey: 1, expoRef: { current: null }, nativeRef: { current: null }, onCamera, onReleased, onBlocked, onCameraReady() {}, onMountError() {} }
  let element = runtime.render(PaperCamera as never, props as never) as Element
  const render = (next: Partial<typeof props>) => {
    Object.assign(props, next)
    element = runtime.render(PaperCamera as never, props as never) as Element
  }
  const send = (state: NativeCameraState, releaseKey = props.releaseKey) => {
    ;(element.props.onCameraState as (event: { nativeEvent: NativeCameraEvent }) => void)({ nativeEvent: { state, releaseKey } })
    render({})
  }

  assert.equal(element.type, NativeView)
  assert.equal(element.props.active, true)
  send('waiting')
  timers.advance(nativeCameraStartMs - 1)
  assert.equal(calls.camera.filter(([camera]) => camera === 'error').length, 0)
  send('live')
  timers.advance(nativeCameraStartMs * 2)
  assert.equal(calls.camera.filter(([camera]) => camera === 'error').length, 0, 'live in time: no Try again')
  send('interrupted')
  timers.advance(nativeCameraStartMs)
  assert.deepEqual(calls.camera.at(-1), ['error', false], 'stuck without frames: Try again, nothing starts')

  // Hand-off under key 2. A late "stopped" for key 1 doesn't open AR; the stop for key 2 does, once.
  calls.camera.length = 0
  render({ wanted: false, releaseKey: 2 })
  assert.equal(element.props.active, false, 'the preview is told to stop but stays mounted')
  assert.equal(element.props.releaseKey, 2)
  send('stopped', 1)
  send('stopping')
  assert.deepEqual(calls.released, [])
  send('stopped')
  assert.deepEqual(calls.released, [2])
  timers.advance(nativeCameraStartMs * 2)
  assert.deepEqual(calls.camera, [], 'no watchdog and no preview state while handed off')
  send('failed')
  assert.deepEqual(calls.blocked, [2])

  // Another screen covers On paper: the camera stops. Its own More sheet keeps it.
  render({ wanted: true, releaseKey: 3 })
  topRoute = 'more'
  listeners.get('blur')?.()
  render({})
  assert.equal(element.props.active, true, 'More over On paper keeps the camera live')
  topRoute = 'stick/[id]'
  listeners.get('blur')?.()
  render({})
  assert.equal(element.props.active, false, 'another screen on top stops it')
  listeners.get('focus')?.()
  render({})
  assert.equal(element.props.active, true, 'and coming back asks again')

  // Without the native coordinator, expo-camera as before.
  render({ native: false })
  assert.equal(element.type, 'CameraView')
}

console.log('Paper camera checks passed')
