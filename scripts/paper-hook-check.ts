import assert from 'node:assert/strict'
import * as paperModel from '../mobile/src/features/paper/paperModel'
import { readRememberedSetup } from '../mobile/src/features/paper/paperModel'
import type { GuideSetup, ScreenOrientation } from '../mobile/src/features/paper/paperModel'
import * as paperThemeModule from '../mobile/src/features/paper/paperTheme'
import * as setupPersistence from '../mobile/src/features/paper/setupPersistence'
import * as setupTracker from '../mobile/src/features/paper/setupTracker'
import { createOperationQueue } from '../mobile/practiceOperations'
import { tick, ticks, shared, createHookRuntime, loadHookModule } from './paper-hook-harness'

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

await import('./paper-handoff-check')
await import('./paper-lift-check')
await import('./paper-bridge-check')
await import('./paper-fade-check')
await import('./paper-exit-check')
await import('./paper-sync-check')

console.log('Paper hook checks passed: background flush, Stick hand-off, setup recovery, fade steps, spoken fade after a turn, delayed gesture identity, temporary More lift, edge restore, exit safety, and no stale shared-value reads.')
