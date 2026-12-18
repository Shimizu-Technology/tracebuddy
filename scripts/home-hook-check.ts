// Home's preference hooks, run from their real source with delayed and failing storage (see paper-hook-harness).
// Covers: a pending or failed read is never Simple, Retry, fresh and returning households, refocus after a
// Grown-ups change (layout kept, nothing confirmed until the read answers, Retry after a rejected one), two
// mounted readers (Home with a group, Home under the Picture sheet), late and stale results, a choice made
// while a read is in flight, taps before favorites are known, a saved heart surviving a relaunch, rapid and
// stale heart taps, and the library notice staying put while it retries and through a refocus reload.
import assert from 'node:assert/strict'

import { createOperationQueue } from '../mobile/practiceOperations.ts'
import { createArtFavoritePreference } from '../mobile/src/data/favoritePreference.ts'
import { artFavoritesKey } from '../mobile/src/data/storageKeys.ts'
import * as homeModel from '../mobile/src/features/home/homeModel.ts'
import * as preferenceReader from '../mobile/src/features/home/preferenceReader.ts'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

type ArtLevel = 'simple' | 'detailed'
type Runtime = ReturnType<typeof createHookRuntime>

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const ticks = async (count = 8) => { for (let i = 0; i < count; i += 1) await tick() }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

// expo-router's useFocusEffect, driven by the test: blur runs the cleanup, focus runs the effect again.
function createFocus(runtime: Runtime) {
  let focused = true
  let generation = 0
  return {
    useFocusEffect(effect: () => void | (() => void)) {
      runtime.React.useEffect(() => (focused ? effect() : undefined), [effect, focused, generation])
    },
    blur() { focused = false; generation += 1 },
    focus() { focused = true; generation += 1 },
  }
}

// ---------- useArtistLevel ----------

function artistHarness() {
  const runtime = createHookRuntime()
  const focus = createFocus(runtime)
  const reads: ReturnType<typeof deferred<string | null>>[] = []
  const writes: { level: ArtLevel; result: ReturnType<typeof deferred<boolean>> }[] = []
  const alerts: string[] = []
  const { useArtistLevel } = loadHookModule<typeof import('../mobile/src/features/home/useArtistLevel')>(
    'mobile/src/features/home/useArtistLevel.ts',
    {
      react: runtime.React,
      'react-native': { Alert: { alert: (title: string) => { alerts.push(title) } } },
      'expo-router': { useFocusEffect: focus.useFocusEffect },
      '../../data/artistLevel': {
        readArtistLevel: () => {
          const read = deferred<string | null>()
          reads.push(read)
          return read.promise.then((value) => (value === 'simple' || value === 'detailed' ? value : null))
        },
        writeArtistLevel: (level: ArtLevel) => {
          const result = deferred<boolean>()
          writes.push({ level, result })
          return result.promise
        },
      },
      './homeModel': homeModel,
      './preferenceReader': preferenceReader,
    },
  )
  const render = () => runtime.render(useArtistLevel)
  return { runtime, focus, reads, writes, alerts, render }
}

// A fresh household: nothing is shown as Simple and no selector appears until the read says there is no choice.
await (async () => {
  const h = artistHarness()
  let hook = h.render()
  assert.equal(hook.reading.status, 'loading')
  assert.equal(hook.style, undefined, 'pending is not Simple')
  assert.equal(hook.needsChoice, false, 'no Who’s drawing selector while the read is pending')
  h.reads[0].resolve(null)
  await ticks()
  hook = h.render()
  assert.equal(hook.style, 'simple', 'a confirmed missing choice draws Simple')
  assert.equal(hook.needsChoice, true, 'and asks who is drawing')
  h.runtime.unmount()
})()

// A returning Big artist household: Detailed from the first ready render, never a Simple flash.
await (async () => {
  const h = artistHarness()
  const seen: (ArtLevel | undefined)[] = [h.render().style]
  h.reads[0].resolve('detailed')
  await ticks()
  seen.push(h.render().style)
  assert.deepEqual(seen, [undefined, 'detailed'])
  assert.equal(h.render().needsChoice, false)
  h.runtime.unmount()
})()

