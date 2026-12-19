// Runs a screen hook's real source in Node, without React Native: the file is transpiled with TypeScript and
// its imports are answered from `modules` (fakes for native modules, the real pure modules otherwise).
// React's hooks are a minimal single-component runtime: state, refs, memos and effects, with effects run after
// each render and re-rendering until state settles.
import { readFileSync } from 'node:fs'
import ts from 'typescript'

type Effect = { deps?: readonly unknown[]; cleanup?: void | (() => void) }

export function createHookRuntime() {
  const slots: unknown[] = []
  let cursor = 0
  let dirty = false
  let unmounted = false
  let afterUnmount = 0
  let pending: (() => void)[] = []
  const changed = (before: readonly unknown[] | undefined, after: readonly unknown[] | undefined) =>
    !before || !after || before.length !== after.length || before.some((value, index) => !Object.is(value, after[index]))

  const React = {
    useState<T>(initial: T | (() => T)) {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => T)() : initial
      const set = (next: T | ((value: T) => T)) => {
        if (unmounted) afterUnmount += 1
        const value = typeof next === 'function' ? (next as (value: T) => T)(slots[slot] as T) : next
        if (Object.is(value, slots[slot])) return
        slots[slot] = value
        dirty = true
      }
      return [slots[slot] as T, set] as const
    },
    useRef<T>(initial: T) {
      const slot = cursor++
      if (!(slot in slots)) slots[slot] = { current: initial }
      return slots[slot] as { current: T }
    },
    useMemo<T>(make: () => T, deps: readonly unknown[]) {
      const slot = cursor++
      const memo = slots[slot] as { value: T; deps: readonly unknown[] } | undefined
      if (memo && !changed(memo.deps, deps)) return memo.value
      const value = make()
      slots[slot] = { value, deps }
      return value
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      const memo = React.useMemo
      return memo(() => callback, deps)
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const slot = cursor++
      const previous = slots[slot] as Effect | undefined
      if (previous && !changed(previous.deps, deps)) return
      slots[slot] = { ...previous, deps }
      pending.push(() => {
        if (typeof previous?.cleanup === 'function') previous.cleanup()
        ;(slots[slot] as Effect).cleanup = effect()
      })
    },
    get useLayoutEffect() { return React.useEffect },
  }

  function render<A extends unknown[], R>(hook: (...args: A) => R, ...args: A) {
    let result!: R
    for (let pass = 0; pass < 25; pass += 1) {
      cursor = 0
      dirty = false
      result = hook(...args)
      const effects = pending
      pending = []
      effects.forEach((run) => run())
      if (!dirty) return result
    }
    throw new Error('The hook kept updating its state')
  }

  function unmount() {
    unmounted = true
    for (const slot of slots) {
      const cleanup = (slot as Effect | undefined)?.cleanup
      if (typeof cleanup === 'function') cleanup()
    }
  }

  return { React, render, unmount, isDirty: () => dirty, updatesAfterUnmount: () => afterUnmount }
}

export function createFakeTimers() {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number; run: () => void }>()
  return {
    setTimeout: (run: () => void, ms = 0) => {
      const id = nextId++
      timers.set(id, { at: now + ms, run })
      return id
    },
    clearTimeout: (id: number | undefined) => { if (id !== undefined) timers.delete(id) },
    advance(ms: number) {
      const until = now + ms
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].run()
      }
      now = until
    },
    pending: () => timers.size,
  }
}

/** Each file is compiled once per run. A check that models many devices loads the same modules hundreds of times. */
const compiled = new Map<string, (...args: unknown[]) => void>()
function compileHookModule(file: string, names: string[]) {
  const key = [file, ...names].join('|')
  let run = compiled.get(key)
  if (!run) {
    const { outputText } = ts.transpileModule(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    })
    run = new Function('require', 'module', 'exports', ...names, outputText) as (...args: unknown[]) => void
    compiled.set(key, run)
  }
  return run
}

