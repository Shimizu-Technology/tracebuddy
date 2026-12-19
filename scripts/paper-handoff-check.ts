// useStickHandoff, the switch from On paper to Stick to paper (#93), run from scripts/paper-hook-check.ts. The
// hook's real source runs in Node (paper-hook-harness) against a fake of the native TraceBuddyHandoffAuthority
// with the same contract as the Swift one, which mobile/modules/tracebuddy-ar/tests/CameraSessionChecks.swift runs.
import assert from 'node:assert/strict'
import { paperStore } from '../mobile/src/features/paper/paperStore'
import * as paperStoreModule from '../mobile/src/features/paper/paperStore'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import { paperTheme } from '../mobile/src/features/paper/paperTheme'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness'

// The camera comes back whenever the hand-off to Stick to paper doesn't happen.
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
    // TraceBuddyHandoffAuthority's contract (tests/CameraSessionChecks.swift runs the Swift one): one intent,
    // opened only while the app is natively active, ended by resigning active unless admitted.
    const authority = {
      active: true,
      issued: 0,
      intent: null as { id: number; phase: 'awaiting' | 'stopped' | 'departed' | 'admitted' } | null,
      resign() { authority.active = false; if (authority.intent?.phase !== 'admitted') authority.intent = null },
      becomeActive() { authority.active = true },
      begin() {
        if (!authority.active) return 0
        authority.issued += 1
        authority.intent = { id: authority.issued, phase: 'awaiting' }
        return authority.issued
      },
      end(id: number | undefined) { if (authority.intent?.id === id) authority.intent = null },
      certifyStop(id: number) {
        const current = authority.intent
        if (!authority.active || current?.id !== id) return false
        if (current.phase === 'awaiting') current.phase = 'stopped'
        return current.phase === 'stopped'
      },
      depart(id: number | undefined) {
        const current = authority.intent
        if (!authority.active || current?.id !== id || current.phase !== 'stopped') return false
        current.phase = 'departed'
        return true
      },
      admit(id: number) {
        const current = authority.intent
        if (current?.id !== id) return false
        if (current.phase === 'admitted') return true
        if (!authority.active || current.phase !== 'departed') return false
        current.phase = 'admitted'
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
        '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': {
          beginCameraHandoff: () => authority.begin(),
          departCameraHandoff: (intent: number | undefined) => authority.depart(intent),
          endCameraHandoff: (intent: number | undefined) => authority.end(intent),
        },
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
      /**
       * The app's state changes: natively first (the authority hears willResignActive or didBecomeActive on the
       * main thread), then AppState.currentState, then (optionally later) the listeners hear it.
       */
      app(state: string, notify = true) {
        if (state === 'active') authority.becomeActive()
        else authority.resign()
        AppState.currentState = state
        if (notify) for (const listener of [...appListeners]) listener(state)
        screen.render()
      },
      render() { screen.hook = render() },
      /**
       * The native preview reports its verified stop for `key`, as TraceBuddyCameraView does: the intent as its
       * token only while the authority certifies it.
       */
      stop(key: number) { screen.hook.released(key, authority.certifyStop(key) ? key : undefined) },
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
  // #93 recheck: the native stop is delivered after the app already resigned active (the native side ended the
  // intent on willResignActive) but before JavaScript's AppState hears anything. Both cached checks still pass,
  // so only the intent decides: nothing opens, and the attempt ends when AppState catches up.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    const token = authority.certifyStop(key) ? key : undefined
    authority.resign() // willResignActive, natively, before the event reaches JavaScript
    screen.hook.released(key, token)
    assert.equal(opened.length, 0, 'a stop from before the interruption opens nothing')
    authority.becomeActive()
    screen.app('inactive')
    assert.equal(screen.hook.handedOff, false, 'the attempt ends when JavaScript hears')
    screen.app('active')
    screen.hook.released(key, token)
    assert.equal(opened.length, 0, 'nor after coming back')
  }

  // The same with the app active again before delivery, and JavaScript never seeing "inactive" at all (the
  // change was coalesced): still nothing, and the busy card's Try again opens a fresh intent.
  {
    paperStore.set({ sheetOpen: true })
    const { screen, opened, authority, timers } = load({ focused: true })
    screen.blur()
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.stop(key) // a valid stop while More is open
    authority.resign() // resign and become active again, natively, while More is still open
    authority.becomeActive()
    paperStore.set({ sheetOpen: false })
    screen.focus()
    assert.equal(opened.length, 0, 'the intent ended before navigation: nothing opens')
    timers.advance(paperTheme.timing.cameraReleaseMs)
    screen.render()
    assert.equal(screen.hook.stuck, true, 'the wait offers Try again and a way back')
    screen.hook.retry()
    screen.render()
    assert.notEqual(screen.hook.releaseKey, key, 'Try again is a new intent')
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'a fresh stop for the retry opens Stick to paper')
  }

  // Finding 1 on 8a70aa6: a delayed release key. Start opens the intent; the app goes inactive and active again
  // natively before the key reaches the preview, which then finds itself idle and reports "stopped" for the old
  // key. JavaScript never saw "inactive". The old intent can't be certified, so the stop carries no token and
  // nothing opens; Try again's new intent works.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority, timers } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    authority.resign()
    authority.becomeActive()
    screen.stop(key) // the key arrives natively only now
    assert.equal(opened.length, 0, 'an old intent opens nothing after an inactive-active cycle')
    timers.advance(paperTheme.timing.cameraReleaseMs)
    screen.render()
    assert.equal(screen.hook.stuck, true)
    screen.hook.retry()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'an intentional retry opens Stick to paper')
  }

  // Finding 1: Start while the app is natively inactive (JavaScript still thinks it is active) does nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority, timers } = load({ focused: true })
    authority.resign()
    screen.hook.start()
    screen.render()
    assert.equal(screen.hook.handedOff, false, 'no switch begins')
    timers.advance(paperTheme.timing.cameraReleaseMs * 2)
    assert.equal(opened.length, 0)
    authority.becomeActive()
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1, 'a new tap after coming back works')
  }

  // Finding 1: the destination. JavaScript departs, then navigates with the intent; the app goes inactive
  // before Stick to paper mounts. The AR screen's admission fails, now and after coming back, and the camera
  // screen restarts its camera when it is focused again. A new tap admits normally.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority, restarted } = load({ focused: true })
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    assert.equal(opened.length, 1)
    const [, , intent] = opened[0] as [unknown, unknown, number]
    assert.equal(intent, screen.hook.releaseKey, 'the route carries the departed intent')
    authority.resign()
    assert.equal(authority.admit(intent), false, 'no admission after an interruption before mounting')
    authority.becomeActive()
    assert.equal(authority.admit(intent), false, 'and no revival on foreground')
    screen.blur() // Stick to paper on top
    screen.focus() // it expired and went back
    assert.equal(restarted(), 1, 'the camera screen gets its camera back')
    assert.equal(screen.hook.handedOff, false)
    screen.hook.start()
    screen.render()
    screen.stop(screen.hook.releaseKey)
    const [, , next] = opened[1] as [unknown, unknown, number]
    assert.equal(authority.admit(next), true, 'a new intentional switch is admitted')
  }

  // Repeated delivery of a stop departs once.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.stop(key)
    assert.equal(opened.length, 1, 'opened')
    screen.stop(key)
    screen.hook.released(key, key)
    assert.equal(opened.length, 1, 'a repeated stop never departs twice')
    assert.equal(authority.depart(key), false)
  }

  // Finding 1: a cancel ends the native intent, so a late native certification for it is impossible; a remount
  // starts with no intent and ends the one it had.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened, authority, runtime } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.hook.cancel()
    screen.render()
    assert.equal(authority.certifyStop(key), false, 'a cancelled intent certifies nothing')
    assert.ok(screen.hook.releaseKey < 0, 'the camera is wanted again under a key that names no intent')
    screen.hook.start()
    screen.render()
    const live = screen.hook.releaseKey
    runtime.unmount()
    assert.equal(authority.certifyStop(live), false, 'unmounting while waiting ends the intent')
    assert.equal(opened.length, 0)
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

  // An intent is used once: a repeated delivery of the same stop after coming back from AR opens nothing.
  {
    paperStore.set({ sheetOpen: false })
    const { screen, opened } = load({ focused: true })
    screen.hook.start()
    screen.render()
    const key = screen.hook.releaseKey
    screen.stop(key)
    assert.equal(opened.length, 1)
    screen.blur()
    screen.focus()
    screen.hook.released(key, key)
    assert.equal(opened.length, 1, 'a repeated stop never reopens it')
  }
})()