// A failed read offers Retry, shows no selector and no style. Retry can fail again, then succeed.
await (async () => {
  const h = artistHarness()
  h.render()
  h.reads[0].reject(new Error('storage unavailable'))
  await ticks()
  let hook = h.render()
  assert.equal(hook.reading.status, 'failed')
  assert.equal(hook.style, undefined, 'a failed read is not Simple')
  assert.equal(hook.needsChoice, false, 'a failed read does not ask a returning household who is drawing')
  hook.retry()
  hook = h.render()
  assert.equal(hook.reading.status, 'retrying', 'the notice stays, disabled, while retrying')
  hook.retry()
  assert.equal(h.reads.length, 2, 'a second tap while retrying starts nothing')
  h.reads[1].reject(new Error('still unavailable'))
  await ticks()
  hook = h.render()
  assert.equal(hook.reading.status, 'failed', 'a repeated failure offers Retry again')
  hook.retry()
  h.reads[2].resolve('detailed')
  await ticks()
  assert.equal(h.render().style, 'detailed')
  h.runtime.unmount()
})()

// Refocus after a change in Grown-ups: the pictures keep their place (layout style), but nothing opens until
// the new read confirms the style. A rejected refocus read offers Retry instead of quietly keeping the old one.
await (async () => {
  const h = artistHarness()
  h.render()
  h.reads[0].resolve('simple')
  await ticks()
  assert.equal(h.render().style, 'simple')
  h.focus.blur()
  h.render()
  // Grown-ups saves Detailed while Home is covered; Home comes back and its read is slow.
  h.focus.focus()
  let hook = h.render()
  assert.equal(h.reads.length, 2, 'refocus reads again')
  assert.equal(hook.reading.status, 'loading')
  assert.equal(hook.style, undefined, 'no confirmed style while the refocus read runs, so Fish cannot open in Simple')
  assert.equal(hook.layoutStyle, 'simple', 'the pictures keep their place while it checks')
  assert.equal(hook.needsChoice, false)
  h.reads[1].resolve('detailed')
  await ticks()
  hook = h.render()
  assert.equal(hook.style, 'detailed', 'the late reply confirms the Grown-ups change')
  assert.equal(hook.layoutStyle, 'detailed')

  // The next refocus read is rejected: Retry, still no routing, layout kept.
  h.focus.blur(); h.render(); h.focus.focus(); h.render()
  h.reads[2].reject(new Error('flaky'))
  await ticks()
  hook = h.render()
  assert.equal(hook.reading.status, 'failed', 'a rejected refocus read is not ready')
  assert.equal(hook.style, undefined, 'and confirms nothing')
  assert.equal(hook.layoutStyle, 'detailed', 'layout stays')
  assert.equal(hook.needsChoice, false)
  hook.retry()
  hook = h.render()
  assert.equal(hook.reading.status, 'retrying')
  assert.equal(hook.layoutStyle, 'detailed', 'layout stays while retrying')
  h.reads[3].resolve('simple')
  await ticks()
  assert.equal(h.render().style, 'simple')

  // A refocus reply that lands after Home was covered again is ignored; the next focus reads afresh.
  h.focus.blur(); h.render(); h.focus.focus(); h.render()
  h.focus.blur(); h.render()
  h.reads[4].resolve('detailed')
  await ticks()
  hook = h.render()
  assert.equal(hook.style, undefined, 'a late reply after blur confirms nothing')
  assert.equal(hook.layoutStyle, 'simple')
  h.focus.focus(); h.render()
  h.reads[5].resolve('detailed')
  await ticks()
  assert.equal(h.render().style, 'detailed')
  h.runtime.unmount()
})()

// Home and a picture group are two mounted readers of the same choice. Each confirms on its own refocus.
await (async () => {
  const home = artistHarness()
  const group = artistHarness()
  home.render(); group.render()
  home.reads[0].resolve('simple'); group.reads[0].resolve('simple')
  await ticks()
  home.focus.blur(); home.render()
  group.focus.blur(); group.render()
  group.focus.focus(); home.render()
  let groupHook = group.render()
  assert.equal(groupHook.style, undefined, 'the group waits for its refocus read too')
  assert.equal(groupHook.layoutStyle, 'simple')
  group.reads[1].reject(new Error('down'))
  await ticks()
  groupHook = group.render()
  assert.equal(groupHook.reading.status, 'failed', 'the group offers Retry')
  assert.equal(groupHook.style, undefined)
  home.focus.focus()
  assert.equal(home.render().style, undefined, 'Home, back in front, confirms on its own read')
  home.reads[1].resolve('detailed')
  await ticks()
  assert.equal(home.render().style, 'detailed')
  assert.equal(group.render().style, undefined, 'the group still offers Retry')
  home.runtime.unmount(); group.runtime.unmount()
})()