/** Loads `file` (relative to the repo root) with its imports answered from `modules`. */
export function loadHookModule<T>(file: string, modules: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as T }
  const require = (name: string): unknown => {
    if (name === './syncedValue' && !(name in modules)) return loadSyncedValue(modules)
    if (!(name in modules)) throw new Error(`${file} imports ${name}, which the check doesn't provide`)
    return modules[name]
  }
  const names = Object.keys(globals)
  compileHookModule(file, names)(require, module, module.exports, ...names.map((name) => globals[name]))
  return module.exports
}

/** `modules` with everything else stubbed: any other import gives functions that return undefined. */
export function stubbedModules(modules: Record<string, unknown>) {
  const stub = new Proxy({}, { get: (_target, name) => name === '__esModule' ? true : () => undefined })
  return new Proxy(modules, {
    has: (_target, name) => name !== './syncedValue' || name in modules,
    get: (_target, name: string) => name in modules ? modules[name] : name === './syncedValue' ? undefined : stub,
  })
}

export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
export const ticks = async (count = 6) => { for (let i = 0; i < count; i += 1) await tick() }
/** scheduleOnUI for checks where the UI thread runs every write at once. */
export const runNow = (run: (...args: never[]) => void, ...args: never[]) => run(...args)
/** A shared value on such a UI thread. It is also its own SyncedValue, because every read is up to date. */
export const shared = (value: number) => {
  let current = value
  const get = () => current
  const set = (next: number) => { current = next }
  return { get, set, shared: { get, set }, read: get, write: set }
}

/** The real syncedValue.ts, over the same fake React, Reanimated and Worklets as the module that imports it. */
export function loadSyncedValue(modules: Record<string, unknown>) {
  return loadHookModule<typeof import('../mobile/src/features/paper/syncedValue')>('mobile/src/features/paper/syncedValue.ts', {
    react: modules.react ?? {},
    'react-native-reanimated': modules['react-native-reanimated'] ?? {},
    'react-native-worklets': modules['react-native-worklets'] ?? { scheduleOnUI: runNow },
  })
}

/**
 * The UI thread as Reanimated 4 has it (react-native-reanimated/src/mutables.ts): a JS-thread `set` and
 * `scheduleOnUI` only join a queue, and a JS-thread `get` returns the old value until `runUI` runs that queue.
 * `onUI` runs something as the UI thread would (a gesture frame): its writes land at once.
 */
export function createUIThread() {
  const queue: (() => void)[] = []
  let running = false
  function onUI<T>(work: () => T) {
    const before = running
    running = true
    try { return work() } finally { running = before }
  }
  function sharedValue<T>(initial: T) {
    let current = initial
    return {
      get: () => current,
      set: (next: T) => {
        if (running) current = next
        else queue.push(() => { current = next })
      },
    }
  }
  const scheduleOnUI = (run: (...args: never[]) => void, ...args: never[]) => { queue.push(() => run(...args)) }
  const { createSyncedValue } = loadSyncedValue({ 'react-native-worklets': { scheduleOnUI } })
  /** What the paper screens pass around: the SyncedValue, plus the raw `get` and `set` for the check itself. */
  const synced = (initial: number) => {
    const value = sharedValue(initial)
    return { ...value, ...createSyncedValue(value as never, sharedValue(0) as never) }
  }
  return {
    onUI, sharedValue, scheduleOnUI, synced,
    /** The UI thread catches up: every queued write and worklet runs, in order. */
    runUI: () => onUI(() => { while (queue.length) queue.shift()!() }),
    /** Only the next `count` queued jobs run. */
    runSome: (count: number) => onUI(() => { queue.splice(0, count).forEach((run) => run()) }),
    queued: () => queue.length,
  }
}

// Capture the callbacks the components register with the native gesture builder. They are worklets: with `onUI`
// they run as the UI thread.
export function gestureHarness(onUI: <T>(work: () => T) => T = (work) => work()) {
  const builders: Record<string, (...args: never[]) => unknown>[] = []
  const chain = () => {
    const handlers: Record<string, (...args: never[]) => unknown> = {}
    builders.push(handlers)
    const builder: Record<string, unknown> = new Proxy({}, {
      get: (_target, name: string) => (value: unknown) => {
        if (typeof value === 'function') handlers[name] = ((...args: never[]) => onUI(() => (value as (...args: never[]) => unknown)(...args))) as never
        return builder
      },
    })
    return builder
  }
  return { builders, chain }
}
