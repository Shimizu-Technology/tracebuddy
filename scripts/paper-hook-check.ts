import assert from 'node:assert/strict'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import { readRememberedSetup } from '../mobile/src/features/paper/paperModel'
import type { GuideSetup, ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import { paperStore } from '../mobile/src/features/paper/paperStore'
import * as paperStoreModule from '../mobile/src/features/paper/paperStore'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, shared, createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

// 1. useRememberedSetup itself: the app goes to the background in the middle of a gesture (fingers down, the
//    gesture hasn't finished, so nothing has called persist). The AppState listener's flush saves the guide as
//    it is right then, for the orientation that owns it.
await (async () => {
  let stored: string | null = null
  const appState = new Set<(state: string) => void>()
  const runtime = createHookRuntime()
  const { useRememberedSetup } = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react: runtime.React,
      'react-native': {
        AppState: {
          addEventListener: (_type: string, listener: (state: string) => void) => {
            appState.add(listener)
            return { remove: () => appState.delete(listener) }
          },
        },
      },
      '../../data/nativeStorage': {
        readLocalSetting: async () => { await tick(); return stored },
        writeLocalSettingInQueue: async (_key: string, raw: string) => { await tick(); stored = raw },
        queueDrawingPreferencesOperation: createOperationQueue(),
      },
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
  )
  const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  const run = (orientation: ScreenOrientation) => runtime.render(useRememberedSetup, orientation, values as never, geometry, false)

  run('portrait')
  await ticks()
  const hook = run('portrait')
  assert.equal(hook.hydrated, true, 'loaded')
  assert.equal(appState.size, 1, 'listening to AppState')

  hook.beginEdit() // the gesture starts (useGuideGesture's onStart)
  values.x.set(33) // fingers move; the gesture never finishes
  values.y.set(-12)
  values.scale.set(1.3)
  for (const listener of appState) listener('background')
  await ticks()
  const saved: GuideSetup | undefined = readRememberedSetup(stored, 'portrait')?.setup
  assert.ok(saved, 'the background flush saved')
  assert.deepEqual({ x: saved.x, y: saved.y, scale: saved.scale }, { x: 33, y: -12, scale: 1.3 }, 'the in-progress gesture, as it was')
  assert.equal(readRememberedSetup(stored, 'landscape')?.setup, undefined, 'for portrait only')

  // Leaving the screen flushes too.
  hook.beginEdit()
  values.x.set(40)
  runtime.unmount()
  await ticks()
  assert.equal(readRememberedSetup(stored, 'portrait')?.setup.x, 40, 'closing mid-gesture saves it')
  assert.equal(appState.size, 0, 'and stops listening')
})()