// Close, a system Back and the expired-intent callback can all arrive before the view unmounts.
for (const routeExit of ['close', 'system Back', 'blocked New picture', 'expiry']) {
  const runtime = createHookRuntime()
  let beforeRemove: ((event: { defaultPrevented: boolean }) => void) | undefined
  let locked = true
  let focused = true
  const calls: string[] = []
  const navigation = {
    isFocused: () => focused,
    addListener: (event: string, listener: typeof beforeRemove) => {
      assert.equal(event, 'beforeRemove')
      beforeRemove = listener
      return () => { beforeRemove = undefined }
    },
  }
  const { useStickExit } = loadHookModule<typeof import('../mobile/src/features/paper/useStickExit')>(
    'mobile/src/features/paper/useStickExit.ts', {
      react: { ...runtime.React, useLayoutEffect: runtime.React.useEffect },
      'expo-router': { useNavigation: () => navigation },
      './childModeState': { childModeState: { has: () => locked } },
      '../../../modules/tracebuddy-ar/src/TraceBuddyARModule': { endCameraHandoff: (id: number) => calls.push('end ' + id) },
    },
  )
  const owner = {}
  const back = () => calls.push('back')
  // Lock is already armed even before the screen commits the locked UI.
  const exitDuringLock = runtime.render(useStickExit, 17, owner, false)
  beforeRemove!({ defaultPrevented: false })
  exitDuringLock(back)
  assert.deepEqual(calls, [], 'no revocation while entering child mode')
  const exitWhileLocked = runtime.render(useStickExit, 17, owner, true)
  beforeRemove!({ defaultPrevented: false })
  exitWhileLocked(back)
  // Unlock updates the synchronous owner flag before React commits the unlocked screen.
  // Exercise the tougher listener order: the exit listener sees the event *before* the
  // still-locked navigation guard prevents it.
  locked = false
  const event = { defaultPrevented: false }
  const preventWhileLocked = (attempt: typeof event) => { attempt.defaultPrevented = true }
  for (const listener of [beforeRemove!, preventWhileLocked]) listener(event)
  assert.equal(event.defaultPrevented, true)
  exitWhileLocked(back)
  assert.deepEqual(calls, [], 'no revocation while unlock is still committing')
  const exit = runtime.render(useStickExit, 17, owner, false)
  beforeRemove!({ defaultPrevented: true })
  assert.deepEqual(calls, [], 'a blocked removal keeps the handoff')
  if (routeExit === 'blocked New picture') {
    // The underlying editor refuses dismissal when its save fails. Stick never loses focus.
    const dismiss = () => {
      calls.push('dismiss')
      beforeRemove!({ defaultPrevented: false })
    }
    exit(dismiss)
    exit(back, 'expired')
    exit(dismiss)
    exit(back)
    assert.deepEqual(calls, ['end 17', 'dismiss', 'dismiss', 'back'], 'retry or close after a blocked dismissal')
  } else {
    if (routeExit === 'close') exit(back)
    else if (routeExit === 'expiry') exit(back, 'expired')
    else beforeRemove!({ defaultPrevented: false })
    assert.equal(calls[0], 'end 17', 'the grant is revoked before navigation or unmount')
    exit(back, 'expired')
    assert.deepEqual(calls, routeExit === 'system Back' ? ['end 17'] : ['end 17', 'back'])
  }
  focused = false
  exit(() => assert.fail('a departing screen must not navigate again'))
  runtime.unmount()
  assert.equal(beforeRemove, undefined)
}
