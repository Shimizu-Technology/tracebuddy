import assert from 'node:assert/strict'
import type { NativeCameraEvent, NativeCameraState } from '../mobile/modules/tracebuddy-ar/src/TraceBuddyCamera.types'
import * as nativeCameraModule from '../mobile/src/features/paper/nativeCamera'
import { nativeCameraStartMs, readNativeCamera } from '../mobile/src/features/paper/nativeCamera'
import { captureShot, createSnapShots } from '../mobile/src/features/paper/snapShots'
import { createFakeTimers, createHookRuntime, loadHookModule, ticks } from './paper-hook-harness'

// The ordinary iOS camera's events on On paper (#93). Synthetic events only.

// 1. Reading an event: a stale release key changes nothing; while handed off only the stop (or a failed stop)
//    matters; while wanted, the preview's state follows the native camera and denial rereads permission.
{
  const event = (state: NativeCameraState, releaseKey = 2): NativeCameraEvent => ({ state, releaseKey })
  const handedOff = { active: false, releaseKey: 2 }
  const wanted = { active: true, releaseKey: 2 }
  assert.deepEqual(readNativeCamera(event('stopped', 1), handedOff), { kind: 'ignore' }, 'a stop for an earlier key is stale')
  assert.deepEqual(readNativeCamera(event('stopped'), handedOff), { kind: 'released' })
  assert.deepEqual(readNativeCamera({ state: 'stopped', releaseKey: 2, foreground: true }, handedOff), { kind: 'released' })
  assert.deepEqual(readNativeCamera({ state: 'stopped', releaseKey: 2, foreground: false }, handedOff), { kind: 'ignore' },
    'a stop reported while the app is inactive doesn\'t open Stick to paper')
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

// 3. Snap across interruptions (#93 review). The capture and size promises are held open; the app goes
//    inactive, another screen covers On paper or the camera is lost before they settle. useSnapRetirement is the
//    real hook; captureShot and the shots ledger are what PaperScreen runs. Every temporary file is deleted
//    exactly once, a retired capture reports nothing, and a new capture afterwards works.
await (async () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
  }
  const runtime = createHookRuntime()
  const appListeners = new Set<(state: string) => void>()
  const navListeners = new Map<string, () => void>()
  let topRoute = 'stick/[id]'
  const navigation = {
    addListener: (name: string, listener: () => void) => {
      navListeners.set(name, listener)
      return () => navListeners.delete(name)
    },
    getState: () => ({ index: 1, routes: [{ name: '[id]' }, { name: topRoute }] }),
  }
  const { useSnapRetirement } = loadHookModule<typeof import('../mobile/src/features/paper/useSnapRetirement')>(
    'mobile/src/features/paper/useSnapRetirement.ts',
    {
      react: runtime.React,
      'react-native': { AppState: { addEventListener: (_type: string, listener: (state: string) => void) => {
        appListeners.add(listener)
        return { remove: () => appListeners.delete(listener) }
      } } },
      'expo-router': { useNavigation: () => navigation },
    },
  )
  const deleted: string[] = []
  const shots = createSnapShots((uri) => { deleted.push(uri) })
  const screen = { review: null as string | null }
  let retired = 0
  // PaperScreen's retireSnap: end the capture in flight and the unkept review (back to aiming).
  const retire = () => {
    retired += 1
    shots.invalidate()
    shots.drop()
    screen.review = null
  }
  let cameraLost = false
  const render = () => runtime.render(useSnapRetirement, retire, cameraLost)
  render()
  const app = (state: string) => { for (const listener of [...appListeners]) listener(state) }

  // The native or expo camera's photo arrives after Control Center was opened and closed.
  {
    const take = deferred<{ uri: string; width: number; height: number }>()
    const outcome = captureShot(shots, () => take.promise, async () => { throw new Error('not measured') })
    app('inactive')
    app('active')
    take.resolve({ uri: 'tmp/late-native.jpg', width: 4, height: 3 })
    assert.deepEqual(await outcome, { kind: 'stale' }, 'no review, no message')
    assert.deepEqual(deleted, ['tmp/late-native.jpg'], 'deleted once')
  }

  // The stand-in's file exists but its size is still being read when another screen covers On paper.
  {
    const size = deferred<{ width: number; height: number }>()
    let measured = 0
    const outcome = captureShot(shots, async () => ({ uri: 'tmp/stand-in.jpg' }), () => { measured += 1; return size.promise })
    await ticks()
    assert.equal(measured, 1)
    topRoute = 'stick/[id]'
    navListeners.get('blur')?.()
    size.resolve({ width: 4, height: 3 })
    assert.deepEqual(await outcome, { kind: 'stale' })
    assert.deepEqual(deleted.slice(1), ['tmp/stand-in.jpg'])
  }

  // Interrupted before measuring starts: the file goes at once, the size is never read.
  {
    const take = deferred<{ uri: string }>()
    let measured = 0
    const outcome = captureShot(shots, () => take.promise, async () => { measured += 1; return { width: 1, height: 1 } })
    app('background')
    take.resolve({ uri: 'tmp/early.jpg' })
    assert.deepEqual(await outcome, { kind: 'stale' })
    assert.equal(measured, 0)
    assert.deepEqual(deleted.slice(2), ['tmp/early.jpg'])
  }

  // Measuring fails after the camera was lost: deleted once, and no "That photo didn't work".
  {
    const size = deferred<{ width: number; height: number }>()
    const outcome = captureShot(shots, async () => ({ uri: 'tmp/lost.jpg' }), () => size.promise)
    await ticks()
    cameraLost = true
    render()
    size.reject(new Error('gone'))
    assert.deepEqual(await outcome, { kind: 'stale' })
    assert.deepEqual(deleted.slice(3), ['tmp/lost.jpg'])
    cameraLost = false
    render()
  }

  // On paper's own More sheet doesn't count as leaving. A capture that fails while current says so.
  {
    const before = retired
    topRoute = 'more'
    navListeners.get('blur')?.()
    assert.equal(retired, before, 'More over On paper keeps Snap')
    assert.deepEqual(await captureShot(shots, async () => { throw new Error('busy') }, async () => ({ width: 1, height: 1 })), { kind: 'failed' })
  }

  // A new capture after coming back reaches review. Keep it is copying when the app is interrupted: review ends,
  // the file stays for the save, the save's late result finds no review to report to, and its release deletes the
  // file once.
  {
    const outcome = await captureShot(shots, async () => ({ uri: 'tmp/new.jpg', width: 4, height: 3 }), async () => ({ width: 1, height: 1 }))
    assert.deepEqual(outcome, { kind: 'review', shot: { uri: 'tmp/new.jpg', width: 4, height: 3 } })
    screen.review = 'tmp/new.jpg'
    assert.equal(shots.isReviewing('tmp/new.jpg'), true)
    const release = shots.hold('tmp/new.jpg')
    app('inactive')
    assert.equal(screen.review, null, 'the unkept review is gone')
    assert.equal(shots.isReviewing('tmp/new.jpg'), false, 'a late Keep result gives no feedback')
    assert.equal(deleted.includes('tmp/new.jpg'), false, 'not while the save reads it')
    release()
    assert.equal(deleted.filter((uri) => uri === 'tmp/new.jpg').length, 1)
  }

  runtime.unmount()
  assert.equal(appListeners.size, 0)
  assert.equal(navListeners.size, 0)
  assert.equal(new Set(deleted).size, deleted.length, 'every file deleted exactly once')
})()

console.log('Paper camera checks passed')