// A read that answers after blur is dropped; the next focus reads again.
await (async () => {
  const h = artistHarness()
  h.render()
  h.focus.blur()
  h.render()
  h.reads[0].resolve('detailed')
  await ticks()
  assert.equal(h.render().reading.status, 'loading', 'late result after blur ignored')
  h.focus.focus()
  h.render()
  h.reads[1].resolve('simple')
  await ticks()
  assert.equal(h.render().style, 'simple')
  h.runtime.unmount()
})()

// Only the newest read counts: an older read that answers last can't replace a newer answer.
await (async () => {
  const h = artistHarness()
  h.render()
  h.reads[0].reject(new Error('down'))
  await ticks()
  h.render().retry()                         // read 1
  h.render()
  h.focus.blur(); h.render(); h.focus.focus() // read 2
  h.render()
  h.reads[2].resolve('detailed')
  await ticks()
  h.reads[1].resolve(null)                  // the retry's read answers last
  await ticks()
  assert.equal(h.render().style, 'detailed', 'late result after retry ignored')
  h.runtime.unmount()
})()

// A deliberate choice wins over a read that started before it and answers after it.
await (async () => {
  const h = artistHarness()
  h.render()
  h.reads[0].resolve(null)
  await ticks()
  let hook = h.render()
  assert.equal(hook.needsChoice, true)
  h.focus.blur(); h.render(); h.focus.focus()
  hook = h.render()                         // read 1 is in flight with the old (missing) value
  void hook.choose('detailed')
  void hook.choose('simple')
  assert.equal(h.writes.length, 1, 'a second pick while saving is ignored')
  h.writes[0].result.resolve(true)
  await ticks()
  hook = h.render()
  assert.equal(hook.style, 'detailed')
  assert.equal(hook.needsChoice, false)
  h.reads[1].resolve(null)
  await ticks()
  hook = h.render()
  assert.equal(hook.style, 'detailed', 'the stale read does not undo the choice')
  assert.equal(hook.needsChoice, false, 'or bring the selector back')
  h.runtime.unmount()
})()

// A choice that fails to save says so and changes nothing.
await (async () => {
  const h = artistHarness()
  h.render()
  h.reads[0].resolve(null)
  await ticks()
  void h.render().choose('detailed')
  h.writes[0].result.reject(new Error('disk full'))
  await ticks()
  const hook = h.render()
  assert.deepEqual(h.alerts, ['Could not save your choice'])
  assert.equal(hook.style, 'simple')
  assert.equal(hook.needsChoice, true)
  h.runtime.unmount()
})()

// ---------- useFavorites ----------

function favoritesStore(initial: string[] | null) {
  const store = new Map<string, string>()
  if (initial) store.set(artFavoritesKey, JSON.stringify(initial))
  const control = {
    failReads: false, failWrites: false,
    holdReads: null as null | ReturnType<typeof deferred<void>>, holdWrites: null as null | ReturnType<typeof deferred<void>>,
  }
  const read = async (key: string) => {
    await tick()
    if (control.holdReads) await control.holdReads.promise
    if (control.failReads) throw new Error('read failed')
    return store.get(key) ?? null
  }
  const write = async (key: string, value: string) => {
    await tick()
    if (control.holdWrites) await control.holdWrites.promise
    if (control.failWrites) throw new Error('write failed')
    store.set(key, value)
  }
  return { store, control, read, write, saved: () => JSON.parse(store.get(artFavoritesKey) ?? 'null') as string[] | null }
}

type FavoritePreference = ReturnType<typeof createArtFavoritePreference>