// 2. useStickHandoff: the camera comes back whenever the hand-off to Stick to paper doesn't happen.
await (async () => {
  const load = (focus: { focused: boolean }) => {
    const runtime = createHookRuntime()
    const timers = createFakeTimers()
    const opened: unknown[] = []
    let restarted = 0
    const appListeners = new Set<(state: string) => void>()
    const AppState = {
      currentState: 'active',
      addEventListener: (_type: string, listener: (state: string) => void) => {
        appListeners.add(listener)
        return { remove: () => appListeners.delete(listener) }
      },
    }
    let focusEffect: (() => void | (() => void)) | null = null
    let focusCleanup: void | (() => void)
    const navigation = { isFocused: () => focus.focused }
    // TraceBuddyReleaseAuthority's contract: one valid token, used once, revoked when the app resigns active.
    const authority = {
      issued: 0,
      valid: null as number | null,
      certify() { authority.issued += 1; authority.valid = authority.issued; return authority.issued },
      revokeAll() { authority.valid = null },
      consume(token: number | undefined) {
        if (token === undefined || token !== authority.valid) return false
        authority.valid = null
        return true
      },
    }
    const { useStickHandoff } = loadHookModule<typeof import('../mobile/src/features/paper/useStickHandoff')>(
      'mobile/src/features/paper/useStickHandoff.ts',
      {
        react: runtime.React,
        'react-native': { AppState },
        'expo-router': {
          useNavigation: () => navigation,
          useFocusEffect: (effect: () => void | (() => void)) => { focusEffect = effect },
        },
        '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { consumeCameraRelease: (token: number | undefined) => authority.consume(token) },
        './paperNavigation': { canStickToPaper: true, openStickToPaper: (...args: unknown[]) => { opened.push(args) } },
        './paperStore': paperStoreModule,
        './paperTheme': paperThemeModule,
      },
      timers,
    )
    const params = { id: 'happy-crab' }
    const restartCamera = () => { restarted += 1 }
    const camera = { allowed: true }
    const render = () => runtime.render(useStickHandoff, params, undefined, restartCamera, camera.allowed)
    const screen = {
      hook: render(),
      camera,
      /** The app's state changes: AppState.currentState first, then (optionally later) the listeners hear it. */
      app(state: string, notify = true) {
        AppState.currentState = state
        if (notify) for (const listener of [...appListeners]) listener(state)
        screen.render()
      },
      render() { screen.hook = render() },
      /** The native preview reports its verified stop for `key`, with a fresh token. */
      stop(key: number) { screen.hook.released(key, authority.certify()) },
      focus() {
        focus.focused = true
        focusCleanup = focusEffect?.()
        screen.render()
      },
      blur() {
        focus.focused = false
        if (typeof focusCleanup === 'function') focusCleanup()
        focusCleanup = undefined
        screen.render()
      },
    }
    if (focus.focused) screen.focus()
    return { screen, timers, opened, restarted: () => restarted, runtime, authority }
  }

  // Waiting starts after this focus began (iPad card: no native sheet, the screen keeps focus), then something
  // else takes focus before AR opens. The camera must come back, and its late release opens nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, timers, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    assert.equal(screen.hook.handedOff, true, 'the camera lets go')
    const key = screen.hook.releaseKey
    screen.blur()
    assert.equal(screen.hook.handedOff, false, 'blur while waiting gives the camera back')
    screen.stop(key)
    timers.advance(paperTheme.timing.cameraReleaseMs * 2)
    assert.equal(opened.length, 0, 'and AR never opens, even when the old release arrives late')
    assert.equal(timers.pending(), 0)
  }

  // No timer opens AR: only the camera's stop for the current key does. Waiting too long offers Try again,
  // and a stop for the key before the retry doesn't count.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, timers, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const first = screen.hook.releaseKey
    timers.advance(paperTheme.timing.cameraReleaseMs * 3)
    screen.render()
    assert.equal(opened.length, 0, 'the timer never opens AR')
    assert.equal(screen.hook.stuck, true, 'it offers Try again and a way back')
    assert.equal(screen.hook.handedOff, true, 'and the camera stays off while the old session may still run')
    screen.hook.retry()
    screen.render()
    assert.notEqual(screen.hook.releaseKey, first, 'Try again asks under a new key')
    assert.equal(screen.hook.stuck, false)
    screen.stop(first)
    assert.equal(opened.length, 0, 'a stop for the earlier key is stale')
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'the current stop opens AR')
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'once')
  }

  // A failed stop: the camera reports it couldn't stop. Offer Try again; Back gives the camera back and a
  // later stop for that key does nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.hook.blocked(key)
    screen.render()
    assert.equal(screen.hook.stuck, true)
    screen.hook.cancel()
    screen.render()
    assert.equal(screen.hook.handedOff, false, 'Back gives the camera back')
    assert.equal(screen.hook.stuck, false)
    screen.stop(key)
    assert.equal(opened.length, 0, 'a cancelled switch never revives')
    screen.hook.blocked(key)
    screen.render()
    assert.equal(screen.hook.stuck, false, 'nor does its late failure')
  }

  // The timer fires while the screen isn't focused (no blur reached it first): it declines and resets.
  {
    paperStore.set({ sheetOpen: false })
    const focus = { focused: true }
    const { screen, timers, opened } = load(focus)
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    focus.focused = false
    screen.stop(key)
    assert.equal(opened.length, 0, 'AR doesn\'t open over another screen')
    timers.advance(paperTheme.timing.cameraReleaseMs)
    screen.render()
    assert.equal(opened.length, 0)
    assert.equal(screen.hook.handedOff, false, 'and the camera comes back')
    screen.hook.start()
    assert.equal(timers.pending(), 1, 'Stick to paper can be tried again')
  }

  // The phone's native More sheet: the screen is blurred while More is open. Stick to paper waits for the
  // camera's stop and for More to close, the screen gets focus back, and AR opens.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, opened, restarted } = load({ focused: true })
    screen.blur() // More opened over it
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 0, 'not under More')
    paperStore.set({ sheetOpen: false }) // More closes...
    assert.equal(opened.length, 0, 'not before this screen has focus')
    screen.focus() // ...and the screen is focused again: still waiting
    assert.equal(opened.length, 1, 'AR opens')
    screen.blur() // AR on top
    screen.focus() // back from AR
    assert.equal(screen.hook.handedOff, false, 'coming back gives the camera back')
    assert.equal(restarted(), 1, 'and restarts it')
  }

  // The other order (#93 review): More closes and the screen is focused first, then the camera's stop arrives.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, opened } = load({ focused: true })
    screen.blur()
    screen.hook.start()
    screen.render()
    paperStore.set({ sheetOpen: false })
    screen.focus()
    assert.equal(opened.length, 0, 'nothing opens before the stop')
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'the stop opens AR once More is gone and the screen is in front')
  }

  // Control Center, the lock screen or backgrounding while waiting: the attempt ends, its key is spent, and the
  // camera is wanted again. A stop that arrives late, even after coming back, opens nothing; an intentional
  // Stick to paper afterwards works.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, timers } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.app('inactive')
    assert.equal(screen.hook.handedOff, false, 'interruption cancels the switch')
    assert.notEqual(screen.hook.releaseKey, key, 'and spends its key')
    screen.app('active')
    screen.stop(key)
    timers.advance(paperTheme.timing.cameraReleaseMs * 2)
    assert.equal(opened.length, 0, 'a late stop after foregrounding opens nothing')
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'an intentional retry opens AR')
  }

  // The stop is reported while the app is already inactive but before this screen hears about it: a focused
  // screen alone doesn't authorize AR. When the app's change arrives the attempt ends.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.app('background', false)
    screen.stop(key)
    assert.equal(opened.length, 0, 'not while the app is inactive')
    screen.app('background')
    screen.app('active')
    screen.blur()
    screen.focus()
    assert.equal(opened.length, 0, 'nor after coming back')
    assert.equal(screen.hook.handedOff, false)
  }

  // More open, stop received, then an interruption, then More closes: nothing opens.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, opened } = load({ focused: true })
    screen.blur()
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    screen.app('inactive')
    screen.app('active')
    paperStore.set({ sheetOpen: false })
    screen.focus()
    assert.equal(opened.length, 0, 'the interrupted attempt stays ended')
  }

  // Stuck, then camera permission is turned off: in that same render the busy card yields to the permission
  // choices, the attempt ends, and a late stop or coming back opens nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.hook.blocked(key)
    screen.render()
    assert.equal(screen.hook.stuck, true)
    screen.camera.allowed = false
    screen.render()
    assert.equal(screen.hook.stuck, false, 'no busy card over the permission choices')
    assert.equal(screen.hook.handedOff, false, 'the switch is cancelled')
    assert.notEqual(screen.hook.releaseKey, key)
    screen.stop(key)
    screen.app('inactive')
    screen.app('active')
    screen.blur()
    screen.focus()
    assert.equal(opened.length, 0, 'a late stop after the denial opens nothing')
    screen.hook.start()
    screen.render()
    assert.equal(screen.hook.handedOff, false, 'no switch without camera permission')
    screen.camera.allowed = true
    screen.render()
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'with permission back, an intentional switch works')
  }

  // The preview stopping as part of the switch is the point of the wait, not a reason to end it.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    screen.render()
    assert.equal(screen.hook.handedOff, true)
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1)
  }
  // #93 recheck: the native stop is delivered after the app already resigned active (the native side revoked its
  // token on willResignActive) but before JavaScript's AppState hears anything. Both cached checks still pass,
  // so only the token decides: nothing opens, and the attempt ends when AppState catches up.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    const token = authority.certify()
    authority.revokeAll() // willResignActive, natively, before the event reaches JavaScript
    screen.hook.released(key, token)
    assert.equal(opened.length, 0, 'a stop from before the interruption opens nothing')
    screen.app('inactive')
    assert.equal(screen.hook.handedOff, false, 'the attempt ends when JavaScript hears')
    screen.app('active')
    screen.hook.released(key, token)
    assert.equal(opened.length, 0, 'nor after coming back')
  }

  // The same with the app active again before delivery, and JavaScript never seeing "inactive" at all (the
  // change was coalesced): still nothing, and the busy card's Try again asks the camera for a new stop.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, opened, authority, timers } = load({ focused: true })
    screen.blur()
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.stop(key) // a valid stop while More is open
    authority.revokeAll() // resign and become active again, natively, while More is still open
    paperStore.set({ sheetOpen: false })
    screen.focus()
    assert.equal(opened.length, 0, 'the stop was revoked before navigation: nothing opens')
    timers.advance(paperTheme.timing.cameraReleaseMs)
    screen.render()
    assert.equal(screen.hook.stuck, true, 'the wait offers Try again and a way back')
    screen.hook.retry()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'a fresh stop for the retry opens Stick to paper')
  }

  // An older native build sends "stopped" without a token: Stick to paper never opens on it.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    screen.hook.released(screen.hook.releaseKey, undefined)
    assert.equal(opened.length, 0, 'no token, no Stick to paper')
  }

  // A token is used once: a repeated delivery of the same stop after coming back from AR opens nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    const token = authority.certify()
    screen.hook.released(key, token)
    assert.equal(opened.length, 1)
    screen.blur()
    screen.focus()
    screen.hook.released(key, token)
    assert.equal(opened.length, 1, 'a repeated stop never reopens it')
  }
})()

