import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { browserLifecycle } from './browser-lifecycle.mjs'
import { chromium, webkit } from 'playwright'

// Reuses audit2/tools/{common,retests,cleanup-resume,extra,matrix}.mjs methods:
// isolated contexts, actual pointer input, saved-record reconciliation, text Ranges.
const engine = process.env.CHECK_ENGINE || 'chromium'
// CHECK_ONLY=<text> runs the tests whose id contains it. CHECK_REPEAT=<n> runs each
// selected test n times in fresh contexts. A typo in either must fail the run, not
// pass it with nothing (or a fraction) run; checked before any browser starts.
const only = process.env.CHECK_ONLY
const repeatText = process.env.CHECK_REPEAT
if (repeatText !== undefined && !/^[1-9][0-9]*$/.test(repeatText)) throw new Error(`CHECK_REPEAT must be a positive integer, got ${JSON.stringify(repeatText)}`)
const repeat = repeatText === undefined ? 1 : Number(repeatText)
if (!Number.isSafeInteger(repeat)) throw new Error(`CHECK_REPEAT is too large: ${repeatText}`)
const output = process.env.CHECK_EVIDENCE
const url = process.env.CHECK_URL || 'http://127.0.0.1:4173'
// The browser starts only once the selected tests are known (see the end of the file).
let browser
const results = [], errors = []
const pause = (ms = 100) => new Promise((r) => setTimeout(r, ms))
async function page(context, hash = 'practice') {
  const p = await context.newPage()
  p.on('pageerror', (e) => errors.push(e.message))
  p.setDefaultTimeout(8000)
  await p.goto(`${url}/#${hash}`)
  return p
}
async function draw(p, offset = 0, settle = 750) {
  await p.locator('.practice-document').waitFor()
  const r = await p.locator('.practice-document').boundingBox()
  await p.mouse.move(r.x + r.width * .3, r.y + r.height * (.4 + offset))
  await p.mouse.down()
  await p.mouse.move(r.x + r.width * .65, r.y + r.height * (.45 + offset), { steps: 6 })
  await p.mouse.up()
  await pause(settle)
}
async function button(p, name, scope = p) { await scope.getByRole('button', { name, exact: true }).filter({ visible: true }).first().click(); await pause() }
async function pictures(p) { // Gallery actions now live at the first-class destination.
  if (await p.locator('.nav-toggle').isVisible()) await button(p, 'Menu')
  await button(p, 'My drawings', p.locator('#main-nav'))
  await p.locator('.drawings-screen').waitFor()
}
async function work(p) { return p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tracebuddy.previousWork.v1.session.')).map((k) => JSON.parse(localStorage.getItem(k)))) }
// Two-tab saves (#143). The invariant under test: two tabs editing the same drawing
// never silently lose strokes. Every save either lands and the other tab learns of it,
// or fails visibly (conflict notice, work still on screen, Save a copy).
const conflictNotice = 'This drawing changed in another tab.'
// Take the work lock in `p` once no tab holds or waits for it, so the holder's own
// startup gallery load cannot queue behind the hold and run first on release.
async function holdWorkLock(p) {
  const deadline = Date.now() + 8000
  while (await p.evaluate(async () => { const { held, pending } = await navigator.locks.query(); return [...held, ...pending].some((lock) => lock.name === 'tracebuddy.local-work') })) {
    if (Date.now() > deadline) throw new Error('tracebuddy.local-work never became idle')
    await pause(20)
  }
  await p.evaluate(() => new Promise((started, reject) => {
    navigator.locks.request('tracebuddy.local-work', () => new Promise((release) => {
      window.__releaseWorkLock = release
      started()
    })).catch(reject)
  }))
}
// The Web Locks client id of a tab, read from a lock it holds briefly.
async function clientIdOf(p) {
  return p.evaluate(() => navigator.locks.request(`tracebuddy.test.probe.${Math.random()}`, async (lock) => (await navigator.locks.query()).held.find((held) => held.name === lock.name).clientId))
}
// Playwright does not await an async waitForFunction predicate (it treats the returned
// Promise as truthy), so poll navigator.locks.query() from Node until each of `tabs`
// has a request queued on the work lock. Naming the tabs keeps the lock holder's own
// queued gallery load from counting as one of them.
async function waitForPendingWorkLocks(observer, tabs, timeout = 8000) {
  const ids = await Promise.all(tabs.map(clientIdOf))
  assert.equal(new Set(ids).size, ids.length, 'each tab needs its own lock client id')
  const deadline = Date.now() + timeout
  for (;;) {
    const pending = await observer.evaluate(async () => (await navigator.locks.query()).pending.filter((lock) => lock.name === 'tracebuddy.local-work').map((lock) => lock.clientId))
    if (ids.every((id) => pending.includes(id))) return
    if (Date.now() > deadline) throw new Error(`Expected ${ids.length} tabs waiting on tracebuddy.local-work, saw ${JSON.stringify(pending)}`)
    await pause(20)
  }
}
// Count drawing-record writes made by one tab. A final two-stroke record alone cannot
// distinguish a single winner from two writers overwriting each other.
async function observeDrawingWrites(p) {
  await p.evaluate(() => {
    const setItem = Storage.prototype.setItem
    window.__drawingWrites = 0
    Storage.prototype.setItem = function (key, value) {
      setItem.call(this, key, value)
      if (this === localStorage && key.startsWith('tracebuddy.previousWork.v1.session.')) window.__drawingWrites++
    }
  })
}
// Reproduce WebKit's per-process localStorage cache deterministically in both engines:
// after this call the tab keeps reading the drawing records, index and Clear generation
// as they were, and sees only its own writes, until thawStorage(). Under the lock a
// frozen tab reads an older revision, which is what Safari does for a few milliseconds
// after another tab's write.
async function freezeStorage(p) {
  await p.evaluate(() => {
    const real = { getItem: Storage.prototype.getItem, setItem: Storage.prototype.setItem, removeItem: Storage.prototype.removeItem }
    const watched = (key) => key.startsWith('tracebuddy.previousWork.') || key === 'tracebuddy.work.clearGeneration.v1'
    const view = new Map()
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (watched(key)) view.set(key, real.getItem.call(localStorage, key))
    }
    window.__thawStorage = () => Object.assign(Storage.prototype, real)
    Storage.prototype.getItem = function (key) {
      if (this !== localStorage || !watched(key)) return real.getItem.call(this, key)
      return view.has(key) ? view.get(key) : null
    }
    Storage.prototype.setItem = function (key, value) {
      real.setItem.call(this, key, value)
      if (this === localStorage && watched(key)) view.set(key, String(value))
    }
    Storage.prototype.removeItem = function (key) {
      real.removeItem.call(this, key)
      if (this === localStorage && watched(key)) view.set(key, null)
    }
  })
}
async function thawStorage(p) { await p.evaluate(() => window.__thawStorage()) }
// Hold this tab's save-fence transactions (#143) after they commit: the browser has
// committed them, but the app does not learn it until release. This opens the
// window between a save's fence step and the save returning, deterministically.
async function gateFence(p) {
  await p.evaluate(() => {
    window.__fenceHeld = []
    window.__fenceHold = true
    const original = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = original.apply(this, args)
      if (this.name !== 'tracebuddy-work-fence' || args[1] !== 'readwrite') return tx
      let handler = null
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => handler, set(fn) { handler = fn } })
      tx.addEventListener('complete', (event) => {
        const run = () => handler?.call(tx, event)
        if (window.__fenceHold) window.__fenceHeld.push(run); else run()
      })
      return tx
    }
    window.__releaseFence = (all) => {
      if (all) window.__fenceHold = false
      for (const run of all ? window.__fenceHeld.splice(0) : window.__fenceHeld.splice(0, 1)) run()
    }
  })
}
// Release held fence steps one at a time until the drawing record holds `strokes`
// strokes (the save's localStorage write landed) while its save has not returned.
async function releaseUntilRecorded(p, strokes) {
  for (let i = 0; i < 80; i++) {
    const record = (await work(p))[0]
    if (record?.strokes.length >= strokes) return record
    if (await p.evaluate(() => window.__fenceHeld.length)) await p.evaluate(() => window.__releaseFence(false))
    await pause(50)
  }
  throw new Error(`The record never reached ${strokes} strokes`)
}
// Make every write to the save fence in this tab fail, until restored.
async function failFenceWrites(p) {
  await p.evaluate(() => {
    const { put, delete: remove } = IDBObjectStore.prototype
    window.__restoreFence = () => Object.assign(IDBObjectStore.prototype, { put, delete: remove })
    const failing = (original) => function (...args) {
      if (this.transaction.db.name === 'tracebuddy-work-fence') throw new DOMException('Simulated fence failure', 'UnknownError')
      return original.apply(this, args)
    }
    IDBObjectStore.prototype.put = failing(put)
    IDBObjectStore.prototype.delete = failing(remove)
  })
}
async function restoreFence(p) { await p.evaluate(() => window.__restoreFence()) }
async function fenceEntries(p) {
  return p.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('tracebuddy-work-fence')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('fence')) { db.close(); resolve({}); return }
      const store = db.transaction('fence', 'readonly').objectStore('fence'), keys = store.getAllKeys(), values = store.getAll()
      values.onsuccess = () => { db.close(); resolve(Object.fromEntries(keys.result.map((key, i) => [key, values.result[i]]))) }
      values.onerror = () => reject(values.error)
    }
  }))
}
const pendingPrefix = 'tracebuddy.work.pending.v1.'
async function expectDialog(dialogs, text) {
  for (let i = 0; i < 100 && !dialogs.some((message) => message.includes(text)); i++) await pause(50)
  assert(dialogs.some((message) => message.includes(text)), `expected a dialog with ${JSON.stringify(text)}, saw ${JSON.stringify(dialogs)}`)
}
async function journals(p) { return p.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), pendingPrefix) }
// Trigger a gallery load (and with it journal recovery) as another tab's write would.
async function nudgeGallery(p, settle = 800) {
  await p.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'tracebuddy.previousWork.v1.index' })))
  await pause(settle)
}
const generationKey = 'tracebuddy.work.clearGeneration.v1'
// The uploaded-image record ids in this origin's image database.
async function imageIds(p) {
  return p.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('tracebuddy-uploaded-images', 1)
    open.onerror = () => reject(open.error)
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('uploaded-images')) open.result.createObjectStore('uploaded-images', { keyPath: 'imageId' }) }
    open.onsuccess = () => {
      const db = open.result, keys = db.transaction('uploaded-images', 'readonly').objectStore('uploaded-images').getAllKeys()
      keys.onsuccess = () => { db.close(); resolve(keys.result) }
      keys.onerror = () => reject(keys.error)
    }
  }))
}
// Write fence values directly, as a tab that stopped right after its fence step left them.
async function putFence(p, values) {
  await p.evaluate((entries) => new Promise((resolve, reject) => {
    const open = indexedDB.open('tracebuddy-work-fence', 1)
    open.onerror = () => reject(open.error)
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('fence')) open.result.createObjectStore('fence') }
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('fence', 'readwrite')
      for (const [key, value] of entries) tx.objectStore('fence').put(value, key)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => reject(tx.error)
    }
  }), Object.entries(values))
}
// Hold the start of this tab's next uploaded-image write transaction (Clear's wipe):
// the app's transaction is recorded, and runs for real only at releaseImageWipe().
async function gateImageWipe(p) {
  await p.evaluate(() => {
    const original = IDBDatabase.prototype.transaction
    window.__wipeHeld = null
    IDBDatabase.prototype.transaction = function (names, mode, ...rest) {
      if (this.name !== 'tracebuddy-uploaded-images' || mode !== 'readwrite' || window.__wipeHeld) return original.call(this, names, mode, ...rest)
      const db = this, ops = []
      const fake = { oncomplete: null, onerror: null, error: null, objectStore: (name) => ({ clear: () => { ops.push([name, 'clear']); return {} }, put: (value) => { ops.push([name, 'put', value]); return {} }, delete: (key) => { ops.push([name, 'delete', key]); return {} } }) }
      window.__wipeHeld = () => {
        IDBDatabase.prototype.transaction = original
        const tx = original.call(db, names, mode, ...rest)
        for (const [name, op, arg] of ops) tx.objectStore(name)[op](arg)
        tx.oncomplete = (event) => fake.oncomplete?.(event)
        tx.onerror = (event) => { fake.error = tx.error; fake.onerror?.(event) }
      }
      return fake
    }
  })
}
async function uploadAndPractice(p) {
  await p.locator('.picker-alternates > summary').click()
  await p.locator('input[type=file]').setInputFiles(new URL('./fixtures/cleanup-photo.svg', import.meta.url).pathname)
  await p.locator('.trace-screen').waitFor()
  if (await p.locator('.setup-coach-backdrop').isVisible()) await button(p, 'Close for now')
  await button(p, 'Practice on screen')
}
// Open the first drawing in My drawings and require its photo to load.
async function resumeShowsPhoto(p) {
  const dialogs = []
  p.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
  await pictures(p); await button(p, 'Resume', p.locator('.previous-work-card').first())
  for (let i = 0; i < 160 && !dialogs.length && !await p.locator('.practice-document').isVisible(); i++) await pause(50)
  assert.deepEqual(dialogs, [], 'the drawing reopens without an image error')
  await p.locator('.practice-document').waitFor(); await pause(400)
  assert((await p.locator('.practice-guide-image').first().getAttribute('href')).startsWith('data:image'), 'the drawing shows its photo')
}
async function undo(p) { await p.locator('.compact-child-tools').getByRole('button', { name: 'Undo', exact: true }).click() }
function recordFixture(sessionId, title, clearGeneration) {
  const now = new Date().toISOString()
  return { version: 2, sessionId, title, clearGeneration, revision: 1, createdAt: now, updatedAt: now, document: { width: 1000, height: 1000 }, source: { kind: 'drawing', drawingId: 'guam-outline', drawingName: title, drawingTheme: 'Places' }, strokes: [{ path: 'M 100 100 L 400 400', color: '#123456', width: 12, opacity: 0.9, mode: 'draw' }], guideOpacity: 0.26, guideOnTop: true, markerColor: '#123456', markerWidth: 12, brushToolId: 'marker' }
}
function contrast(a, b) {
  const lum = (rgb) => { const [r, g, bl] = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
async function ink(p) { return p.locator('.practice-ink > g > path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d'))) }
async function conflictShown(p) { return (await p.getByText(conflictNotice, { exact: false }).count()) > 0 }
async function settled(p) { await p.waitForFunction(() => !document.querySelector('.practice-save-status.saving')) }
async function saveCopy(p) {
  await button(p, 'Save a copy')
  await p.locator('.practice-save-status.saved').waitFor()
}
async function checkConcurrentSave(editors) {
  try {
    // Either editor can win. Wait for the visible conflict itself, then require the other tab to have saved.
    const loser = await Promise.any(editors.map(async (p, i) => {
      await p.locator('.practice-save-status.conflict').filter({ hasText: conflictNotice }).waitFor()
      return i
    }))
    const winner = editors[1 - loser]
    await winner.locator('.practice-save-status.saved').waitFor()
    await pause(300) // let any late second write or storage event arrive before counting
    const sessions = await work(winner)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].strokes.length, 2)
    assert.deepEqual(sessions[0].strokes.map((stroke) => stroke.path), await ink(winner), 'the saved drawing is the winning history')
    for (const [i, p] of editors.entries()) {
      assert.equal(await p.getByText(conflictNotice).count(), Number(i === loser))
      assert.equal(await p.evaluate(() => window.__drawingWrites), Number(i !== loser), 'only the winning tab may write')
      assert.deepEqual(await work(p), sessions, 'both tabs must see the same saved work')
    }
    // The losing tab keeps its strokes on screen and can save them separately.
    const losing = editors[loser], losingInk = await ink(losing)
    assert.equal(losingInk.length, 2)
    await saveCopy(losing)
    const after = await work(winner)
    assert.equal(after.length, 2)
    assert(after.some((s) => JSON.stringify(s.strokes.map((stroke) => stroke.path)) === JSON.stringify(losingInk)), 'Save a copy keeps the losing history')
  } catch (error) {
    const states = await Promise.all(editors.map((p) => p.evaluate(() => ({
      status: document.querySelector('.practice-save-status')?.className,
      writes: window.__drawingWrites,
    }))))
    throw new Error('Concurrent save failed: ' + JSON.stringify(states), { cause: error })
  }
}
async function shot(p, name) { if (output) await p.screenshot({ path: `${output}/${engine}-${name}.png` }) }
// Tests register here and run after every one is known, so a CHECK_ONLY that
// matches nothing fails before a browser is launched (#144, GR-9).
const tests = []
function test(id, run) { tests.push({ id, run }) }
async function runTest(id, run) {
  let passed = 0, firstError = null
  for (let attempt = 1; attempt <= repeat; attempt++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' })
    try { const detail = await run(context); passed++; if (repeat === 1) { results.push({ id, status: 'passed', detail }); console.log(`${engine}: ${id} passed`) } }
    catch (e) {
      if (repeat === 1) { results.push({ id, status: 'failed', error: e.stack }); throw e }
      firstError ??= e
      console.log(`${engine}: ${id} run ${attempt} failed: ${String(e.message).split('\n')[0]}`)
    }
    finally { await context.close() }
  }
  if (repeat > 1) {
    console.log(`${engine}: ${id} passed ${passed}/${repeat}`)
    results.push({ id, status: passed === repeat ? 'passed' : 'failed', detail: `${passed}/${repeat}` })
    if (firstError) { errors.length = 0; throw firstError }
  }
}
async function contain(p, selector) {
  const failures = await p.locator(selector).evaluateAll((elements) => elements.flatMap((e) => {
    const r = e.getBoundingClientRect()
    if (!r.width || !r.height || getComputedStyle(e).visibility === 'hidden') return []
    const errors = []
    if (r.width < 43.5 || r.height < 43.5) errors.push('target <44')
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      if (!walker.currentNode.textContent.trim()) continue
      const range = document.createRange(); range.selectNodeContents(walker.currentNode)
      for (const t of range.getClientRects()) if (t.left < r.left - 1 || t.right > r.right + 1 || t.top < r.top - 1 || t.bottom > r.bottom + 1) errors.push('text outside target')
    }
    return errors.length ? [{ label: e.textContent, errors, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }] : []
  }))
  assert.deepEqual(failures, [])
}
{
  await test('B01 stale editor stops; clear cannot resurrect', async (c) => {
    const a = await page(c); await draw(a)
    const b = await page(c); await b.locator('.practice-document').waitFor(); await pause(600)
    await draw(a, .12)
    await b.getByText('This drawing changed in another tab.', { exact: false }).waitFor()
    await draw(b, .22)
    assert.equal((await work(a))[0].strokes.length, 2)
    await b.locator('.practice-toolbar-more > summary').click()
    assert.equal(await b.getByRole('button', { name: 'Clear all', exact: true }).isDisabled(), true)
    await b.locator('.practice-toolbar-more > summary').click()
    await shot(b, 'B01-stale')
    await button(b, 'Reload'); await b.locator('.practice-document').waitFor(); await pause(250)
    assert.equal(await b.locator('.practice-ink > g > path').count(), 2)
    await pictures(a); a.once('dialog', (d) => d.accept()); await button(a, 'Clear local work')
    await b.getByText('This drawing changed in another tab.', { exact: false }).waitFor()
    await draw(b, .2)
    assert.equal((await work(a)).length, 0)
    assert(await a.evaluate(() => Boolean(localStorage.getItem('tracebuddy.work.clearGeneration.v1'))))
    await shot(b, 'B01-cleared')
    return 'Two strokes survive; stale edit and clear-resurrection rejected; Reload recovers.'
  })
  await test('B01 simultaneous saves reject one whole history', async (c) => {
    const a = await page(c)
    await draw(a, 0, 0)
    await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c)
    await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' })
    // The autosave B armed on load settles first (#144, GR3-1), so the held lock sees
    // only the two strokes' saves.
    await b.locator('.practice-save-status.saved').waitFor()
    const editors = [a, b]
    await Promise.all(editors.map(observeDrawingWrites))
    // Hold the lock until both tabs have queued a write, so they contend back to back.
    // One whole stroke per tab, one tab at a time (#144, GR-3): input to one tab can
    // hide the other (real Chrome tabs), and the save that hiding starts would hold
    // half a stroke, then write again once the stroke ends. Every save a tab queues
    // after its stroke holds the same whole history, so it joins one write.
    await holdWorkLock(a)
    try {
      await draw(a, .1, 0)
      await draw(b, .2, 0)
      await waitForPendingWorkLocks(a, [a, b])
    } finally {
      await a.evaluate(() => window.__releaseWorkLock())
    }
    await checkConcurrentSave(editors)
    return 'Exactly one tab writes; the other shows the conflict, keeps its strokes and saves them as a copy.'
  })
  await test('B01 stale storage read cannot overwrite another tab', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b); await observeDrawingWrites(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    const aInk = await ink(a)
    assert.equal(aInk.length, 2)
    await draw(b, .2); await settled(b)
    // With a healthy fence the stale tab is refused before it writes: A's save stands
    // untouched, B (not A) shows the conflict. A same-revision overwrite that A merely
    // notices afterwards is the lagging-fence outcome, not this one.
    assert.equal(await b.evaluate(() => window.__drawingWrites), 0, 'the stale tab must not write')
    await thawStorage(b); await pause(300)
    const [saved] = await work(a)
    assert.deepEqual(saved.strokes.map((stroke) => stroke.path), aInk, 'the original keeps exactly A\u2019s strokes')
    assert.equal(await conflictShown(b), true, 'B shows the conflict')
    assert.equal(await conflictShown(a), false, 'A is not disturbed')
    const bInk = await ink(b)
    await saveCopy(b)
    const copy = (await work(a)).find((s) => s.sessionId !== saved.sessionId)
    assert(copy, 'Save a copy makes a separate drawing')
    assert.deepEqual(copy.strokes.map((stroke) => stroke.path), bInk, 'the copy holds B\u2019s strokes')
    assert.deepEqual((await work(a)).find((s) => s.sessionId === saved.sessionId).strokes.map((stroke) => stroke.path), aInk)
    return 'The fence refuses the stale tab before it writes; its strokes are saved only as a copy.'
  })
  await test('B01 lagging fence still surfaces a same-revision overwrite', async (c) => {
    // The fence can lag localStorage (an older build saved, or the fence database was
    // lost). Then a stale tab can still write revision N+1 over another tab's N+1;
    // the differing writeId must make that visible instead of silent.
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    const [aSaved] = await work(a)
    const cleared = await a.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('tracebuddy-work-fence')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('fence', 'readwrite'); tx.objectStore('fence').clear()
        tx.oncomplete = () => { db.close(); resolve(true) }
        tx.onabort = () => reject(tx.error ?? new Error('fence clear aborted'))
      }
    }))
    assert.equal(cleared, true, 'fault injection must clear the fence')
    assert.deepEqual(Object.keys(await fenceEntries(a)).filter((key) => key.includes(aSaved.sessionId)), [], 'the fence must be behind A\u2019s save')
    await draw(b, .2); await settled(b)
    await thawStorage(b); await pause(300)
    const [overwritten] = await work(a)
    assert.equal(overwritten.revision, aSaved.revision, 'B wrote at A\u2019s revision')
    assert.notEqual(overwritten.writeId, aSaved.writeId, 'B\u2019s write carries its own writeId')
    assert.equal(await conflictShown(a), true, 'A notices the overwrite through the writeId')
    const inks = [await ink(a), await ink(b)]
    const conflicts = [await conflictShown(a), await conflictShown(b)]
    inks.forEach((tabInk, i) => { if (!conflicts[i]) assert.deepEqual(tabInk, overwritten.strokes.map((stroke) => stroke.path), `tab ${i ? 'B' : 'A'} silently differs from the saved drawing`) })
    for (const [i, p] of [a, b].entries()) if (conflicts[i]) await saveCopy(p)
    const histories = (await work(a)).map((s) => JSON.stringify(s.strokes.map((stroke) => stroke.path)))
    inks.forEach((tabInk) => assert(histories.includes(JSON.stringify(tabInk)), 'both tabs\u2019 strokes end up saved'))
    return { conflicts, saved: histories.length }
  })
  await test('B01 Clear all while another tab has unsaved strokes', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const cleared = (await work(a))[0].sessionId
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b)
    // Let the gallery finish loading so the first queued request from A is Clear itself.
    await pictures(a); await a.locator('.previous-work-card').first().waitFor(); await pause(300)
    const blocker = await page(c, 'home'); await holdWorkLock(blocker)
    a.once('dialog', (d) => d.accept())
    await a.getByRole('button', { name: 'Clear local work', exact: true }).click()
    await waitForPendingWorkLocks(blocker, [a])
    await draw(b, .2, 0)
    await waitForPendingWorkLocks(blocker, [a, b])
    await blocker.evaluate(() => window.__releaseWorkLock())
    await a.waitForFunction(() => !Object.keys(localStorage).some((key) => key.startsWith('tracebuddy.previousWork.v1.session.')))
    await settled(b); await pause(300)
    assert.equal((await work(a)).some((s) => s.sessionId === cleared), false, 'Clear all must not be undone by a tab with an old generation')
    assert.equal(await conflictShown(b), true)
    const unsaved = await ink(b); assert.equal(unsaved.length, 2, 'the other tab keeps its strokes on screen')
    await thawStorage(b); await saveCopy(b)
    const sessions = await work(a)
    assert.equal(sessions.length, 1)
    assert.notEqual(sessions[0].sessionId, cleared)
    assert.deepEqual(sessions[0].strokes.map((stroke) => stroke.path), unsaved)
    assert.equal(sessions[0].clearGeneration, await a.evaluate(() => localStorage.getItem('tracebuddy.work.clearGeneration.v1')))
    return 'Clear wins; the other tab shows the conflict and saves its strokes only as a new drawing.'
  })
  await test('B01 reload recovers a pending journal beside another tab\u2019s save', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const original = (await work(a))[0].sessionId
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    // The lock holder is a same-origin page without the app, so no tab but the
    // reloaded one can recover the journal: the reload must reopen it itself.
    const blocker = await c.newPage(); await blocker.goto(`${url}/privacy.html`); await holdWorkLock(blocker)
    await draw(b, .2, 0); await waitForPendingWorkLocks(blocker, [b])
    await draw(a, .1, 0); await a.close({ runBeforeUnload: true })
    await blocker.waitForFunction((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)).length === 1, pendingPrefix)
    const journaled = await blocker.evaluate((prefix) => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith(prefix)))).session.strokes.map((stroke) => stroke.path), pendingPrefix)
    await blocker.evaluate(() => window.__releaseWorkLock())
    await b.locator('.practice-save-status.saved').waitFor(); await pause(300)
    assert.equal((await journals(b)).length, 1, 'no other tab recovered the journal first')
    const bInk = await ink(b)
    const restored = await page(c); await restored.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(300)
    const sessions = await work(restored)
    assert.deepEqual(sessions.find((s) => s.sessionId === original)?.strokes.map((stroke) => stroke.path), bInk, 'the other tab\u2019s save stands')
    const copy = sessions.find((s) => s.sessionId !== original)
    assert(copy, 'the journal whose base was overwritten is kept as a separate drawing')
    assert.deepEqual(copy.strokes.map((stroke) => stroke.path), journaled)
    assert.deepEqual(await ink(restored), journaled, 'reload reopens the recovered strokes')
    assert.equal((await journals(restored)).length, 0)
    assert.equal(await conflictShown(b), false)
    return 'A journal whose base changed is recovered as a copy and reopened by the reload that recovered it.'
  })
  await test('B01 close with a held lock recovers journal; clear rejects old journal', async (c) => {
    const a = await page(c); await draw(a)
    const blocker = await page(c, 'home')
    await blocker.evaluate(() => new Promise((started) => { navigator.locks.request('tracebuddy.local-work', () => new Promise((release) => { window.__releaseWorkLock = release; started() })) }))
    await draw(a, .2, 0)
    await a.close({ runBeforeUnload: true })
    await blocker.waitForFunction(() => Object.keys(localStorage).filter((key) => key.startsWith('tracebuddy.work.pending.v1.')).length === 1)
    const journal = await blocker.evaluate(() => { const key = Object.keys(localStorage).find((key) => key.startsWith('tracebuddy.work.pending.v1.')); return { key, value: localStorage.getItem(key) } })
    await blocker.evaluate(() => window.__releaseWorkLock())
    const restored = await page(c); await restored.locator('.practice-document').waitFor(); await pause(250)
    assert.equal(await restored.locator('.practice-ink > g > path').count(), 2)
    assert.equal((await work(restored))[0].strokes.length, 2)
    await pictures(restored); restored.once('dialog', (d) => d.accept()); await button(restored, 'Clear local work'); await pause(200)
    await restored.evaluate(({ key, value }) => localStorage.setItem(key, value), journal)
    await restored.reload(); await pause(300); assert.equal((await work(restored)).length, 0)
    assert.equal(await restored.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('tracebuddy.work.pending.v1.')).length), 0)
    const first = await page(c)
    await blocker.evaluate(() => new Promise((started) => { navigator.locks.request('tracebuddy.local-work', () => new Promise((release) => { window.__releaseWorkLock = release; started() })) }))
    await draw(first, .1, 0); await first.close({ runBeforeUnload: true })
    await blocker.waitForFunction(() => Object.keys(localStorage).some((key) => key.startsWith('tracebuddy.work.pending.v1.')))
    await blocker.evaluate(() => window.__releaseWorkLock())
    const firstRestored = await page(c); await firstRestored.locator('.practice-document').waitFor(); await pause(300)
    assert.equal(await firstRestored.locator('.practice-ink > g > path').count(), 1)
    assert.equal((await work(firstRestored)).length, 1)
    return 'Synchronous pagehide journals recover both an existing history and the first stroke of a new work; old-generation recovery cannot undo Clear.'
  })
  // --- #144 review round: each of these fails on 811f9e0. ---
  await test('B01 a failed fence write is not acknowledged as saved (CR1)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b)
    const [before] = await work(a)
    await failFenceWrites(a)
    await draw(a, .1, 0)
    await a.locator('.practice-save-status.error').filter({ hasText: 'Not saved' }).waitFor()
    assert.deepEqual(await work(a), [before], 'nothing unprotected reaches localStorage')
    await restoreFence(a)
    await button(a, 'Retry'); await a.locator('.practice-save-status.saved').waitFor()
    const aInk = await ink(a)
    assert.deepEqual((await work(a))[0].strokes.map((stroke) => stroke.path), aInk)
    // The retried save is protected: the stale tab is refused.
    await observeDrawingWrites(b)
    await draw(b, .2); await settled(b)
    assert.equal(await b.evaluate(() => window.__drawingWrites), 0)
    assert.equal(await conflictShown(b), true)
    assert.deepEqual((await work(a))[0].strokes.map((stroke) => stroke.path), aInk)
    return 'A save whose fence write fails shows Not saved with Retry and writes nothing; the retry is protected.'
  })
  await test('B01 Delete and Clear fail visibly when their marker fails (CR2, G13)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [drawing] = await work(a)
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b); await observeDrawingWrites(b)
    await pictures(a); await a.locator('.previous-work-card').first().waitFor()
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await failFenceWrites(a)
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await expectDialog(dialogs, 'could not delete')
    assert.equal((await work(a)).length, 1, 'a Delete without its tombstone deletes nothing')
    await a.locator('.previous-work-card').first().waitFor()
    await button(a, 'Clear local work')
    await expectDialog(dialogs, 'could not clear')
    assert.equal((await work(a)).length, 1, 'a Clear without its retirement clears nothing')
    await restoreFence(a)
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await a.waitForFunction((id) => localStorage.getItem(`tracebuddy.previousWork.v1.session.${id}`) === null, drawing.sessionId)
    // B still sees the drawing (frozen): its save must not bring it back.
    await draw(b, .2); await settled(b)
    assert.equal(await b.evaluate(() => window.__drawingWrites), 0, 'the deleted drawing is not saved back')
    assert.equal(await conflictShown(b), true)
    assert.equal((await work(a)).length, 0)
    const bInk = await ink(b)
    await thawStorage(b); await saveCopy(b)
    const sessions = await work(a)
    assert.equal(sessions.length, 1)
    assert.notEqual(sessions[0].sessionId, drawing.sessionId)
    assert.deepEqual(sessions[0].strokes.map((stroke) => stroke.path), bInk)
    return 'Delete and Clear report failure and change nothing when the fence cannot commit; Delete then holds against a stale tab.'
  })
  await test('B01 focus during the tab\u2019s own save does not stop saving (G1)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await gateFence(a)
    await draw(a, .1, 0)
    await releaseUntilRecorded(a, 2)
    // The record is the tab's own write, its save not yet returned.
    await a.evaluate(() => window.dispatchEvent(new Event('focus'))); await pause(100)
    await a.evaluate(() => window.__releaseFence(true))
    await a.locator('.practice-save-status.saved').waitFor()
    assert.equal(await conflictShown(a), false, 'the tab\u2019s own write is not another tab\u2019s')
    await draw(a, .2); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(a))[0].strokes.length, 3, 'later strokes still save')
    return 'A focus check that sees the tab\u2019s own in-flight write does not raise a conflict.'
  })
  for (const phase of ['intent', 'payload']) {
    await test(`B01 a stroke drawn while closing mid-save is kept (CR3, ${phase})`, async (c) => {
      const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
      await gateFence(a)
      await draw(a, .1, 0)
      // intent: the save's fence step committed, localStorage not yet written (this
      // build); payload: the record is written, the save has not returned.
      if (phase === 'payload') await releaseUntilRecorded(a, 2)
      else await a.waitForFunction(() => window.__fenceHeld.length > 0)
      await draw(a, .2, 150)
      const expected = await ink(a)
      assert.equal(expected.length, 3)
      await a.close({ runBeforeUnload: true })
      const reopened = await page(c); await reopened.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(400)
      assert.deepEqual(await ink(reopened), expected, 'the reopened drawing has every stroke')
      const sessions = await work(reopened)
      assert.equal(sessions.length, 1, 'recovered in place, not as a copy')
      assert.deepEqual(sessions[0].strokes.map((stroke) => stroke.path), expected)
      assert.equal((await journals(reopened)).length, 0)
      return 'The pagehide journal builds on the tab\u2019s own in-flight write.'
    })
  }
  await test('B01 a newer pagehide journal survives an older save finishing (CR9)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await gateFence(a)
    await draw(a, .1, 0)
    await releaseUntilRecorded(a, 2) // save S (two strokes) has written, not returned
    await draw(a, .2, 150)
    const expected = await ink(a)
    // pagehide without unloading: journal J (three strokes), J's save queued behind S.
    await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    assert.equal((await journals(a)).length, 1, 'pagehide journals the third stroke')
    await a.evaluate(() => window.__releaseFence(false)); await pause(400) // S returns; J's save stays held
    assert.equal((await journals(a)).length, 1, 'S must not remove the journal of a later snapshot')
    await a.close()
    const reopened = await page(c); await reopened.locator('.practice-ink > g > path').nth(2).waitFor({ state: 'attached' }); await pause(300)
    assert.deepEqual(await ink(reopened), expected)
    return 'A save removes the pagehide journal only when its snapshot covers it.'
  })
  await test('B01 an undo journal is not dropped against a stale record (CR4)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const r = await page(c, 'home'); await pause(400)
    await freezeStorage(r)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    const [current] = await work(a)
    await a.close()
    // A tab undid the second stroke and closed before saving it.
    const undo = { session: { ...current, strokes: current.strokes.slice(0, 1) }, revision: current.revision, writeId: current.writeId, ownWriteIds: [], generation: await r.evaluate(() => localStorage.getItem('tracebuddy.work.clearGeneration.v1') ?? '0') }
    await r.evaluate(([key, value]) => localStorage.setItem(key, value), [`${pendingPrefix}undo-test`, JSON.stringify(undo)])
    await nudgeGallery(r)
    assert.deepEqual(await journals(r), [`${pendingPrefix}undo-test`], 'a tab behind the fence keeps the journal')
    await thawStorage(r); await nudgeGallery(r)
    assert.deepEqual(await journals(r), [])
    const sessions = await work(r)
    assert.equal(sessions.length, 1)
    assert.deepEqual(sessions[0].strokes, undo.session.strokes, 'the undo is applied')
    return 'Recovery compares a journal only with a record the fence confirms is current.'
  })
  await test('B01 Save a copy of a photo drawing after Clear keeps the photo (CR5, G2)', async (c) => {
    const a = await page(c, 'pictures')
    await a.locator('.picker-alternates > summary').click()
    await a.locator('input[type=file]').setInputFiles(new URL('./fixtures/cleanup-photo.svg', import.meta.url).pathname)
    await a.locator('.trace-screen').waitFor()
    if (await a.locator('.setup-coach-backdrop').isVisible()) await button(a, 'Close for now')
    await button(a, 'Practice on screen'); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const other = await page(c, 'home'); await pictures(other); other.once('dialog', (d) => d.accept()); await button(other, 'Clear local work')
    await other.waitForFunction(() => document.querySelectorAll('.previous-work-card').length === 0)
    await a.locator('.practice-save-status.conflict').waitFor()
    await saveCopy(a)
    await a.close()
    const fresh = await page(c, 'home'); const dialogs = []
    fresh.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await pictures(fresh); await button(fresh, 'Resume', fresh.locator('.previous-work-card').first())
    for (let i = 0; i < 160 && !dialogs.length && !await fresh.locator('.practice-document').isVisible(); i++) await pause(50)
    assert.deepEqual(dialogs, [], 'the copy reopens without an image error')
    await fresh.locator('.practice-document').waitFor(); await pause(400)
    assert((await fresh.locator('.practice-guide-image').first().getAttribute('href')).startsWith('data:image'), 'the copy shows its photo')
    return 'Save a copy writes the photo again, so the copy reopens after another tab cleared local work.'
  })
  await test('B01 gallery lists unindexed drawings of this generation only (CR6, G13)', async (c) => {
    const p = await page(c, 'home'); await pause(300)
    await p.evaluate(([current, retired]) => {
      for (const record of [current, retired]) localStorage.setItem(`tracebuddy.previousWork.v1.session.${record.sessionId}`, JSON.stringify(record))
    }, [recordFixture('unindexed-current', 'Unindexed current', '0'), recordFixture('unindexed-retired', 'Unindexed retired', 'cleared-generation')])
    await p.reload(); await pictures(p); await pause(300)
    const titles = await p.locator('.previous-work-card').allTextContents()
    assert(titles.some((title) => title.includes('Unindexed current')), 'a drawing missing from the index is still listed')
    assert(!titles.some((title) => title.includes('Unindexed retired')), 'a drawing left over from a cleared generation is not')
    return 'Unindexed records are listed only in the current Clear generation.'
  })
  await test('B01 an interrupted journal recovery does not duplicate its copy (CR7)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [current] = await work(a)
    // A journal whose base another tab replaced: recovery saves it as a copy.
    const journal = { session: { ...current, strokes: [...current.strokes, { ...current.strokes[0], path: 'M 10 10 L 20 20' }] }, revision: current.revision, writeId: 'replaced-write', ownWriteIds: [], generation: await a.evaluate(() => localStorage.getItem('tracebuddy.work.clearGeneration.v1') ?? '0') }
    await a.evaluate(([key, value]) => localStorage.setItem(key, value), [`${pendingPrefix}interrupted`, JSON.stringify(journal)])
    await a.close()
    const copies = async (p) => (await work(p)).filter((s) => s.strokes.length === journal.session.strokes.length).length
    const interrupted = await c.newPage(); interrupted.on('pageerror', (e) => errors.push(e.message))
    // Recovery stops after writing the copy: the journal cannot be removed.
    await interrupted.addInitScript((prefix) => {
      const remove = Storage.prototype.removeItem
      Storage.prototype.removeItem = function (key) {
        if (this === localStorage && String(key).startsWith(prefix)) throw new DOMException('Simulated interruption', 'UnknownError')
        return remove.call(this, key)
      }
    }, pendingPrefix)
    await interrupted.goto(`${url}/#home`); await pause(800)
    assert.equal(await copies(interrupted), 1, 'the first recovery makes the copy')
    assert.equal((await journals(interrupted)).length, 1, 'and is interrupted before removing the journal')
    await interrupted.close()
    const again = await page(c, 'home'); await pause(800)
    assert.equal(await copies(again), 1, 'the retry finishes the same copy')
    assert.equal((await journals(again)).length, 0)
    return 'Journal-to-copy recovery writes to an id derived from the journal, so a retry finds its copy.'
  })
  await test('B01 Clear from a stale tab ends newer generations too (G6)', async (c) => {
    const x = await page(c, 'home'); await pause(400)
    await freezeStorage(x) // X keeps seeing the state before the first Clear
    const a = await page(c, 'home'); await pictures(a); a.once('dialog', (d) => d.accept()); await button(a, 'Clear local work')
    await a.waitForFunction(() => Boolean(localStorage.getItem('tracebuddy.work.clearGeneration.v1')))
    await a.goto(`${url}/#practice`); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [drawing] = await work(a)
    const y = await page(c); await y.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(y)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    await pictures(x); x.once('dialog', (d) => d.accept()); await button(x, 'Clear local work')
    await x.locator('.previous-work-section button').filter({ hasText: 'Clear local work' }).waitFor()
    await observeDrawingWrites(y)
    await draw(y, .2); await settled(y)
    assert.equal(await y.evaluate(() => window.__drawingWrites), 0, 'a tab in the cleared generation cannot save into it')
    assert.equal(await conflictShown(y), true)
    assert.equal((await work(a)).some((s) => s.sessionId === drawing.sessionId), false, 'the cleared drawing stays cleared')
    return 'A Clear from a tab with an old view retires the generation other tabs were saving in.'
  })
  await test('B01 losing the generation key does not block saving (G3)', async (c) => {
    const a = await page(c, 'home'); await pictures(a); a.once('dialog', (d) => d.accept()); await button(a, 'Clear local work')
    await a.waitForFunction(() => Boolean(localStorage.getItem('tracebuddy.work.clearGeneration.v1')))
    // localStorage is lost while IndexedDB (and the fence) survives; the app loads again.
    await a.evaluate(() => localStorage.clear())
    await a.goto(`${url}/#practice`); await a.reload(); await a.locator('.practice-document').waitFor(); await pause(400)
    await draw(a); await settled(a)
    assert.equal(await conflictShown(a), false)
    await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(a)).length, 1, 'saving works again')
    await a.reload(); await a.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' })
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(a))[0].strokes.length, 2)
    // Lost while the drawing is open: the editor cannot tell that from a Clear, so it
    // shows the conflict (GR-1), and Save a copy saves in the generation the fence knows.
    await a.evaluate(() => localStorage.clear())
    await draw(a, .2); await settled(a)
    assert.equal(await conflictShown(a), true)
    const onScreen = await ink(a)
    await saveCopy(a)
    assert.deepEqual((await work(a)).map((s) => s.strokes.map((stroke) => stroke.path)), [onScreen])
    return 'A retired fallback generation rolls forward at load; mid-session, Save a copy still saves.'
  })
  await test('B01 a failed fence open is retried (G7)', async (c) => {
    const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message)); p.setDefaultTimeout(8000)
    await p.addInitScript(() => {
      const open = IDBFactory.prototype.open
      let failed = false
      IDBFactory.prototype.open = function (name, ...rest) {
        if (name === 'tracebuddy-work-fence' && !failed) { failed = true; throw new DOMException('Simulated open failure', 'UnknownError') }
        return open.call(this, name, ...rest)
      }
    })
    await p.goto(`${url}/#practice`)
    await draw(p); await settled(p)
    if (await p.locator('.practice-save-status.error').count()) await button(p, 'Retry')
    await p.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(p)).length, 1)
    return 'One failed open does not disable saving for the tab.'
  })
  await test('B01 without IndexedDB saving fails closed; Delete still works (G13)', async (c) => {
    const seed = await page(c, 'home'); await pause(300)
    await seed.evaluate((record) => {
      localStorage.setItem(`tracebuddy.previousWork.v1.session.${record.sessionId}`, JSON.stringify(record))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: [record.sessionId] }))
    }, recordFixture('no-idb-seed', 'No IndexedDB seed', '0'))
    await seed.close()
    const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message)); p.setDefaultTimeout(8000)
    await p.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }))
    await p.goto(`${url}/#practice`)
    await draw(p)
    await p.locator('.practice-save-status.error').filter({ hasText: 'Not saved' }).getByRole('button', { name: 'Retry', exact: true }).waitFor()
    assert.deepEqual((await work(p)).map((s) => s.sessionId), ['no-idb-seed'], 'nothing is saved without the fence')
    // Leaving asks to confirm: the drawing could not be saved.
    const dialogs = []
    p.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await pictures(p)
    assert(dialogs.some((message) => message.includes('could not save')), 'leaving warns that the strokes are not saved')
    await button(p, 'Delete', p.locator('.previous-work-card').filter({ hasText: 'No IndexedDB seed' }))
    await p.waitForFunction(() => localStorage.getItem('tracebuddy.previousWork.v1.session.no-idb-seed') === null)
    assert(!dialogs.some((message) => message.includes('could not delete')), JSON.stringify(dialogs))
    assert.equal(await p.locator('.previous-work-card').filter({ hasText: 'No IndexedDB seed' }).count(), 0)
    return 'Without IndexedDB, saves show Not saved with Retry; Delete needs no marker because no tab can save.'
  })
  // --- #144 review round 3: each of these fails on 5c57077. ---
  await test('B01 strokes drawn before another tab\u2019s Clear are not saved into the new generation (GR-1)', async (c) => {
    // A fresh drawing in a tab that has never seen a Clear generation key, with a
    // lagging view of the first Clear (WebKit). Its strokes predate the Clear.
    const b = await page(c); await b.locator('.practice-document').waitFor(); await pause(400)
    assert.equal(await b.evaluate((key) => localStorage.getItem(key), generationKey), null)
    await freezeStorage(b); await observeDrawingWrites(b)
    const a = await page(c, 'home'); await pictures(a); await pause(300)
    const blocker = await page(c, 'home'); await holdWorkLock(blocker)
    a.once('dialog', (d) => d.accept())
    await a.getByRole('button', { name: 'Clear local work', exact: true }).click()
    await waitForPendingWorkLocks(blocker, [a])
    await draw(b, 0, 0)
    await waitForPendingWorkLocks(blocker, [a, b])
    await blocker.evaluate(() => window.__releaseWorkLock())
    await a.waitForFunction((key) => Boolean(localStorage.getItem(key)), generationKey)
    await settled(b); await pause(300)
    assert.equal(await b.evaluate(() => window.__drawingWrites), 0, 'pre-Clear strokes are not saved as new work')
    assert.equal(await conflictShown(b), true, 'the tab shows the conflict instead of Saved')
    assert.equal((await work(a)).length, 0)
    const unsaved = await ink(b); assert.equal(unsaved.length, 1)
    await thawStorage(b); await saveCopy(b)
    const [copy] = await work(a)
    assert.deepEqual(copy.strokes.map((stroke) => stroke.path), unsaved)
    assert.equal(copy.clearGeneration, await a.evaluate((key) => localStorage.getItem(key), generationKey))
    return 'A drawing with work is never adopted into the generation a Clear set; Save a copy is the way out.'
  })
  await test('B01 Clear wipes photos before Save a copy can see the new generation (GR-2, C2-6)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a)
    await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const o = await page(c, 'home'); await pictures(o); await o.locator('.previous-work-card').first().waitFor(); await pause(300)
    await gateImageWipe(o)
    o.once('dialog', (d) => d.accept())
    await button(o, 'Clear local work')
    await o.waitForFunction(() => window.__wipeHeld !== null)
    // Is the new generation visible while the wipe has not started? On 5c57077 it is:
    // Save a copy then writes its photo before the wipe, which removes it.
    const visibleEarly = await a.evaluate((key) => Boolean(localStorage.getItem(key)), generationKey)
    if (visibleEarly) { await a.locator('.practice-save-status.conflict').waitFor(); await saveCopy(a) }
    await o.evaluate(() => window.__wipeHeld())
    await o.locator('.previous-work-section button').filter({ hasText: 'Clear local work' }).waitFor()
    if (!visibleEarly) { await a.locator('.practice-save-status.conflict').waitFor(); await saveCopy(a) }
    await pause(300)
    assert.equal((await imageIds(o)).length, 1, 'the copy\u2019s photo survives the Clear')
    await a.close()
    await resumeShowsPhoto(await page(c, 'home'))
    return 'The photo wipe runs under the work lock before the new generation is published.'
  })
  await test('B01 orphan cleanup keeps the photo of a journal it cannot recover yet (C2-1)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a); await a.locator('.practice-document').waitFor(); await pause(300)
    const blocker = await c.newPage(); await blocker.goto(`${url}/privacy.html`); await holdWorkLock(blocker)
    await draw(a, 0, 0); await waitForPendingWorkLocks(blocker, [a])
    await a.close({ runBeforeUnload: true })
    await blocker.waitForFunction((prefix) => Object.keys(localStorage).some((key) => key.startsWith(prefix)), pendingPrefix)
    const imageId = await blocker.evaluate((prefix) => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith(prefix)))).session.source.uploadedImage.imageId, pendingPrefix)
    assert((await imageIds(blocker)).includes(imageId), 'the journal\u2019s photo is stored')
    await blocker.evaluate(() => window.__releaseWorkLock())
    // A load whose fence cannot be opened skips journal recovery; its orphan sweep
    // must not take the journal's photo.
    const r = await c.newPage(); r.on('pageerror', (e) => errors.push(e.message))
    await r.addInitScript(() => {
      const open = IDBFactory.prototype.open
      IDBFactory.prototype.open = function (name, ...rest) {
        if (name === 'tracebuddy-work-fence') throw new DOMException('Simulated fence failure', 'UnknownError')
        return open.call(this, name, ...rest)
      }
    })
    await r.goto(`${url}/#home`); await pause(1200)
    assert.equal((await journals(r)).length, 1, 'the journal waits for a load that can recover it')
    assert((await imageIds(r)).includes(imageId), 'the orphan sweep keeps the journal\u2019s photo')
    await r.close()
    const fresh = await page(c, 'home'); await pause(800)
    assert.equal((await journals(fresh)).length, 0)
    await resumeShowsPhoto(fresh)
    return 'Journals and pending fence entries own their photos; cleanup deletes nothing it cannot account for.'
  })
  await test('B01 Undo of a stroke whose save is in flight survives closing (C2-2)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await gateFence(a)
    await draw(a, .1, 0)
    await a.waitForFunction(() => window.__fenceHeld.length > 0) // the two-stroke save's fence step committed
    await undo(a)
    const expected = await ink(a); assert.equal(expected.length, 1)
    await a.close({ runBeforeUnload: true })
    const reopened = await page(c); await reopened.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(500)
    assert.deepEqual(await ink(reopened), expected, 'the undone stroke stays undone')
    assert.deepEqual((await work(reopened))[0].strokes.map((stroke) => stroke.path), expected)
    return 'While a save is in flight, a canvas equal to the last saved state is journaled and saved again.'
  })
  await test('B01 Undo back to the saved drawing drops a stale pagehide journal (GR-6)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await failFenceWrites(a)
    await draw(a, .1); await a.locator('.practice-save-status.error').waitFor()
    await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    assert.equal((await journals(a)).length, 1, 'pagehide journals the unsaved stroke')
    await undo(a); await pause(800)
    await restoreFence(a)
    const expected = await ink(a); assert.equal(expected.length, 1)
    assert.equal((await journals(a)).length, 0, 'the journal of the undone state is gone')
    await a.close()
    const reopened = await page(c); await reopened.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(500)
    assert.deepEqual(await ink(reopened), expected, 'the undone stroke does not come back')
    return 'A canvas back at the saved state, with no save in flight, removes the journal of a later state.'
  })
  await test('B01 Clear all waits for a first save that has not returned (C2-3)', async (c) => {
    const a = await page(c); await a.locator('.practice-document').waitFor(); await pause(400)
    await gateFence(a)
    await draw(a, 0, 0)
    await a.waitForFunction(() => window.__fenceHeld.length > 0)
    const first = Object.keys(await fenceEntries(a)).find((key) => key.startsWith('session:')).split(':').pop()
    a.once('dialog', (d) => d.accept())
    await a.locator('.practice-toolbar-more > summary').click(); await button(a, 'Clear all')
    await a.evaluate(() => window.__releaseFence(true)); await pause(800)
    assert.equal((await work(a)).some((s) => s.sessionId === first), false, 'the cleared drawing does not land afterwards')
    assert.equal((await ink(a)).length, 0)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal(await conflictShown(a), false, 'the fresh drawing saves on its own base')
    const sessions = await work(a)
    assert.equal(sessions.length, 1); assert.notEqual(sessions[0].sessionId, first); assert.equal(sessions[0].strokes.length, 1)
    return 'Clear all deletes what an in-flight first save wrote, and that save does not touch the fresh drawing.'
  })
  await test('B01 the same revision from another save is a conflict (GR-4)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    const [aSaved] = await work(a)
    await freezeStorage(a); await observeDrawingWrites(a)
    // The fence lags (lost, or an older build saved): B writes A's revision again.
    await a.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('tracebuddy-work-fence')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => { const db = open.result, tx = db.transaction('fence', 'readwrite'); tx.objectStore('fence').clear(); tx.oncomplete = () => { db.close(); resolve() }; tx.onabort = () => reject(tx.error) }
    }))
    await draw(b, .2); await settled(b)
    const [bSaved] = await work(b)
    // Relative, not a fixed number: how many saves A made is not under test (GR3-1).
    assert.equal(bSaved.revision, aSaved.revision, 'B wrote A\u2019s revision')
    assert.notEqual(bSaved.writeId, aSaved.writeId)
    // A's view still shows its own revision 2; the fence now holds B's.
    await draw(a, .3); await settled(a)
    assert.equal(await a.evaluate(() => window.__drawingWrites), 0, 'A must not write over B\u2019s revision')
    assert.equal(await conflictShown(a), true)
    await thawStorage(a); await thawStorage(b); await pause(200)
    assert.deepEqual(await work(a), [bSaved], 'B\u2019s save stands')
    return 'beginWrite compares the writeId when the revisions are equal.'
  })
  await test('B01 a failed fence open does not let Delete or Clear skip the marker (C2-9)', async (c) => {
    const a = await c.newPage(); a.on('pageerror', (e) => errors.push(e.message)); a.setDefaultTimeout(8000)
    await a.addInitScript(() => {
      const open = IDBFactory.prototype.open
      window.__fenceDbs = []
      IDBFactory.prototype.open = function (name, ...rest) {
        if (name === 'tracebuddy-work-fence' && window.__failFenceOpen) { window.__failFenceOpen = false; throw new DOMException('Simulated open failure', 'SecurityError') }
        const request = open.call(this, name, ...rest)
        if (name === 'tracebuddy-work-fence') request.addEventListener('success', () => window.__fenceDbs.push(request.result))
        return request
      }
      // Close the app's connection, so its next fence step opens again, and fail that open once.
      window.__dropFence = () => { window.__fenceDbs.splice(0).forEach((db) => db.close()); window.__failFenceOpen = true }
    })
    await a.goto(`${url}/#practice`); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [drawing] = await work(a)
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b); await observeDrawingWrites(b)
    await pictures(a); await a.locator('.previous-work-card').first().waitFor()
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await a.evaluate(() => window.__dropFence())
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await expectDialog(dialogs, 'could not delete')
    assert.equal((await work(a)).length, 1, 'a Delete whose marker could not be written deletes nothing')
    await a.evaluate(() => window.__dropFence())
    await button(a, 'Clear local work')
    await expectDialog(dialogs, 'could not clear')
    assert.equal((await work(a)).length, 1, 'a Clear whose retirement could not be written clears nothing')
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await a.waitForFunction((id) => localStorage.getItem(`tracebuddy.previousWork.v1.session.${id}`) === null, drawing.sessionId)
    await draw(b, .2); await settled(b)
    assert.equal(await b.evaluate(() => window.__drawingWrites), 0, 'the stale tab cannot save the deleted drawing back')
    assert.equal(await conflictShown(b), true)
    return 'Only an absent IndexedDB lets Delete and Clear go without a marker; a failed open fails them retryably.'
  })
  await test('B01 an autosave never writes or reports half a stroke (GR3-1)', async (c) => {
    const a = await page(c); await a.locator('.practice-document').waitFor()
    await a.evaluate(() => {
      const setItem = Storage.prototype.setItem
      window.__records = []
      Storage.prototype.setItem = function (key, value) {
        setItem.call(this, key, value)
        if (this === localStorage && key.startsWith('tracebuddy.previousWork.v1.session.')) window.__records.push(JSON.parse(value).strokes.map((stroke) => stroke.path))
      }
    })
    const r = await a.locator('.practice-document').boundingBox()
    // Two slow strokes back to back, each longer than the 450 ms autosave delay: the
    // autosave armed on load, then the one armed when stroke 1 ends, fall mid-stroke.
    const statuses = []
    for (const [index, y] of [.4, .55].entries()) {
      await a.mouse.move(r.x + r.width * .2, r.y + r.height * y)
      await a.mouse.down()
      for (let step = 1; step <= 12; step++) {
        await a.mouse.move(r.x + r.width * (.2 + step * .05), r.y + r.height * y)
        await pause(100)
        if (index === 1) statuses.push(await a.evaluate(() => document.querySelector('.practice-save-status')?.className ?? ''))
      }
      await a.mouse.up()
    }
    await a.locator('.practice-save-status.saved').waitFor(); await pause(300)
    const final = await ink(a); assert.equal(final.length, 2)
    const records = await a.evaluate(() => window.__records)
    assert(records.length > 0)
    for (const record of records) assert(record.every((path, i) => path === final[i]), `a record held part of a stroke: ${JSON.stringify(record)}`)
    assert.deepEqual((await work(a))[0].strokes.map((stroke) => stroke.path), final)
    assert(!statuses.some((status) => status.includes('saved')), `Saved shown while a stroke was unsaved: ${JSON.stringify(statuses)}`)
    return 'The autosave waits for the stroke to end; Saved only when nothing newer is pending.'
  })
  await test('B01 a pending save at another write\u2019s revision is kept as a copy (GR3-2)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [stored] = await work(a)
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    // A save at the stored record's revision whose tab stopped after its fence step,
    // while the stored record came from a write that bypassed the fence.
    const pending = { ...stored, writeId: 'stopped-write', strokes: [{ path: 'M 10 10 L 90 90', color: '#123456', width: 12, opacity: 0.9, mode: 'draw' }] }
    await putFence(a, { [`session:${generation}:${stored.sessionId}`]: { revision: stored.revision, writeId: 'stopped-write', pending: JSON.stringify(pending) } })
    await a.close()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(600)
    const sessions = await work(b)
    assert.deepEqual(sessions.find((s) => s.sessionId === stored.sessionId).strokes, stored.strokes, 'the stored record is not overwritten')
    const copies = sessions.filter((s) => s.sessionId !== stored.sessionId)
    assert.equal(copies.length, 1, 'the pending strokes are kept as their own drawing')
    assert.deepEqual(copies[0].strokes.map((stroke) => stroke.path), ['M 10 10 L 90 90'])
    const entry = (await fenceEntries(b))[`session:${generation}:${stored.sessionId}`]
    assert.equal(entry.pending, undefined); assert.equal(entry.writeId, stored.writeId)
    // The drawing still saves: no conflict on every later save, no Reload loop.
    await draw(b, .2); await b.locator('.practice-save-status.saved').waitFor()
    assert.equal(await conflictShown(b), false)
    assert.equal((await work(b)).find((s) => s.sessionId === stored.sessionId).revision, stored.revision + 1)
    await b.reload(); await b.locator('.practice-document').waitFor(); await pause(600)
    assert.equal((await work(b)).length, 2, 'a later load does not copy again')
    return 'Neither write overwrites the other; the fence entry then describes the stored record.'
  })
  await test('B01 orphan cleanup keeps photos of drawings this view does not show yet (C3-1, GR3-6)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [drawing] = await work(a), photo = drawing.source.uploadedImage.imageId
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    // Two more owners, with the fence healthy: a journal recovery must skip (the fence
    // is ahead of the view for its drawing), and a stopped save's pending entry.
    await a.evaluate((from) => new Promise((resolve, reject) => {
      const open = indexedDB.open('tracebuddy-uploaded-images', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction('uploaded-images', 'readwrite'), store = tx.objectStore('uploaded-images')
        const get = store.get(from)
        // control-photo has no owner: cleanup must delete it, which shows it ran (#144, C4-7).
        get.onsuccess = () => { store.put({ ...get.result, imageId: 'journal-photo' }); store.put({ ...get.result, imageId: 'pending-photo' }); store.put({ ...get.result, imageId: 'control-photo' }) }
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onabort = () => reject(tx.error)
      }
    }), photo)
    const withPhoto = (sessionId, imageId) => ({ ...drawing, sessionId, writeId: `${sessionId}-write`, revision: 1, source: { ...drawing.source, uploadedImage: { ...drawing.source.uploadedImage, imageId } } })
    await a.evaluate(({ key, journal }) => localStorage.setItem(key, JSON.stringify(journal)), { key: `${pendingPrefix}orphan-test`, journal: { session: withPhoto('journal-drawing', 'journal-photo'), revision: null, generation } })
    await putFence(a, {
      [`session:${generation}:journal-drawing`]: { revision: 5, writeId: 'elsewhere', image: null },
      [`session:${generation}:pending-drawing`]: { revision: 1, writeId: 'pending-drawing-write', pending: JSON.stringify(withPhoto('pending-drawing', 'pending-photo')), image: 'pending-photo' },
    })
    // Hold A's next save between its localStorage write and the step that drops its
    // payload; a tab loading meanwhile cannot see A's drawing in its localStorage view.
    await gateFence(a)
    await draw(a, .1, 0)
    await releaseUntilRecorded(a, 2)
    const r = await c.newPage(); r.on('pageerror', (e) => errors.push(e.message))
    await r.addInitScript(() => {
      const real = { getItem: Storage.prototype.getItem, key: Storage.prototype.key, setItem: Storage.prototype.setItem }
      const length = Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get
      const hidden = new Set()
      for (let i = 0; i < length.call(localStorage); i++) { const key = real.key.call(localStorage, i); if (key.startsWith('tracebuddy.previousWork.v1.session.')) hidden.add(key) }
      const visible = (store) => { const keys = []; for (let i = 0; i < length.call(store); i++) { const key = real.key.call(store, i); if (store !== localStorage || !hidden.has(key)) keys.push(key) } return keys }
      Storage.prototype.getItem = function (key) { return this === localStorage && hidden.has(key) ? null : real.getItem.call(this, key) }
      Storage.prototype.key = function (index) { return visible(this)[index] ?? null }
      Object.defineProperty(Storage.prototype, 'length', { configurable: true, get() { return visible(this).length } })
      Storage.prototype.setItem = function (key, value) { real.setItem.call(this, key, value); if (this === localStorage) hidden.delete(key) }
    })
    await r.goto(`${url}/#home`); await pause(300)
    await a.evaluate(() => window.__releaseFence(true))
    await a.locator('.practice-save-status.saved').waitFor()
    // R's startup load and its orphan cleanup run once A releases the lock: poll for
    // the unowned control photo to go, rather than sleep (C4-7).
    for (let i = 0; i < 100 && (await imageIds(r)).includes('control-photo'); i++) await pause(100)
    const stored = await imageIds(r)
    assert.equal(stored.includes('control-photo'), false, 'cleanup ran and deleted the unowned control photo')
    assert(stored.includes(photo), 'the photo of a drawing this view does not show is kept')
    assert(stored.includes('journal-photo'), 'a journal\u2019s photo is kept')
    assert(stored.includes('pending-photo'), 'a pending save\u2019s photo is kept')
    await r.close()
    return 'Cleanup runs under the work lock after reconciling, and fence entries keep the image they name.'
  })
  await test('B01 a photo removed before the first save\u2019s fence step is written again (C3-1)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a); await a.locator('.practice-document').waitFor(); await pause(800)
    const [photo] = await imageIds(a)
    assert(photo, 'the upload stored its photo')
    // Another tab's orphan cleanup runs while no drawing names the photo yet.
    const r = await page(c, 'home'); await pause(1500)
    assert.equal((await imageIds(r)).includes(photo), false, 'the window is real: cleanup removed the unsaved photo')
    await r.close()
    await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    assert((await imageIds(a)).includes(photo), 'the save wrote the photo back')
    await a.close()
    await resumeShowsPhoto(await page(c, 'home'))
    return 'The save checks for its photo under the work lock, before its fence step.'
  })
  await test('B01 an image write that aborts at commit releases the work lock (C4-1)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [photo] = await imageIds(a)
    // Remove the photo, so the next save writes it again under the work lock, and make
    // the next image write abort at commit with no request error, as a quota or I/O
    // failure does.
    await a.evaluate((id) => new Promise((resolve, reject) => {
      const open = indexedDB.open('tracebuddy-uploaded-images', 1)
      open.onsuccess = () => { const db = open.result, tx = db.transaction('uploaded-images', 'readwrite'); tx.objectStore('uploaded-images').delete(id); tx.oncomplete = () => { db.close(); resolve() }; tx.onabort = () => reject(tx.error) }
      open.onerror = () => reject(open.error)
    }), photo)
    await a.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      window.__restorePut = () => { IDBObjectStore.prototype.put = put }
      IDBObjectStore.prototype.put = function (...args) {
        const req = put.apply(this, args)
        if (this.transaction.db.name === 'tracebuddy-uploaded-images') { const tx = this.transaction; req.addEventListener('success', () => tx.abort()) }
        return req
      }
    })
    await draw(a, .1, 0)
    await a.locator('.practice-save-status.error').filter({ hasText: 'Not saved' }).waitFor({ timeout: 5000 })
    const lockFree = await a.evaluate(async () => {
      for (let i = 0; i < 50; i++) {
        if (await navigator.locks.request('tracebuddy.local-work', { ifAvailable: true }, (lock) => lock !== null)) return true
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return false
    })
    assert(lockFree, 'the work lock is released after the aborted image write')
    await a.evaluate(() => window.__restorePut())
    await button(a, 'Retry'); await a.locator('.practice-save-status.saved').waitFor()
    assert((await imageIds(a)).includes(photo), 'Retry writes the photo')
    assert.equal((await work(a))[0].strokes.length, 2)
    return 'Image transactions reject on abort, so the save fails visibly and the lock is released.'
  })
  await test('B01 Clear all deletes the drawing it confirmed, not a replacement (C3-3)', async (c) => {
    const a = await page(c); await a.locator('.practice-document').waitFor(); await pause(400)
    a.on('dialog', (dialog) => { void dialog.accept() })
    await gateFence(a)
    await draw(a, 0, 0)
    await a.waitForFunction(() => window.__fenceHeld.length > 0)
    const first = Object.keys(await fenceEntries(a)).find((key) => key.startsWith('session:')).split(':').pop()
    await a.locator('.practice-toolbar-more > summary').click(); await button(a, 'Clear all')
    // While Clear waits for that save, the drawing is replaced by an upload.
    await a.locator('.practice-toolbar-more input[type=file]').setInputFiles(new URL('./fixtures/cleanup-photo.svg', import.meta.url).pathname)
    await a.locator('.practice-header h1').filter({ hasText: 'cleanup-photo.svg' }).waitFor()
    // Ink on the replacement before the Clear resumes: Clear must not reset or delete it (C4-8).
    await draw(a, .1, 0)
    const replacementInk = await ink(a)
    assert.equal(replacementInk.length, 1)
    await a.evaluate(() => window.__releaseFence(true)); await pause(800)
    assert.equal((await work(a)).some((s) => s.sessionId === first), false, 'the confirmed drawing is deleted')
    assert.deepEqual(await ink(a), replacementInk, 'the replacement keeps its ink')
    await a.locator('.practice-save-status.saved').waitFor()
    assert.equal(await conflictShown(a), false)
    let sessions = await work(a)
    assert.equal(sessions.length, 1); assert.equal(sessions[0].source.kind, 'upload'); assert.deepEqual(sessions[0].strokes.map((stroke) => stroke.path), replacementInk)
    await draw(a, .2); await a.locator('.practice-save-status.saved').waitFor()
    sessions = await work(a)
    assert.equal(sessions.length, 1); assert.equal(sessions[0].strokes.length, 2)
    return 'Clear reads its target before waiting and leaves a replacement editor alone.'
  })
  await test('B01 an error reading indexedDB fails Delete and Clear visibly (C3-8)', async (c) => {
    const a = await c.newPage(); a.on('pageerror', (e) => errors.push(e.message)); a.setDefaultTimeout(8000)
    await a.addInitScript(() => {
      const open = IDBFactory.prototype.open
      window.__fenceDbs = []
      IDBFactory.prototype.open = function (name, ...rest) {
        const request = open.call(this, name, ...rest)
        if (name === 'tracebuddy-work-fence') request.addEventListener('success', () => window.__fenceDbs.push(request.result))
        return request
      }
      // Close the app's connection, so its next fence step reads window.indexedDB again, and make that read throw.
      window.__denyIndexedDB = () => {
        window.__fenceDbs.splice(0).forEach((db) => db.close())
        Object.defineProperty(window, 'indexedDB', { configurable: true, get() { throw new DOMException('Simulated denial', 'SecurityError') } })
      }
    })
    await a.goto(`${url}/#practice`); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const indexedDBProperty = await a.evaluate(() => { window.__realIndexedDB = Object.getOwnPropertyDescriptor(window, 'indexedDB'); return Boolean(window.__realIndexedDB) })
    assert(indexedDBProperty, 'window.indexedDB is an own property here')
    await pictures(a); await a.locator('.previous-work-card').first().waitFor()
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await a.evaluate(() => window.__denyIndexedDB())
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await expectDialog(dialogs, 'could not delete')
    assert.equal((await work(a)).length, 1, 'nothing is deleted without the marker')
    await button(a, 'Clear local work')
    await expectDialog(dialogs, 'could not clear')
    assert.equal((await work(a)).length, 1, 'nothing is cleared without the marker')
    await a.evaluate(() => Object.defineProperty(window, 'indexedDB', window.__realIndexedDB))
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await a.waitForFunction(() => !Object.keys(localStorage).some((key) => key.startsWith('tracebuddy.previousWork.v1.session.')))
    return 'Only an absent indexedDB counts as unavailable; an exception reading it fails Delete and Clear retryably.'
  })
  await test('B01 an older save landing after a newer one failed keeps Not saved (GR3-3)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await gateFence(a)
    await draw(a, .1, 0)
    await a.waitForFunction(() => window.__fenceHeld.length > 0) // the older save is in flight
    // A newer save fails: its pagehide journal cannot be written.
    await a.evaluate(() => {
      const setItem = Storage.prototype.setItem
      window.__restoreSetItem = () => { Storage.prototype.setItem = setItem }
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key.startsWith('tracebuddy.work.pending.v1.')) throw new DOMException('Fixture full', 'QuotaExceededError')
        return setItem.call(this, key, value)
      }
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    })
    await a.locator('.practice-save-status.error').waitFor()
    await a.evaluate(() => window.__releaseFence(true)); await pause(800)
    assert.equal(await a.locator('.practice-save-status.error').count(), 1, 'Not saved with Retry stays up')
    await a.evaluate(() => window.__restoreSetItem())
    await button(a, 'Retry'); await a.locator('.practice-save-status.saved').waitFor()
    assert.deepEqual((await work(a))[0].strokes.map((stroke) => stroke.path), await ink(a))
    return 'A superseded save leaves the status to the newer request.'
  })
  await test('B01 Retry publishes a save whose active-drawing write failed (C3-5)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await a.evaluate(() => {
      localStorage.removeItem('tracebuddy.practice.active.v1')
      const setItem = Storage.prototype.setItem
      window.__restoreSetItem = () => { Storage.prototype.setItem = setItem }
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === 'tracebuddy.practice.active.v1') throw new DOMException('Fixture full', 'QuotaExceededError')
        return setItem.call(this, key, value)
      }
    })
    await draw(a, .1); await a.locator('.practice-save-status.error').waitFor()
    const [saved] = await work(a)
    assert.equal(saved.strokes.length, 2, 'the drawing itself committed')
    await a.evaluate(() => window.__restoreSetItem())
    await button(a, 'Retry'); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal(await a.evaluate(() => localStorage.getItem('tracebuddy.practice.active.v1')), saved.sessionId, 'Retry makes it the active drawing')
    assert.equal((await work(a))[0].revision, saved.revision, 'Retry does not write the drawing again')
    return 'Publication after a commit is retried on its own.'
  })
  await test('B01 a Clear that stopped before removing preferences is finished (C3-4)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const preferences = { 'tracebuddy.drawingPreferences.v1': JSON.stringify({ version: 1, favorites: ['guam-outline'], recent: [] }), 'tracebuddy.learningProgress.v1': JSON.stringify({ version: 1 }) }
    const keys = Object.keys(preferences)
    // Clear all stopped after its fence step, the photo wipe and the drawing removal.
    await a.evaluate(({ preferences, key }) => {
      for (const [name, value] of Object.entries(preferences)) localStorage.setItem(name, value)
      for (const name of Object.keys(localStorage)) if (name.startsWith('tracebuddy.previousWork.')) localStorage.removeItem(name)
      localStorage.setItem(key, 'work-stopped-clear')
    }, { preferences, key: generationKey })
    await putFence(a, { 'retired-generations': ['0'], 'current-generation': 'work-stopped-clear', 'clear-progress': 'work-stopped-clear' })
    await a.close()
    const b = await page(c, 'home'); await pause(1000)
    assert.deepEqual(await b.evaluate((names) => names.map((name) => localStorage.getItem(name)), keys), [null, null], 'the preferences are removed')
    assert.equal((await fenceEntries(b))['clear-progress'], undefined)
    // After that, preferences set later stay.
    await b.evaluate((p) => { for (const [name, value] of Object.entries(p)) localStorage.setItem(name, value) }, preferences)
    await b.reload(); await pause(1000)
    assert.deepEqual(await b.evaluate((names) => names.map((name) => localStorage.getItem(name)), keys), Object.values(preferences), 'later preferences stay')
    return 'Clear all records its progress in the fence; a stopped Clear is finished by the next lock holder.'
  })
  await test('B01 a save requested while the same state is being written writes once (GR-3)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    await observeDrawingWrites(a); await gateFence(a)
    await draw(a, .1, 0)
    await a.waitForFunction(() => window.__fenceHeld.length > 0) // its write is under way
    // The tab is hidden (another tab came to the front): a save of the same state.
    await a.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); delete document.visibilityState })
    await pause(150)
    await a.evaluate(() => window.__releaseFence(true))
    await a.locator('.practice-save-status.saved').waitFor(); await pause(400)
    assert.equal(await a.evaluate(() => window.__drawingWrites), 1, 'one state, one write')
    assert.deepEqual((await work(a))[0].strokes.map((stroke) => stroke.path), await ink(a))
    return 'A second request for the state already being written joins that write.'
  })
  await test('B01 a recovered Clear removes legacy autosaves (C2-4, GR-12)', async (c) => {
    const p = await page(c, 'home'); await pause(500)
    await p.evaluate(() => localStorage.setItem('tracebuddy.practice.v1.legacy-test', JSON.stringify({ pictureName: 'Legacy picture', pictureTheme: 'Letters', updatedAt: new Date().toISOString(), strokes: [{ path: 'M 10 10 L 50 50', width: 12 }] })))
    // A Clear all that stopped after its fence step: generation '0' retired, nothing else done.
    await putFence(p, { 'retired-generations': ['0'], 'current-generation': 'recovered-clear' })
    await p.reload(); await pause(800)
    assert.equal(await p.evaluate((key) => localStorage.getItem(key), generationKey), 'recovered-clear')
    assert.deepEqual(await work(p), [], 'the legacy autosave does not come back as a drawing')
    assert.equal(await p.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('tracebuddy.practice.v1.'))), false)
    return 'Finishing a Clear removes legacy autosaves, as the Clear itself does.'
  })
  const setupSeenKey = 'tracebuddy.parentSetupSeen.v1', preferencesClearedKey = 'tracebuddy.work.preferencesCleared.v1'
  const preferencesKey = 'tracebuddy.drawingPreferences.v1', learningKey = 'tracebuddy.learningProgress.v1'
  const favorites = (ids) => JSON.stringify({ version: 1, favoriteIds: ids, recentIds: [] })
  async function clearFinished(p) {
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Clear local work'))
  }
  await test('B01 the gallery lists a drawing its own tab replays (C4-2)', async (c) => {
    const b = await page(c, 'pictures'); await uploadAndPractice(b); await draw(b); await b.locator('.practice-save-status.saved').waitFor(); await b.close()
    const a = await page(c, 'home'); await pause(500)
    a.on('dialog', (dialog) => { void dialog.accept() })
    await pictures(a)
    assert.equal(await a.locator('.previous-work-card').count(), 1)
    // A save that stopped after its fence step; no record in localStorage yet.
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    const stopped = { ...recordFixture('stopped-save', 'Stopped save', generation), writeId: 'stopped-write' }
    await putFence(a, { [`session:${generation}:stopped-save`]: { revision: 1, writeId: 'stopped-write', pending: JSON.stringify(stopped), image: null } })
    // Deleting the photo drawing runs the photo's cleanup, which settles every drawing
    // with the fence in this tab, so no storage event reports the replayed record.
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await a.locator('.previous-work-card').filter({ hasText: 'Stopped save' }).waitFor({ timeout: 5000 })
    assert.equal(await a.locator('.previous-work-card').count(), 1)
    return 'A record this tab replays while settling with the fence shows in its own gallery.'
  })
  await test('B01 Saved clears when a new stroke starts (C4-6)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const r = await a.locator('.practice-document').boundingBox()
    await a.mouse.move(r.x + r.width * .3, r.y + r.height * .6); await a.mouse.down()
    await a.mouse.move(r.x + r.width * .5, r.y + r.height * .65, { steps: 4 }); await pause(200)
    assert.equal(await a.locator('.practice-save-status.saved').count(), 0, 'Saved is not shown while an unsaved stroke is drawn')
    await a.mouse.up()
    await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(a))[0].strokes.length, 2)
    return 'Starting a stroke replaces Saved with Saving… until that stroke is saved.'
  })
  // Hide every drawing record that exists when `r` starts: its localStorage view lags.
  async function lagRecords(r) {
    await r.addInitScript(() => {
      const real = { getItem: Storage.prototype.getItem, key: Storage.prototype.key, setItem: Storage.prototype.setItem }
      const length = Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get
      const hidden = new Set()
      for (let i = 0; i < length.call(localStorage); i++) { const key = real.key.call(localStorage, i); if (key.startsWith('tracebuddy.previousWork.v1.session.')) hidden.add(key) }
      const visible = (store) => { const keys = []; for (let i = 0; i < length.call(store); i++) { const key = real.key.call(store, i); if (store !== localStorage || !hidden.has(key)) keys.push(key) } return keys }
      Storage.prototype.getItem = function (key) { return this === localStorage && hidden.has(key) ? null : real.getItem.call(this, key) }
      Storage.prototype.key = function (index) { return visible(this)[index] ?? null }
      Object.defineProperty(Storage.prototype, 'length', { configurable: true, get() { return visible(this).length } })
      Storage.prototype.setItem = function (key, value) { real.setItem.call(this, key, value); if (this === localStorage) hidden.delete(key) }
    })
  }
  async function deleteImage(p, id) {
    await p.evaluate((imageId) => new Promise((resolve, reject) => {
      const open = indexedDB.open('tracebuddy-uploaded-images', 1)
      open.onsuccess = () => { const db = open.result, tx = db.transaction('uploaded-images', 'readwrite'); tx.objectStore('uploaded-images').delete(imageId); tx.oncomplete = () => { db.close(); resolve() }; tx.onabort = () => reject(tx.error) }
      open.onerror = () => reject(open.error)
    }), id)
  }
  await test('B01 a settled pre-image fence entry still protects its photo (R5-2)', async (c) => {
    const b = await page(c, 'pictures'); await uploadAndPractice(b); await draw(b); await b.locator('.practice-save-status.saved').waitFor()
    const [drawing] = await work(b), photo = drawing.source.uploadedImage.imageId
    const generation = await b.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    // The save stopped after its fence step, written by a build whose entries had no
    // `image` key (5c57077, cc5d690): the record is not in localStorage yet.
    await b.evaluate((id) => { localStorage.removeItem(`tracebuddy.previousWork.v1.session.${id}`); localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: [] })) }, drawing.sessionId)
    await putFence(b, { [`session:${generation}:${drawing.sessionId}`]: { revision: drawing.revision, writeId: drawing.writeId, pending: JSON.stringify(drawing) } })
    await b.close()
    // A tab of this build writes the record out and settles the entry.
    const a = await page(c, 'home'); await pause(1200)
    assert.equal((await work(a)).length, 1)
    const entry = (await fenceEntries(a))[`session:${generation}:${drawing.sessionId}`]
    assert.equal(entry.pending, undefined)
    // A tab whose view does not show that record yet runs its startup orphan cleanup.
    const r = await c.newPage(); r.on('pageerror', (e) => errors.push(e.message)); await lagRecords(r)
    await r.goto(`${url}/#home`)
    for (let i = 0; i < 30 && await r.evaluate(async () => (await navigator.locks.query()).held.length > 0 || document.readyState !== 'complete'); i++) await pause(100)
    await pause(800)
    assert((await imageIds(r)).includes(photo), 'the photo of the drawing this view does not show is kept')
    assert.equal('image' in entry, false, 'the settled entry keeps the image owner unknown')
    return 'finishWrite keeps a missing image key missing, and cleanup treats image: undefined as unknown.'
  })
  await test('B01 a refused first save does not write its photo back (R5-3)', async (c) => {
    const a = await page(c, 'pictures'); await uploadAndPractice(a); await a.locator('.practice-document').waitFor(); await pause(800)
    const [photo] = await imageIds(a)
    await failFenceWrites(a)
    await draw(a); await a.locator('.practice-save-status.error').filter({ hasText: 'Not saved' }).waitFor()
    await a.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    const sessionId = await a.evaluate((prefix) => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith(prefix)))).session.sessionId, pendingPrefix)
    // pagehide also starts a save; let it fail like the first before the fence works again.
    await pause(300)
    for (let i = 0; i < 50 && await a.evaluate(async () => (await navigator.locks.query()).held.some((lock) => lock.name === 'tracebuddy.local-work')); i++) await pause(50)
    await a.locator('.practice-save-status.error').filter({ hasText: 'Not saved' }).waitFor()
    await restoreFence(a)
    // Another tab deleted this drawing and its photo meanwhile.
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    await putFence(a, { [`session:${generation}:${sessionId}`]: { deleted: true } })
    await deleteImage(a, photo)
    await button(a, 'Retry')
    await a.locator('.practice-save-status.conflict').waitFor()
    assert.equal((await imageIds(a)).includes(photo), false, 'the refused save did not write the deleted photo back')
    assert.deepEqual(await work(a), [])
    return 'A save the fence will refuse is refused before its photo check.'
  })
  await test('B01 a reload reopens the drawing it asked for beside another drawing\u2019s journal (A6)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [asked] = await work(a), askedInk = await ink(a)
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    // The one journal on this load belongs to another drawing, closed before its first save.
    const unrelated = recordFixture('unrelated-journal', 'Unrelated', generation)
    await a.evaluate(({ key, journal }) => localStorage.setItem(key, JSON.stringify(journal)), { key: `${pendingPrefix}unrelated`, journal: { session: unrelated, revision: null, generation, ownWriteIds: [] } })
    await a.reload(); await a.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(600)
    assert((await work(a)).some((s) => s.sessionId === 'unrelated-journal'), 'the other journal is recovered')
    assert.deepEqual(await ink(a), askedInk, 'the reload reopens the drawing it asked for')
    assert.equal(await a.evaluate((key) => localStorage.getItem(key), 'tracebuddy.practice.active.v1'), asked.sessionId)
    return 'A captured Practice request takes precedence over the single-journal fallback.'
  })
  await test('B01 a Delete replay keeps a later version an older build saved (A1)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [saved] = await work(a)
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    // A Delete committed its tombstone for revision 1 and stopped. Then an old tab
    // (cb41c2a: no fence, no writeId) saved revision 2 with one more stroke.
    const later = { ...saved, revision: 2, strokes: [...saved.strokes, { ...saved.strokes[0], path: 'M 120 120 L 300 160' }] }
    delete later.writeId
    // A second drawing whose Delete stopped the same way, with nothing saved since.
    const deleted = { ...recordFixture('deleted-drawing', 'Deleted', generation), writeId: 'deleted-write' }
    await a.evaluate(({ later, deleted }) => {
      localStorage.setItem(`tracebuddy.previousWork.v1.session.${later.sessionId}`, JSON.stringify(later))
      localStorage.setItem('tracebuddy.previousWork.v1.session.deleted-drawing', JSON.stringify(deleted))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: [later.sessionId, 'deleted-drawing'] }))
    }, { later, deleted })
    await putFence(a, {
      [`session:${generation}:${saved.sessionId}`]: { deleted: true, revision: 1, writeId: saved.writeId },
      [`session:${generation}:deleted-drawing`]: { deleted: true, revision: 1, writeId: 'deleted-write' },
    })
    await a.reload(); await a.locator('.practice-document').waitFor(); await pause(1000)
    const sessions = await work(a)
    assert.deepEqual(sessions.find((s) => s.sessionId === saved.sessionId)?.strokes.length, 2, 'the version saved after the Delete stays')
    assert.equal(sessions.some((s) => s.sessionId === 'deleted-drawing'), false, 'the version the Delete removed is removed')
    await draw(a, .2); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal(await conflictShown(a), false)
    assert.equal((await work(a)).find((s) => s.sessionId === saved.sessionId).revision, 3, 'this build saves it again')
    return 'A tombstone removes only the version it deleted, or an older one.'
  })
  await test('B01 a Clear stopped after publishing its generation is finished (C4-3, R5-5)', async (c) => {
    const p = await page(c, 'home'); await pause(500)
    // Clear all set the new generation and stopped before removing the old drawings,
    // index, journals and legacy autosaves. A drawing saved in the new generation since must stay.
    const retired = recordFixture('retired-drawing', 'Retired', '0'), kept = recordFixture('new-drawing', 'Saved after Clear', 'stopped-clear')
    await p.evaluate(({ retired, kept, key }) => {
      localStorage.setItem('tracebuddy.previousWork.v1.session.retired-drawing', JSON.stringify(retired))
      localStorage.setItem('tracebuddy.previousWork.v1.session.new-drawing', JSON.stringify(kept))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: ['new-drawing', 'retired-drawing'] }))
      localStorage.setItem('tracebuddy.practice.v1.legacy-left', JSON.stringify({ pictureName: 'Legacy picture', pictureTheme: 'Letters', updatedAt: new Date().toISOString(), strokes: [{ path: 'M 10 10 L 50 50', width: 12 }] }))
      localStorage.setItem(key, 'stopped-clear')
    }, { retired, kept, key: generationKey })
    await putFence(p, { 'retired-generations': ['0'], 'current-generation': 'stopped-clear', 'clear-progress': 'stopped-clear' })
    await p.reload(); await pause(1000)
    assert.deepEqual((await work(p)).map((s) => s.sessionId), ['new-drawing'], 'retired drawings and legacy autosaves are removed; the new drawing stays')
    assert.equal(await p.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('tracebuddy.practice.v1.'))), false)
    assert.equal((await fenceEntries(p))['clear-progress'], undefined)
    await pictures(p)
    assert.equal(await p.locator('.previous-work-card').count(), 1)
    return 'While its marker is pending, a stopped Clear removes leftovers of the retired generations only.'
  })
  await test('B01 Clear keeps preferences set while it runs and reports a marker it cannot remove (C4-5)', async (c) => {
    const a = await page(c, 'home'); await pause(500)
    await a.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: preferencesKey, value: favorites(['guam-outline']) })
    const b = await page(c, 'home'); await pause(500)
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await pictures(a); await gateImageWipe(a)
    await button(a, 'Clear local work')
    await a.waitForFunction(() => typeof window.__wipeHeld === 'function')
    // Another tab saves a favorite while the photos are being wiped.
    const later = JSON.stringify({ version: 1, favoriteIds: ['later-pick'], recentIds: [] })
    await b.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: preferencesKey, value: later })
    await a.evaluate(() => window.__wipeHeld()); await clearFinished(a); await pause(300)
    assert.equal(await b.evaluate((key) => localStorage.getItem(key), preferencesKey), later, 'a preference set during the Clear stays')
    // The Clear cannot remove its marker: it says so, and the next lock holder finishes
    // it without removing what was saved since, even at the value the Clear found. Only
    // A is open meanwhile, so no other tab can finish the Clear first (C5-4).
    await b.close()
    await a.evaluate((key) => localStorage.setItem(key, '1'), setupSeenKey)
    await a.evaluate(() => {
      const remove = IDBObjectStore.prototype.delete
      IDBObjectStore.prototype.delete = function (key) {
        if (this.transaction.db.name === 'tracebuddy-work-fence' && key === 'clear-progress') throw new DOMException('Simulated fence failure', 'UnknownError')
        return remove.call(this, key)
      }
    })
    await button(a, 'Clear local work'); await clearFinished(a)
    await expectDialog(dialogs, 'could not record that clearing finished')
    const saved = { [preferencesKey]: later, [setupSeenKey]: '1' }
    const stored = (p) => p.evaluate((keys) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])), Object.keys(saved))
    assert.deepEqual(await stored(a), { [preferencesKey]: null, [setupSeenKey]: null }, 'the Clear removed both')
    // The same favorite again, and the setup coach closed again: the same values.
    await a.evaluate((values) => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value) }, saved)
    const pendingMarker = (await fenceEntries(a))['clear-progress']
    assert.deepEqual(Object.keys(pendingMarker?.preferences ?? { missing: true }), [], 'the marker is still pending, with no preference left to remove')
    await a.close()
    const fresh = await page(c, 'home'); await pause(1000)
    assert.equal((await fenceEntries(fresh))['clear-progress'], undefined, 'the next lock holder finishes the Clear')
    assert.deepEqual(await stored(fresh), saved, 'preferences saved after the Clear stay, at the same values')
    assert.equal(await fresh.evaluate((key) => localStorage.getItem(key), preferencesClearedKey), null, 'nothing is left of the Clear')
    return 'Clear removes preferences once, as it retires the generation, and reports a marker it could not remove.'
  })
  await test('B01 finishing a stopped Clear resets the live favorites and keeps newer progress (C4-4, C4-5)', async (c) => {
    const before = favorites(['guam-outline'])
    const newerProgress = JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: {}, note: 'saved after the Clear started' })
    // First a marker in 74d4663's format (the generation alone: remove every
    // preference), then this round's, which names the values the Clear found.
    for (const marker of ['stopped-clear', { generation: 'stopped-clear', preferences: { [preferencesKey]: before, [learningKey]: JSON.stringify({ version: 1 }) } }]) {
      const p = await page(c, 'home'); await pause(500)
      await p.evaluate(({ values }) => { localStorage.clear(); for (const [key, value] of values) localStorage.setItem(key, value) }, { values: [[preferencesKey, before], [learningKey, newerProgress], [generationKey, 'stopped-clear']] })
      await putFence(p, { 'retired-generations': ['0'], 'current-generation': 'stopped-clear', 'clear-progress': marker })
      await p.close()
      const fresh = await page(c, 'pictures'); await pause(1200)
      assert.equal(await fresh.evaluate((key) => localStorage.getItem(key), preferencesKey), null, 'the favorites the Clear found are removed')
      if (typeof marker !== 'string') assert.equal(await fresh.evaluate((key) => localStorage.getItem(key), learningKey), newerProgress, 'progress saved after the Clear started stays')
      const other = await fresh.locator('[data-favorite-button]:not([data-favorite-button="guam-outline"])').first().getAttribute('data-favorite-button')
      await fresh.locator(`[data-favorite-button="${other}"]`).click(); await pause(200)
      assert.deepEqual(JSON.parse(await fresh.evaluate((key) => localStorage.getItem(key), preferencesKey)).favoriteIds, [other], 'the next favorite does not bring back the cleared one')
      await fresh.close()
    }
    return 'The tab that finishes a stopped Clear drops its live copy of the removed preferences.'
  })
  // --- #144 round 6: each of these fails on ea2f937. ---
  await test('B01 a second Delete keeps the tombstone of the first (R6-1, C5-1)', async (c) => {
    const a = await page(c); await draw(a); await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    const [saved] = await work(a)
    assert(saved.revision >= 2)
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    const fenceKey = `session:${generation}:${saved.sessionId}`
    // A tab whose view lags (WebKit) keeps reading the drawing as saved.
    const stale = await page(c); await stale.locator('.practice-ink > g > path').nth(1).waitFor({ state: 'attached' }); await pause(300)
    await freezeStorage(stale)
    const b = await page(c, 'pictures'); await pictures(b); await b.locator('.previous-work-card').first().waitFor()
    await pictures(a); await a.locator('.previous-work-card').first().waitFor(); await pause(400)
    // Both galleries confirm Delete of the drawing while another tab holds the lock.
    const blocker = await c.newPage(); await blocker.goto(`${url}/privacy.html`); await holdWorkLock(blocker)
    for (const p of [a, b]) {
      p.once('dialog', (dialog) => { void dialog.accept() })
      await button(p, 'Delete', p.locator('.previous-work-card').first())
      await waitForPendingWorkLocks(blocker, [p])
    }
    await blocker.evaluate(() => window.__releaseWorkLock())
    for (const p of [a, b]) await p.waitForFunction(() => document.querySelectorAll('.previous-work-card').length === 0)
    await pause(400)
    await observeDrawingWrites(stale)
    await draw(stale, .2); await settled(stale)
    assert.equal(await stale.evaluate(() => window.__drawingWrites), 0, 'the lagging tab does not save the deleted drawing back')
    assert.equal(await conflictShown(stale), true, 'the lagging tab shows the conflict')
    // Its own gallery load may settle the Delete first; drawing is then already off.
    assert((await ink(stale)).length >= 2, 'its strokes stay on screen')
    assert.deepEqual(await work(a), [])
    assert.deepEqual((await fenceEntries(a))[fenceKey], { deleted: true, revision: saved.revision, writeId: saved.writeId }, 'the tombstone still names the deleted version')
    return 'A Delete that finds the drawing already deleted leaves its tombstone alone.'
  })
  await test('B01 a second Delete leaves a tombstone without a revision alone (R6-1)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [{ sessionId }] = await work(a)
    const fenceKey = `session:${await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)}:${sessionId}`
    await pictures(a); await a.locator('.previous-work-card').first().waitFor(); await pause(400)
    // 74d4663 deleted it: no record, and a tombstone that covers every version. This
    // tab's gallery still lists the card.
    await a.evaluate((id) => localStorage.removeItem(`tracebuddy.previousWork.v1.session.${id}`), sessionId)
    await putFence(a, { [fenceKey]: { deleted: true } })
    a.once('dialog', (dialog) => { void dialog.accept() })
    await button(a, 'Delete', a.locator('.previous-work-card').first())
    await a.waitForFunction(() => document.querySelectorAll('.previous-work-card').length === 0)
    assert.deepEqual((await fenceEntries(a))[fenceKey], { deleted: true })
    return 'It already covers every version.'
  })
  await test('B01 a Delete from a lagging view records the newest version the fence knows (R6-1, A1)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c, 'pictures'); await pictures(b); await b.locator('.previous-work-card').first().waitFor(); await pause(400)
    await freezeStorage(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor(); await pause(300)
    const [saved] = await work(a)
    b.once('dialog', (dialog) => { void dialog.accept() })
    await button(b, 'Delete', b.locator('.previous-work-card').first())
    await a.locator('.practice-save-status.conflict').waitFor()
    const generation = await a.evaluate((key) => localStorage.getItem(key) ?? '0', generationKey)
    assert.deepEqual((await fenceEntries(a))[`session:${generation}:${saved.sessionId}`], { deleted: true, revision: saved.revision, writeId: saved.writeId })
    return 'The tombstone covers every save of this build, also one the deleting tab could not see (passes on ea2f937 too).'
  })
  await test('B01 a preference saved again while a Clear that then stops wipes photos stays (R6-2, C5-2)', async (c) => {
    const a = await page(c, 'home'); await pause(500)
    const values = { [preferencesKey]: favorites(['guam-outline']), [setupSeenKey]: '1' }
    const save = (p) => p.evaluate((entries) => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value) }, values)
    await save(a)
    // A page without the app: it never finishes the Clear itself.
    const other = await c.newPage(); await other.goto(`${url}/privacy.html`)
    a.on('dialog', (dialog) => { void dialog.accept() })
    await pictures(a); await gateImageWipe(a)
    await button(a, 'Clear local work')
    await a.waitForFunction(() => typeof window.__wipeHeld === 'function')
    assert.equal(await other.evaluate((key) => localStorage.getItem(key), setupSeenKey), null, 'the Clear removed the preferences')
    await save(other)
    await a.close() // before the Clear publishes its generation
    assert.notEqual((await fenceEntries(other))['clear-progress'], undefined, 'the Clear is still pending')
    const fresh = await page(c, 'home'); await pause(1000)
    assert.equal((await fenceEntries(fresh))['clear-progress'], undefined, 'the fresh tab finishes the Clear')
    assert.deepEqual(await fresh.evaluate((keys) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])), Object.keys(values)), values, 'the same values, saved after the Clear removed them, stay')
    return 'The removal is recorded with it, so finishing the Clear never removes preferences twice.'
  })
  await test('B01 finishing a stopped Clear resets the live tracing surface (R6-3)', async (c) => {
    const key = 'tracebuddy.modePreference.v1'
    const p = await page(c, 'home'); await pause(500)
    await button(p, 'Draw on screen')
    const value = await p.evaluate((name) => localStorage.getItem(name), key)
    assert.match(value, /screen/)
    await p.evaluate((name) => localStorage.setItem(name, 'stopped-clear'), generationKey)
    await putFence(p, { 'retired-generations': ['0'], 'current-generation': 'stopped-clear', 'clear-progress': { generation: 'stopped-clear', preferences: { [key]: value } } })
    await p.close()
    const fresh = await page(c, 'home'); await pause(1000)
    assert.equal(await fresh.evaluate((name) => localStorage.getItem(name), key), null, 'the saved surface is removed')
    const pressed = (name) => fresh.getByRole('button', { name, exact: true }).first().getAttribute('aria-pressed')
    assert.deepEqual([await pressed('Trace on paper'), await pressed('Draw on screen')], ['true', 'false'], 'the screen shows the default surface, as after a Clear')
    return 'The tab that finishes a stopped Clear drops its live surface choice too.'
  })
  await test('B01 the gallery drops drawings its own tab removes while finishing a Clear (R6-4)', async (c) => {
    const p = await page(c, 'home'); await pause(500)
    const retired = recordFixture('retired-drawing', 'Retired', '0'), kept = recordFixture('new-drawing', 'Saved after Clear', '0')
    const put = (records) => p.evaluate((all) => {
      for (const record of all) localStorage.setItem(`tracebuddy.previousWork.v1.session.${record.sessionId}`, JSON.stringify(record))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: all.map((record) => record.sessionId) }))
    }, records)
    await put([kept, retired])
    await p.reload(); await pictures(p); await p.locator('.previous-work-card').nth(1).waitFor(); await pause(500)
    // Another tab's Clear published its generation and stopped; this gallery still
    // lists the old drawing. No storage event reaches this tab.
    await put([{ ...kept, clearGeneration: 'stopped-clear' }, retired])
    await p.evaluate((key) => localStorage.setItem(key, 'stopped-clear'), generationKey)
    await putFence(p, { 'retired-generations': ['0'], 'current-generation': 'stopped-clear', 'clear-progress': 'stopped-clear' })
    // The next lock holder is this tab, deleting the other drawing.
    p.once('dialog', (dialog) => { void dialog.accept() })
    await button(p, 'Delete', p.locator('.previous-work-card').filter({ hasText: 'Saved after Clear' }))
    await p.waitForFunction(() => !localStorage.getItem('tracebuddy.previousWork.v1.session.retired-drawing'))
    await pause(800)
    assert.equal(await p.locator('.previous-work-card').count(), 0, 'the gallery no longer lists the removed drawing')
    return 'Removing leftovers of a stopped Clear refreshes this tab\u2019s own gallery.'
  })
  await test('B01 the gallery skips indexed drawings of another generation (R6-4)', async (c) => {
    const p = await page(c, 'home'); await pause(500)
    const left = recordFixture('left-over', 'Left over', 'before-clear'), kept = recordFixture('new-drawing', 'Saved after Clear', 'after-clear')
    await p.evaluate(({ records, key }) => {
      for (const record of records) localStorage.setItem(`tracebuddy.previousWork.v1.session.${record.sessionId}`, JSON.stringify(record))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: records.map((record) => record.sessionId) }))
      localStorage.setItem(key, 'after-clear')
    }, { records: [left, kept], key: generationKey })
    await p.reload(); await pictures(p); await p.locator('.previous-work-card').first().waitFor(); await pause(800)
    assert.deepEqual(await p.locator('.previous-work-card').evaluateAll((cards) => cards.map((card) => card.textContent.includes('Saved after Clear'))), [true], 'only the drawing of this generation is listed')
    return 'An index entry does not make a drawing from before Clear all current.'
  })
  // A tab whose view lags (WebKit) misses another tab's save, writes a pagehide journal
  // and stays open: its save is refused, and no gallery load recovers the journal while
  // the view lags. (Without the lag, the next gallery load in any tab recovers it first.)
  async function conflictWithJournal(c) {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(300)
    await freezeStorage(a)
    await draw(b, .2); await b.locator('.practice-save-status.saved').waitFor(); await b.close()
    await draw(a, .1, 100)
    await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    await a.locator('.practice-save-status.conflict').waitFor(); await pause(300)
    assert.equal((await journals(a)).length, 1, 'the refused save leaves the journal of the second stroke')
    return a
  }
  await test('B01 Save a copy removes the journal it covers (C5-3)', async (c) => {
    const a = await conflictWithJournal(c)
    const onScreen = await ink(a)
    // A copy that fails keeps the journal.
    await failFenceWrites(a)
    await button(a, 'Save a copy'); await a.locator('.practice-save-status.error').waitFor()
    assert.equal((await journals(a)).length, 1, 'a failed copy keeps the journal')
    await restoreFence(a)
    await button(a, 'Retry'); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await journals(a)).length, 0, 'the copy removes the journal it covers')
    await a.close()
    const fresh = await page(c, 'home'); await pause(1000)
    const sessions = await work(fresh)
    assert.equal(sessions.length, 2, 'the next load does not copy the same strokes again')
    assert.equal(sessions.filter((s) => JSON.stringify(s.strokes.map((stroke) => stroke.path)) === JSON.stringify(onScreen)).length, 1)
    return 'The journal goes when the copy commits, not before.'
  })
  await test('B01 a journal written after the copy\u2019s snapshot survives the copy (C5-3)', async (c) => {
    const a = await conflictWithJournal(c)
    await gateFence(a)
    await button(a, 'Save a copy')
    await a.waitForFunction(() => window.__fenceHeld.length > 0) // the copy (two strokes) is being written
    await draw(a, .3, 100)
    const expected = await ink(a)
    assert.equal(expected.length, 3)
    await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    const journaled = () => a.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)).map((key) => JSON.parse(localStorage.getItem(key)).session.strokes.length), pendingPrefix)
    assert.deepEqual(await journaled(), [3], 'pagehide journals the third stroke')
    // Let the copy finish; hold the save of the third stroke.
    const copies = async () => (await work(a)).filter((s) => s.title.endsWith(' copy'))
    for (let i = 0; i < 40 && !((await copies()).length && await a.evaluate(() => window.__fenceHeld.length)); i++) { if (!(await copies()).length) await a.evaluate(() => window.__releaseFence(false)); await pause(50) }
    await a.evaluate(() => window.__releaseFence(false)); await pause(400)
    assert.equal((await copies())[0].strokes.length, 2, 'only the copy has landed')
    assert.deepEqual(await journaled(), [3], 'the copy keeps the newer journal')
    await a.close()
    const reopened = await page(c); await reopened.locator('.practice-ink > g > path').nth(2).waitFor({ state: 'attached' }); await pause(300)
    assert.deepEqual(await ink(reopened), expected, 'the third stroke is recovered')
    assert.equal((await work(reopened)).length, 2, 'into the copy itself')
    return 'Only a journal the copy covers is removed (passes on ea2f937 too).'
  })
  await test('B01 an older build\u2019s Clear retires what the fence still holds (C5-5)', async (c) => {
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const [saved] = await work(a)
    // A save stopped after its fence step, so the fence holds its strokes. Then a tab
    // on cb41c2a cleared all: it sets a new generation and removes the records, and
    // never opens the fence.
    const cleared = `work-${Date.now().toString(36)}-abc123`
    const pending = JSON.stringify({ ...saved, revision: 5, writeId: 'stopped' })
    await a.goto(`${url}/privacy.html`)
    await a.evaluate(({ key, cleared }) => {
      for (const name of Object.keys(localStorage)) if (name.startsWith('tracebuddy.')) localStorage.removeItem(name)
      localStorage.setItem(key, cleared)
    }, { key: generationKey, cleared })
    await putFence(a, {
      [`session:0:${saved.sessionId}`]: { revision: 5, writeId: 'stopped', pending, image: null },
    })
    const fresh = await page(c); await fresh.locator('.practice-document').waitFor(); await pause(1000)
    const fence = await fenceEntries(fresh)
    assert.equal(JSON.stringify(fence).includes(saved.strokes[0].path), false, 'the cleared strokes are gone from the fence')
    assert.equal(Object.keys(fence).some((key) => key.startsWith('session:0:')), false)
    assert.deepEqual([fence['retired-generations'], fence['current-generation']], [['0'], cleared])
    assert.deepEqual(await work(fresh), [], 'nothing comes back')
    await draw(fresh); await fresh.locator('.practice-save-status.saved').waitFor()
    await fresh.reload(); await fresh.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' })
    await draw(fresh, .1); await fresh.locator('.practice-save-status.saved').waitFor()
    assert.deepEqual((await work(fresh)).map((s) => [s.clearGeneration, s.strokes.length]), [[cleared, 2]], 'drawing goes on in the new generation')
    return 'The next load of this build retires fence entries of generations older than the one localStorage names.'
  })
  await test('B01 a tab whose view lags behind an older build\u2019s Clear never retires the newer generation (C5-5)', async (c) => {
    const a = await page(c, 'home'); await pause(500)
    const before = `work-${(Date.now() - 60000).toString(36)}-abc123`, current = `work-${Date.now().toString(36)}-def456`
    const kept = { ...recordFixture('kept-drawing', 'Kept', current), writeId: 'kept' }
    await a.evaluate(({ key, current, kept }) => {
      localStorage.setItem(key, current)
      localStorage.setItem('tracebuddy.previousWork.v1.session.kept-drawing', JSON.stringify(kept))
      localStorage.setItem('tracebuddy.previousWork.v1.index', JSON.stringify({ version: 1, ids: ['kept-drawing'] }))
    }, { key: generationKey, current, kept })
    // The fence knows the newer generation only from a drawing saved in it.
    await putFence(a, { 'retired-generations': ['0'], [`session:${current}:kept-drawing`]: { revision: 1, writeId: 'kept', image: null } })
    // This tab still reads the generation before (WebKit's lag) on its whole load.
    const lagging = await c.newPage(); lagging.on('pageerror', (e) => errors.push(e.message))
    await lagging.addInitScript(({ key, before }) => {
      const getItem = Storage.prototype.getItem
      Storage.prototype.getItem = function (name) { return this === localStorage && name === key ? before : getItem.call(this, name) }
    }, { key: generationKey, before })
    await lagging.goto(`${url}/#pictures`); await pause(1000)
    const fence = await fenceEntries(a)
    assert.deepEqual([fence['retired-generations'], fence['current-generation']], [['0'], undefined])
    assert.deepEqual(fence[`session:${current}:kept-drawing`], { revision: 1, writeId: 'kept', image: null })
    assert.deepEqual((await work(a)).map((s) => s.sessionId), ['kept-drawing'])
    return 'Only a generation set later than another proves that one cleared (passes on ea2f937 too).'
  })
  // --- #144 round 7: each fails on 9e4521c except the one marked "guard". ---
  // The fence cannot drop this tab's clear-progress marker, and localStorage has no room
  // for `quotaKey`.
  async function failFinishClear(p, quotaKey = null) {
    await p.evaluate((full) => {
      const remove = IDBObjectStore.prototype.delete, set = Storage.prototype.setItem
      IDBObjectStore.prototype.delete = function (key) {
        if (this.transaction.db.name === 'tracebuddy-work-fence' && key === 'clear-progress') throw new DOMException('Simulated fence failure', 'UnknownError')
        return remove.call(this, key)
      }
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === full) throw new DOMException('Simulated full storage', 'QuotaExceededError')
        return set.call(this, key, value)
      }
    }, quotaKey)
  }
  const storedValues = (p, keys) => p.evaluate((names) => Object.fromEntries(names.map((key) => [key, localStorage.getItem(key)])), keys)
  const saveValues = (p, values) => p.evaluate((entries) => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value) }, values)
  for (const same of [true, false]) {
    await test(`B01 a tab with a stale view keeps ${same ? 'the same' : 'another'} preference saved after a Clear (R7-1)`, async (c) => {
      const before = { [preferencesKey]: favorites(['guam-outline']), [setupSeenKey]: '1', [learningKey]: JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: {} }) }
      const after = same ? before : { ...before, [preferencesKey]: favorites(['later-pick']), [learningKey]: JSON.stringify({ version: 1, completedLessonIds: [], stepByLessonId: {}, note: 'after' }) }
      const a = await page(c, 'home'); await pause(500)
      await saveValues(a, before)
      // B has the site open without the app, so it never finishes the Clear itself.
      const b = await c.newPage(); await b.goto(`${url}/privacy.html`)
      const old = await b.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])))
      const dialogs = []
      a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
      await pictures(a); await failFinishClear(a)
      await button(a, 'Clear local work'); await clearFinished(a)
      await expectDialog(dialogs, 'could not record that clearing finished')
      await a.close()
      assert.deepEqual(await storedValues(b, Object.keys(before)), Object.fromEntries(Object.keys(before).map((key) => [key, null])), 'the Clear removed them')
      await saveValues(b, after)
      // C reads all of localStorage as it was before the Clear, and sees only its own writes.
      const stale = await c.newPage(); stale.on('pageerror', (e) => errors.push(e.message))
      await stale.addInitScript((snapshot) => {
        const real = { getItem: Storage.prototype.getItem, setItem: Storage.prototype.setItem, removeItem: Storage.prototype.removeItem }
        const view = new Map(Object.entries(snapshot)), local = localStorage
        Storage.prototype.getItem = function (key) { return this === local ? view.get(key) ?? null : real.getItem.call(this, key) }
        Storage.prototype.setItem = function (key, value) { real.setItem.call(this, key, value); if (this === local) view.set(key, String(value)) }
        Storage.prototype.removeItem = function (key) { real.removeItem.call(this, key); if (this === local) view.delete(key) }
      }, old)
      await stale.goto(`${url}/#home`)
      for (let i = 0; i < 80 && (await fenceEntries(b))['clear-progress'] !== undefined; i++) await pause(100)
      assert.equal((await fenceEntries(b))['clear-progress'], undefined, 'the stale tab finished the Clear')
      assert.deepEqual(await storedValues(b, Object.keys(after)), after, 'the preferences saved after the Clear stay')
      return 'The fence, not localStorage, says the Clear already removed its preferences.'
    })
  }
  await test('B01 a full localStorage does not lose a preference saved again after a Clear (R7-1, C6-1)', async (c) => {
    const values = { [preferencesKey]: favorites(['guam-outline']), [setupSeenKey]: '1' }
    const a = await page(c, 'home'); await pause(500); await saveValues(a, values)
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await pictures(a); await failFinishClear(a, preferencesClearedKey)
    await button(a, 'Clear local work'); await clearFinished(a)
    await expectDialog(dialogs, 'could not record that clearing finished')
    assert.deepEqual(await storedValues(a, Object.keys(values)), { [preferencesKey]: null, [setupSeenKey]: null }, 'the Clear removed both')
    await saveValues(a, values); await a.close()
    const fresh = await page(c, 'home'); await pause(1000)
    assert.equal((await fenceEntries(fresh))['clear-progress'], undefined, 'the next lock holder finishes the Clear')
    assert.deepEqual(await storedValues(fresh, Object.keys(values)), values, 'the same values, saved after the Clear, stay')
    return 'No localStorage write is needed to protect them.'
  })
  await test('B01 a Clear whose fence step does not commit fails and leaves nothing to replay (R7-1)', async (c) => {
    const values = { [preferencesKey]: favorites(['guam-outline']), [setupSeenKey]: '1' }
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor(); await saveValues(a, values)
    const before = await fenceEntries(a)
    const dialogs = []
    a.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept() })
    await pictures(a); await a.locator('.previous-work-card').first().waitFor(); await pause(400)
    // The browser aborts the transaction that records the removal, after the removal.
    await a.evaluate((key) => {
      const put = IDBObjectStore.prototype.put, remove = Storage.prototype.removeItem
      let tx = null
      IDBObjectStore.prototype.put = function (value, name) { if (name === 'clear-progress') tx = this.transaction; return put.call(this, value, name) }
      Storage.prototype.removeItem = function (name) {
        remove.call(this, name)
        if (this === localStorage && name === key) try { tx?.abort() } catch { /* Committed already (9e4521c). */ }
      }
    }, setupSeenKey)
    await button(a, 'Clear local work'); await clearFinished(a)
    await expectDialog(dialogs, 'could not clear all local work')
    assert.deepEqual(await fenceEntries(a), before, 'the fence has no trace of the Clear')
    assert.equal((await work(a)).length, 1, 'the drawing stays')
    await saveValues(a, values); await a.close()
    const fresh = await page(c, 'home'); await pause(1000)
    assert.deepEqual(await storedValues(fresh, Object.keys(values)), values, 'the same values, saved after the failed Clear, stay')
    return 'The removal and its record commit together, or Clear is reported failed and no tab repeats it.'
  })
  await test('B01 a marker an earlier build left is claimed before its preferences go (R7-1, guard)', async (c) => {
    const value = favorites(['guam-outline'])
    for (const marker of ['stopped-clear', { generation: 'stopped-clear', preferences: { [preferencesKey]: value } }]) {
      const b = await c.newPage(); await b.goto(`${url}/privacy.html`)
      await page(c, 'home').then(async (p) => { await pause(800); await p.close() })
      await b.evaluate(() => localStorage.clear()); await saveValues(b, { [preferencesKey]: value, [generationKey]: 'stopped-clear' })
      await putFence(b, { 'retired-generations': ['0'], 'current-generation': 'stopped-clear', 'clear-progress': marker })
      // The first tab to finish it cannot remove the marker.
      const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message))
      await p.addInitScript(() => {
        const remove = IDBObjectStore.prototype.delete
        IDBObjectStore.prototype.delete = function (key) { if (key === 'clear-progress') throw new DOMException('Simulated fence failure', 'UnknownError'); return remove.call(this, key) }
      })
      await p.goto(`${url}/#home`)
      await b.waitForFunction((key) => localStorage.getItem(key) === null, preferencesKey); await pause(500); await p.close()
      await saveValues(b, { [preferencesKey]: value })
      const fresh = await page(c, 'home'); await pause(1000)
      assert.equal((await fenceEntries(b))['clear-progress'], undefined)
      assert.equal((await storedValues(b, [preferencesKey]))[preferencesKey], value, 'the same value saved after that stays')
      await fresh.close(); await b.close()
    }
    return 'Markers of 74d4663 and ea2f937 are still finished, and only once.'
  })
  await test('B01 Clear without IndexedDB leaves no key behind (R7-2)', async (c) => {
    const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message))
    await p.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }))
    await p.goto(`${url}/#home`); await pause(800)
    await saveValues(p, { [preferencesKey]: favorites(['guam-outline']) })
    p.on('dialog', (dialog) => { void dialog.accept() })
    await pictures(p); await button(p, 'Clear local work'); await clearFinished(p); await pause(300)
    const left = () => p.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('tracebuddy.')))
    assert.deepEqual(await left(), [generationKey], 'only the new generation is left')
    return 'Clear removes the preferences and writes nothing but its generation.'
  })
  await test('B01 a leftover preferences-cleared key is removed on load (R7-2)', async (c) => {
    const b = await c.newPage(); await b.goto(`${url}/privacy.html`)
    for (const indexedDb of [true, false]) {
      await saveValues(b, { [preferencesClearedKey]: 'work-left-over' })
      const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message))
      if (!indexedDb) await p.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true }))
      await p.goto(`${url}/#home`); await pause(1000)
      assert.equal((await storedValues(b, [preferencesClearedKey]))[preferencesClearedKey], null, `gone ${indexedDb ? 'with' : 'without'} IndexedDB`)
      await p.close()
    }
    return 'The key 9e4521c could leave is cleaned up.'
  })
  for (const [name, width, height] of [['390-portrait', 390, 844], ['390-landscape', 844, 390], ['1280-landscape', 1280, 800], ['1280-portrait', 800, 1280]]) {
    await test(`B01 conflict notice ${name} text200`, async (c) => {
      const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
      const b = await page(c); await b.setViewportSize({ width, height }); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' })
      await b.addStyleTag({ content: 'html{font-size:200% !important}' }); await pause(200)
      await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
      const status = b.locator('.practice-save-status.conflict')
      await status.filter({ hasText: conflictNotice }).waitFor()
      for (const name of ['Reload', 'Save a copy']) {
        const control = status.getByRole('button', { name, exact: true })
        await control.scrollIntoViewIfNeeded()
        assert.equal(await control.isVisible(), true, `${name} must be reachable`)
        const box = await control.boundingBox()
        assert(box.x >= 0 && box.x + box.width <= (await b.evaluate(() => document.documentElement.clientWidth)) + 1, `${name} must fit the width: ${JSON.stringify(box)}`)
      }
      await contain(b, '.practice-save-status.conflict button')
      assert.equal(await b.locator('.practice-save-status.conflict[role=status]').count(), 1, 'the notice is announced as a status')
      for (const edge of await status.locator('button').evaluateAll((buttons) => buttons.map((button) => { const style = getComputedStyle(button); return { width: parseFloat(style.borderTopWidth), border: style.borderTopColor, behind: getComputedStyle(button.closest('.practice-save-status')).backgroundColor } }))) {
        assert(edge.width >= 1 && contrast(edge.border, edge.behind) >= 3, `button edge needs 3:1 against the notice: ${JSON.stringify(edge)}`)
      }
      await shot(b, `B01-conflict-${name}`)
      await saveCopy(b)
      assert.equal(await b.evaluate(() => document.activeElement?.classList.contains('practice-save-status')), true, 'focus moves to the status, not the page')
      return 'Conflict notice, Reload and Save a copy are visible, at least 44px, and inside the viewport at 200% text.'
    })
  }
  await test('B02 immutable cleanup on Resume, reload, Copy and Fresh', async (c) => {
    const p = await page(c, 'pictures')
    await p.locator('.picker-alternates > summary').click()
    await p.locator('input[type=file]').setInputFiles(process.env.CHECK_PHOTO || new URL('./fixtures/cleanup-photo.svg', import.meta.url).pathname)
    await p.locator('.trace-screen').waitFor()
    if (await p.locator('.setup-coach-backdrop').isVisible()) await button(p, 'Close for now')
    await p.locator('.sheet-toggle').click()
    await p.locator('.cleanup-mode-grid button').filter({ hasText: 'Line art' }).click()
    await p.waitForFunction(() => document.querySelector('.cleanup-status')?.textContent.includes('Line-art cleanup applied'))
    await button(p, 'Practice on screen'); await draw(p)
    const before = await p.locator('.practice-guide-image').first().getAttribute('href')
    assert(before.startsWith('data:image/png'))
    const original = (await work(p))[0]
    await shot(p, 'B02-lineart')
    await pictures(p); await button(p, 'Resume', p.locator('.previous-work-card').first())
    await p.locator('.practice-document').waitFor(); await pause(400)
    assert.equal(await p.locator('.practice-guide-image').first().getAttribute('href'), before)
    await p.reload(); await p.locator('.practice-document').waitFor(); await pause(400)
    assert.equal(await p.locator('.practice-guide-image').first().getAttribute('href'), before)
    await pictures(p); await button(p, 'Copy', p.locator('.previous-work-card').first())
    await p.locator('.previous-work-card').nth(1).waitFor()
    await button(p, 'Fresh', p.locator('.previous-work-card').first())
    await p.locator('.practice-document').waitFor(); await draw(p)
    assert.equal(await p.locator('.practice-guide-image').first().getAttribute('href'), before)
    await p.locator('.practice-toolbar-more > summary').click(); await button(p, 'Camera', p.locator('.practice-toolbar-more'))
    if (await p.locator('.setup-coach-backdrop').isVisible()) await button(p, 'Close for now')
    await p.locator('.sheet-toggle').click()
    await p.locator('.cleanup-mode-grid button').filter({ hasText: 'Original' }).click(); await pause(350)
    await button(p, 'Practice on screen'); await draw(p)
    const newer = (await work(p)).find((s) => s.source.uploadedImage.imageId !== original.source.uploadedImage.imageId)
    assert(newer, 'Changing cleanup must fork the image record')
    await pictures(p)
    const titles = await p.locator('.previous-work-card').count(); assert(titles >= 3)
    await p.locator('.previous-work-card').filter({ has: p.getByRole('button', { name: 'Resume', exact: true }) }).last().getByRole('button', { name: 'Resume', exact: true }).click()
    await p.locator('.practice-document').waitFor(); await pause(350)
    assert.equal(await p.locator('.practice-guide-image').first().getAttribute('href'), before)
    await shot(p, 'B02-restored')
    return { guideLength: before.length, savedWorks: titles, immutableGuideId: original.source.uploadedImage.imageId }
  })
  await test('B06 Together survives navigation and saved-work resume', async (c) => {
    const p = await page(c, 'together')
    await p.locator('[data-family-activity-id="mirror-my-marks"]').click()
    await button(p, 'Practice together'); await draw(p)
    assert.equal((await work(p))[0].activityId, 'mirror-my-marks')
    await pictures(p)
    if (await p.locator('.nav-toggle').isVisible()) await button(p, 'Menu')
    await button(p, 'Together', p.locator('#main-nav'))
    await p.locator('.family-feature h2').filter({ hasText: 'Mirror My Marks' }).waitFor()
    await pictures(p); await button(p, 'Resume', p.locator('.previous-work-card').first())
    await p.locator('.practice-document').waitFor()
    await p.locator('.practice-toolbar-more > summary').click(); await button(p, 'Return to activity')
    await p.locator('.family-feature h2').filter({ hasText: 'Mirror My Marks' }).waitFor()
    await p.locator('[data-family-activity-id]').first().click()
    await pictures(p); await button(p, 'Fresh', p.locator('.previous-work-card').first())
    await p.locator('.practice-document').waitFor(); await p.locator('.practice-toolbar-more > summary').click(); await button(p, 'Return to activity')
    await p.locator('.family-feature h2').filter({ hasText: 'Mirror My Marks' }).waitFor()
    await button(p, 'Practice together'); await p.locator('.practice-document').waitFor(); await p.locator('.practice-toolbar-more > summary').click()
    await p.locator('.practice-toolbar-more input[type=file]').setInputFiles(new URL('./fixtures/cleanup-photo.svg', import.meta.url).pathname)
    await p.locator('.practice-header h1').filter({ hasText: 'cleanup-photo.svg' }).waitFor(); await draw(p)
    assert.equal((await work(p)).find((s) => s.source.kind === 'upload').activityId, undefined)
    assert.equal(await p.getByRole('button', { name: 'Return to activity', exact: true }).count(), 0)
    return 'Resume and Fresh restore activity selection; a replacement upload clears inherited activity context.'
  })
  for (const [name, width, height] of [['phone',390,844],['small-phone',360,740],['ipad-portrait',820,1180],['ipad-landscape',1180,820],['desktop',1440,900]]) {
    await test(`B03 B04 B07 ${name} text200 reduced`, async (c) => {
      const p = await page(c); await p.setViewportSize({ width, height }); await p.emulateMedia({ reducedMotion: 'reduce' })
      await draw(p); await p.addStyleTag({ content: 'html{font-size:200% !important}' }); await pause(200)
      if (width <= 600) {
        await contain(p, '.compact-child-tools > button')
        const boxes = await p.evaluate(() => ['.practice-canvas','.compact-child-tools'].map((s) => { const r=document.querySelector(s).getBoundingClientRect();return { y:r.y,bottom:r.bottom,height:r.height } }))
        assert(boxes[1].y >= boxes[0].bottom, 'Tools must not cover the drawing: ' + JSON.stringify(boxes)); assert(boxes[0].height >= 140); assert(boxes[0].y >= 0); assert(boxes[1].bottom <= height + 1, JSON.stringify(boxes))
        await button(p, 'Color', p.locator('.compact-child-tools')); await button(p, 'Pink', p.locator('dialog[open]'))
        await button(p, 'Brush', p.locator('.compact-child-tools')); await contain(p, '.child-tool-dialog[open] button'); await button(p, 'Paint', p.locator('dialog[open]')); await button(p, 'Back to drawing')
        const undo = p.locator('.compact-child-tools').getByRole('button', { name: 'Undo', exact: true }); await undo.tap()
        await pause(700); assert.equal((await work(p))[0].strokes.length, 0)
      }
      await shot(p, `${name}-text200-practice`)
      await pictures(p); await p.locator('.previous-work-section').scrollIntoViewIfNeeded()
      await contain(p, '.previous-work-actions button, .previous-work-summary button')
      assert.equal(await p.locator('.previous-work-section').evaluate((e) => e.scrollWidth <= e.clientWidth + 1), true)
      await shot(p, `${name}-text200-gallery`)
      await p.goto(`${url}/#camera`)
      if (await p.locator('.setup-coach-backdrop').isVisible()) await button(p, 'Close for now')
      await p.addStyleTag({ content: 'html{font-size:200% !important}' }); await pause()
      if (width > height) {
        const panel = await p.locator('.controls-panel').evaluate((e) => ({ scroll: e.scrollWidth, client: e.clientWidth }))
        assert(panel.scroll <= panel.client + 1, JSON.stringify(panel))
        await contain(p, '.controls-body button')
      }
      await shot(p, `${name}-text200-camera`)
      return 'Text bounds, >=44px controls and useful child canvas; no camera horizontal overflow.'
    })
  }
}
const selectedTests = tests.filter(({ id }) => !only || id.includes(only))
if (selectedTests.length === 0) throw new Error(`CHECK_ONLY=${JSON.stringify(only)} matches no test`)
const server = await ({ chromium, webkit }[engine]).launchServer({ headless: true, ...(engine === 'chromium' && process.env.CHECK_CHROME ? { executablePath: process.env.CHECK_CHROME } : {}) })
const pid = server.process().pid
const life = (action) => { browserLifecycle(action, pid) }
life('claim')
try {
  browser = await ({ chromium, webkit }[engine]).connect(server.wsEndpoint())
  if (output) mkdirSync(output, { recursive: true })
  for (const { id, run } of selectedTests) await runTest(id, run)
  assert.deepEqual(errors, [])
} finally {
  if (output) writeFileSync(`${output}/${engine}-round2.json`, JSON.stringify({ results, errors }, null, 2))
  await browser?.close(); await server.close(); life('release')
}