function favoritesHarness(
  storage: ReturnType<typeof favoritesStore>,
  // Screens open at the same time share the app's one preference (and its queue), as in nativeStorage.
  preference: FavoritePreference = createArtFavoritePreference(storage.read, storage.write, createOperationQueue()),
) {
  const runtime = createHookRuntime()
  const focus = createFocus(runtime)
  const calls = { set: 0 }
  const alerts: string[] = []
  const { useFavorites } = loadHookModule<typeof import('../mobile/src/features/home/useFavorites')>(
    'mobile/src/features/home/useFavorites.ts',
    {
      react: runtime.React,
      'react-native': { Alert: { alert: (title: string) => { alerts.push(title) } } },
      'expo-router': { useFocusEffect: focus.useFocusEffect },
      '../../data/nativeStorage': {
        artFavoritePreference: {
          read: preference.read,
          set: (id: string, favorite: boolean) => { calls.set += 1; return preference.set(id, favorite) },
        },
      },
      './preferenceReader': preferenceReader,
    },
  )
  return { runtime, focus, calls, alerts, render: () => runtime.render(useFavorites) }
}

// A failed read never shows an empty heart that can act: Fish stays a favorite, and Retry brings it back.
await (async () => {
  const storage = favoritesStore(['fish'])
  storage.control.failReads = true
  const h = favoritesHarness(storage)
  h.render()
  await ticks()
  let hook = h.render()
  assert.equal(hook.status, 'failed')
  assert.equal(hook.isFavorite('fish'), undefined, 'unknown, not “not a favorite”')
  hook.setFavorite('fish', true)
  hook.setFavorite('fish', false)
  await ticks()
  assert.equal(h.calls.set, 0, 'no heart change while favorites are unknown')
  assert.deepEqual(storage.saved(), ['fish'], 'the saved favorite survives')
  storage.control.failReads = false
  hook.retry()
  hook = h.render()
  assert.equal(hook.status, 'retrying')
  await ticks()
  hook = h.render()
  assert.equal(hook.status, 'ready')
  assert.equal(hook.isFavorite('fish'), true, 'Retry shows the saved heart')
  h.runtime.unmount()
})()

// A tap before favorites are known does nothing.
await (async () => {
  const storage = favoritesStore(['fish'])
  storage.control.holdReads = deferred<void>()
  const h = favoritesHarness(storage)
  let hook = h.render()
  assert.equal(hook.status, 'loading')
  hook.setFavorite('fish', true)
  storage.control.holdReads.resolve()
  storage.control.holdReads = null
  await ticks()
  hook = h.render()
  assert.equal(h.calls.set, 0, 'tap before readiness ignored')
  assert.equal(hook.isFavorite('fish'), true)
  h.runtime.unmount()
})()

// Rapid taps and a stale handler: one change, and the heart ends up as the person asked.
await (async () => {
  const storage = favoritesStore([])
  const h = favoritesHarness(storage)
  h.render()
  await ticks()
  let hook = h.render()
  assert.equal(hook.isFavorite('fish'), false)
  const staleAdd = () => hook.setFavorite('fish', !false) // a long-press handler from the render that showed an empty heart
  staleAdd()
  staleAdd()
  hook = h.render()
  assert.equal(hook.isSaving('fish'), true, 'the heart is saving')
  await ticks()
  hook = h.render()
  assert.equal(h.calls.set, 1, 'the double tap saved once')
  assert.equal(hook.isFavorite('fish'), true)
  assert.equal(hook.isSaving('fish'), false)
  staleAdd() // a late callback from the old render asks for “add” again
  await ticks()
  hook = h.render()
  assert.equal(hook.isFavorite('fish'), true, 'a stale add does not remove it')
  assert.deepEqual(storage.saved(), ['fish'])
  h.runtime.unmount()
})()

// A heart saved here survives a relaunch. While a refocus read runs the hearts show what was there but can't
// change, so nothing is decided from a list that may be stale; once the read lands they work again.
await (async () => {
  const storage = favoritesStore(null)
  const first = favoritesHarness(storage)
  first.render()
  await ticks()
  first.render().setFavorite('owl-doodle', true)
  await ticks()
  first.render()
  storage.control.holdReads = deferred<void>()
  first.focus.blur(); first.render(); first.focus.focus()
  let hook = first.render()
  assert.equal(hook.status, 'loading')
  assert.equal(hook.isFavorite('owl-doodle'), true, 'the heart keeps its place while checking')
  assert.equal(hook.canChange('fish'), false, 'but no heart can change until the read lands')
  hook.setFavorite('fish', true)
  storage.control.holdReads.resolve()
  storage.control.holdReads = null
  await ticks()
  hook = first.render()
  assert.equal(first.calls.set, 1, 'the tap during the refocus read was ignored')
  assert.equal(hook.canChange('fish'), true)
  hook.setFavorite('fish', true)
  await ticks()
  assert.deepEqual(first.render().ids, ['owl-doodle', 'fish'])
  first.runtime.unmount()

  const relaunched = favoritesHarness(storage)
  relaunched.render()
  await ticks()
  hook = relaunched.render()
  assert.equal(hook.isFavorite('owl-doodle'), true, 'saved heart after relaunch')
  assert.equal(hook.isFavorite('fish'), true)
  relaunched.runtime.unmount()
})()