// 3. useRememberedSetup through failed saves, turns, leaving and coming back (#52, #87). One module instance
//    plays the app process: each mount gets a fresh component, the module-level state survives between them.
await (async () => {
  type Setup = Partial<GuideSetup>
  let stored: string | null = null
  let failWrites = false
  let readDelay = 1
  const runtimes: ReturnType<typeof createHookRuntime>[] = []
  const current = () => runtimes[runtimes.length - 1]
  const react = new Proxy({}, { get: (_target, name) => (current().React as Record<string | symbol, unknown>)[name] })
  const appState = new Set<(state: string) => void>()
  const queue = createOperationQueue()
  const writeRaw = async (raw: string) => {
    await tick()
    if (failWrites) throw new Error('disk full')
    stored = raw
  }
  const nativeStorage = {
    readLocalSetting: async () => { const value = stored; for (let i = 0; i < readDelay; i += 1) await tick(); return value },
    writeLocalSetting: (_key: string, serialize: () => string, isCurrent: () => boolean) =>
      queue(async () => { if (!isCurrent()) return false; await writeRaw(serialize()); return true }),
    writeLocalSettingInQueue: (_key: string, raw: string) => writeRaw(raw),
    queueDrawingPreferencesOperation: queue,
  }
  const hookModule = loadHookModule<typeof import('../mobile/src/features/paper/useRememberedSetup')>(
    'mobile/src/features/paper/useRememberedSetup.ts',
    {
      react,
      'react-native': {
        AppState: {
          addEventListener: (_type: string, listener: (state: string) => void) => {
            appState.add(listener)
            return { remove: () => appState.delete(listener) }
          },
        },
      },
      '../../data/nativeStorage': nativeStorage,
      '../../data/storageKeys': { savedAlignmentKey: 'tracebuddy.savedAlignment.v1' },
      './paperModel': paperModel,
      './paperTheme': paperThemeModule,
      './setupPersistence': setupPersistence,
      './setupTracker': setupTracker,
    },
  )
  const values = { x: shared(0), y: shared(0), scale: shared(1), rotation: shared(0), opacity: shared(0.5) }
  const geometry = { stage: { width: 390, height: 844 }, rest: { x: 195, y: 400 }, artWidth: 300 }
  const mount = () => { runtimes.push(createHookRuntime()) }
  const run = (orientation: ScreenOrientation) => current().render(hookModule.useRememberedSetup, orientation, values as never, geometry, false)
  const background = () => { for (const listener of appState) listener('background') }
  const edit = (hook: ReturnType<typeof run>, setup: Setup) => {
    hook.beginEdit()
    if (setup.x !== undefined) values.x.set(setup.x)
    if (setup.opacity !== undefined) values.opacity.set(setup.opacity)
  }
  const saved = (orientation: ScreenOrientation) => readRememberedSetup(stored, orientation)?.setup

  // Saved before: portrait x 5, landscape x -5.
  stored = paperModel.serializeRememberedSetup(paperModel.serializeRememberedSetup(null, 'portrait', { ...paperModel.defaultGuideSetup, x: 5 }), 'landscape', { ...paperModel.defaultGuideSetup, x: -5 })

  mount()
  run('portrait')
  await ticks()
  let hook = run('portrait')
  assert.equal(values.x.get(), 5, 'portrait loads')

  // A fade drag and a move, interrupted by the background while the disk is full.
  failWrites = true
  edit(hook, { x: 30, opacity: 0.8 })
  background()
  await ticks()
  assert.equal(saved('portrait')?.x, 5, 'the save failed')

  // Turn away: landscape loads; its own edit also fails to save.
  run('landscape')
  await ticks(12)
  hook = run('landscape')
  assert.equal(hook.hydrated, true)
  assert.equal(values.x.get(), -5, 'landscape shows its own setup')
  edit(hook, { x: -40 })
  hook.persist()
  background()
  await ticks()

  // And back: portrait shows the newest edit, not the older stored record.
  run('portrait')
  await ticks(12)
  hook = run('portrait')
  assert.equal(hook.hydrated, true)
  assert.deepEqual({ x: values.x.get(), opacity: values.opacity.get() }, { x: 30, opacity: 0.8 }, 'the failed portrait edit is not replaced by the stored one')

  // Leave and open the screen again, still unable to save: both orientations keep their newest edit.
  current().unmount()
  await ticks()
  mount()
  run('portrait')
  await ticks(12)
  assert.equal(run('portrait').hydrated, true)
  assert.equal(values.x.get(), 30, 'revisiting portrait keeps the newest edit')
  run('landscape')
  await ticks(12)
  assert.equal(run('landscape').hydrated, true)
  assert.equal(values.x.get(), -40, 'revisiting landscape keeps the newest edit')

  // The disk recovers: the retry writes the newest setup for each orientation.
  failWrites = false
  background()
  await ticks(12)
  assert.deepEqual({ portrait: saved('portrait')?.x, opacity: saved('portrait')?.opacity, landscape: saved('landscape')?.x },
    { portrait: 30, opacity: 0.8, landscape: -40 }, 'the retry saved the newest adjustment for each orientation')

  // A slow read finishes after the screen has closed: it must not touch the guide.
  current().unmount()
  await ticks()
  mount()
  readDelay = 8
  values.x.set(999)
  run('portrait')
  current().unmount()
  await ticks(20)
  assert.equal(values.x.get(), 999, 'a load that finishes after leaving applies nothing')
  readDelay = 1
  await ticks()
})()

await import('./paper-lift-check')
await import('./paper-bridge-check')
await import('./paper-exit-check')

console.log('Paper hook checks passed: background flush, Stick hand-off, setup recovery, fade steps, delayed gesture identity, temporary More lift, edge restore, and exit safety.')