// Two mounted readers: Home stays mounted under the picture sheet. The sheet removes Fish, then Home's
// refocus read fails. Home must not keep showing (or acting on) the old heart: it offers Retry instead.
await (async () => {
  const storage = favoritesStore(['fish', 'puppy'])
  const preference = createArtFavoritePreference(storage.read, storage.write, createOperationQueue())
  const home = favoritesHarness(storage, preference)
  home.render()
  await ticks()
  assert.equal(home.render().isFavorite('fish'), true)
  home.focus.blur(); home.render()

  const sheet = favoritesHarness(storage, preference)
  sheet.render()
  await ticks()
  sheet.render().setFavorite('fish', false)
  await ticks()
  assert.equal(sheet.render().isFavorite('fish'), false)
  sheet.runtime.unmount()

  storage.control.failReads = true
  home.focus.focus()
  home.render()
  await ticks()
  let hook = home.render()
  assert.equal(hook.status, 'failed')
  assert.equal(hook.isFavorite('fish'), undefined, 'no stale heart after the failed refocus')
  assert.equal(hook.canChange('fish'), false, 'and no stale action')
  assert.deepEqual(hook.ids, [], 'the Favorites shelf does not show the removed Fish')
  hook.setFavorite('fish', false)
  hook.setFavorite('fish', true)
  await ticks()
  assert.deepEqual(storage.saved(), ['puppy'], 'nothing was written from the stale list')
  storage.control.failReads = false
  hook.retry()
  await ticks()
  hook = home.render()
  assert.equal(hook.status, 'ready')
  assert.equal(hook.isFavorite('fish'), false, 'Retry shows the sheet’s change')
  assert.equal(hook.isFavorite('puppy'), true)
  home.runtime.unmount()
})()

// A heart saved on Home answers while Home's refocus read is queued behind another screen's change. The
// save's answer must not cancel that read (or Home would hide the other screen's heart).
await (async () => {
  const storage = favoritesStore([])
  const preference = createArtFavoritePreference(storage.read, storage.write, createOperationQueue())
  const sheet = favoritesHarness(storage, preference)
  const home = favoritesHarness(storage, preference)
  sheet.render(); home.render()
  await ticks()
  storage.control.holdWrites = deferred<void>()
  home.render().setFavorite('fish', true)   // 1. Home's save, held at the write
  sheet.render().setFavorite('puppy', true) // 2. another screen's change, queued behind it
  home.focus.blur(); home.render()
  home.focus.focus(); home.render()         // 3. Home's refocus read, queued last
  storage.control.holdWrites.resolve()
  storage.control.holdWrites = null
  await ticks(16)
  const hook = home.render()
  assert.equal(hook.status, 'ready')
  assert.equal(hook.isFavorite('fish'), true)
  assert.equal(hook.isFavorite('puppy'), true, 'the other screen’s change shows on Home')
  sheet.runtime.unmount(); home.runtime.unmount()
})()

// A heart that fails to save says so, keeps the old state and can be tried again.
await (async () => {
  const storage = favoritesStore(['fish'])
  const h = favoritesHarness(storage)
  h.render()
  await ticks()
  storage.control.failWrites = true
  h.render().setFavorite('fish', false)
  await ticks()
  let hook = h.render()
  assert.deepEqual(h.alerts, ['Could not save favorites'])
  assert.equal(hook.isFavorite('fish'), true)
  assert.equal(hook.isSaving('fish'), false, 'the heart is usable again')
  storage.control.failWrites = false
  hook.setFavorite('fish', false)
  await ticks()
  hook = h.render()
  assert.equal(hook.isFavorite('fish'), false)
  // A save that lands after the screen closed doesn't touch it.
  hook.setFavorite('puppy', true)
  h.runtime.unmount()
  await ticks()
  assert.deepEqual(storage.saved(), ['puppy'])
})()

// ---------- useLibraryRetry ----------

function retryHarness() {
  const runtime = createHookRuntime()
  const timers = createFakeTimers()
  let reloads = 0
  const { useLibraryRetry, retryFallbackMs } = loadHookModule<typeof import('../mobile/src/features/home/useLibraryRetry')>(
    'mobile/src/features/home/useLibraryRetry.ts',
    { react: runtime.React, './homeModel': homeModel },
    { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  )
  const render = (drawings: string[] | undefined, failed: boolean) => {
    const state = homeModel.recentWork(drawings, failed, (list) => list[0])
    const hook = runtime.render(useLibraryRetry, state, drawings, failed, () => { reloads += 1 })
    return { ...hook, notice: homeModel.libraryNotice(state, hook.retrying) }
  }
  return { runtime, timers, render, retryFallbackMs, reloads: () => reloads }
}

// A failed first read: the notice stays, disabled, while the library reports loading, and returns enabled
// after a repeated failure.
await (async () => {
  const h = retryHarness()
  let view = h.render(undefined, true)
  assert.deepEqual(view.notice, { kind: 'failed', retrying: false })
  view.retry()
  view.retry()
  assert.equal(h.reloads(), 1, 'one reload for a double tap')
  view = h.render(undefined, true)
  assert.deepEqual(view.notice, { kind: 'failed', retrying: true })
  view = h.render(undefined, false) // useDrawingLibrary cleared `failed` and is reading
  assert.deepEqual(view.notice, { kind: 'failed', retrying: true }, 'still mounted while reloading')
  view = h.render(undefined, true)
  assert.deepEqual(view.notice, { kind: 'failed', retrying: false }, 'repeated failure: Try again is back')
  view.retry()
  h.render(undefined, false)
  view = h.render([], false)
  assert.equal(view.notice, undefined, 'answered: an empty library adds no rows')
  h.runtime.unmount()
})()

// After a failed Retry, leaving Home and coming back reloads the library (useDrawingLibrary clears `failed`
// while it reads). The notice stays mounted, disabled, through that read instead of vanishing until it fails.
await (async () => {
  const h = retryHarness()
  let view = h.render(undefined, true)
  view.retry()
  h.render(undefined, false)
  view = h.render(undefined, true)
  assert.deepEqual(view.notice, { kind: 'failed', retrying: false }, 'the retry failed')
  view = h.render(undefined, false) // refocus: the library is reading again
  assert.deepEqual(view.notice, { kind: 'failed', retrying: true }, 'the notice stays through the refocus read')
  assert.equal(h.reloads(), 1, 'refocus is the library’s own read, not another Retry')
  view = h.render(undefined, true)
  assert.deepEqual(view.notice, { kind: 'failed', retrying: false }, 'and offers Try again when it fails again')
  h.render(undefined, false)
  view = h.render(['a'], false)
  assert.equal(view.notice, undefined, 'a successful refocus read clears it')
  // The same for a partial library: its drawings and notice stay while the refocus read runs.
  const some = ['a']
  view = h.render(some, true)
  assert.deepEqual(view.notice, { kind: 'partial', retrying: false })
  view = h.render(some, false)
  assert.deepEqual(view.notice, { kind: 'partial', retrying: true })
  view = h.render(['a', 'b'], false)
  assert.equal(view.notice, undefined)
  h.runtime.unmount()
})()

// A partial read keeps the drawings and the notice while it retries.
await (async () => {
  const h = retryHarness()
  const some = ['a']
  let view = h.render(some, true)
  assert.deepEqual(view.notice, { kind: 'partial', retrying: false })
  view.retry()
  view = h.render(some, false)
  assert.deepEqual(view.notice, { kind: 'partial', retrying: true })
  view = h.render(['a', 'b'], false)
  assert.equal(view.notice, undefined, 'all drawings opened')
  h.runtime.unmount()
})()

// If the reload never visibly clears `failed`, the notice comes back after the fallback instead of staying disabled.
await (async () => {
  const h = retryHarness()
  const view = h.render(undefined, true)
  view.retry()
  assert.deepEqual(h.render(undefined, true).notice, { kind: 'failed', retrying: true })
  h.timers.advance(h.retryFallbackMs)
  assert.deepEqual(h.render(undefined, true).notice, { kind: 'failed', retrying: false })
  h.runtime.unmount()
})()

console.log('home hook check passed')
