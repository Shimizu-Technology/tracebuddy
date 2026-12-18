import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { browserLifecycle } from './browser-lifecycle.mjs'
import { chromium, webkit } from 'playwright'

// Reuses audit2/tools/{common,retests,cleanup-resume,extra,matrix}.mjs methods:
// isolated contexts, actual pointer input, saved-record reconciliation, text Ranges.
const engine = process.env.CHECK_ENGINE || 'chromium'
const output = process.env.CHECK_EVIDENCE
const url = process.env.CHECK_URL || 'http://127.0.0.1:4173'
const server = await ({ chromium, webkit }[engine]).launchServer({ headless: true, ...(engine === 'chromium' && process.env.CHECK_CHROME ? { executablePath: process.env.CHECK_CHROME } : {}) })
const pid = server.process().pid
const life = (action) => { browserLifecycle(action, pid) }
life('claim')
const browser = await ({ chromium, webkit }[engine]).connect(server.wsEndpoint())
const results = [], errors = []
if (output) mkdirSync(output, { recursive: true })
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
// CHECK_ONLY=<text> runs the tests whose id contains it. CHECK_REPEAT=<n> runs each
// selected test n times in fresh contexts, reports the pass count and fails if any run failed.
const only = process.env.CHECK_ONLY
const repeat = Math.max(1, Number(process.env.CHECK_REPEAT) || 1)
async function test(id, run) {
  if (only && !id.includes(only)) return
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
try {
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
    const editors = [a, b]
    await Promise.all(editors.map(observeDrawingWrites))
    // Hold the lock until both tabs have queued a write, so they contend back to back.
    await holdWorkLock(a)
    try {
      await Promise.all([draw(a, .1, 0), draw(b, .2, 0)])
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
    await freezeStorage(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    assert.equal((await work(a))[0].strokes.length, 2)
    await draw(b, .2); await settled(b)
    await thawStorage(b); await pause(300)
    const inks = [await ink(a), await ink(b)]
    const saved = (await work(a))[0].strokes.map((stroke) => stroke.path)
    const conflicts = [await conflictShown(a), await conflictShown(b)]
    assert(conflicts.some(Boolean), 'a stale overwrite must surface as a conflict in at least one tab')
    // A tab without a conflict notice must be showing exactly what is saved.
    inks.forEach((tabInk, i) => { if (!conflicts[i]) assert.deepEqual(tabInk, saved, `tab ${i ? 'B' : 'A'} silently differs from the saved drawing`) })
    for (const [i, p] of [a, b].entries()) if (conflicts[i]) await saveCopy(p)
    const histories = (await work(a)).map((s) => JSON.stringify(s.strokes.map((stroke) => stroke.path)))
    inks.forEach((tabInk) => assert(histories.includes(JSON.stringify(tabInk)), 'both tabs\u2019 strokes end up saved'))
    return { conflicts, saved: histories.length }
  })
  await test('B01 lagging fence still surfaces a same-revision overwrite', async (c) => {
    // The fence can lag localStorage (a tab closed between the two writes, or an older
    // build saved). Then a stale tab can still write revision N+1 over another tab's
    // N+1; the differing writeId must make that visible instead of silent.
    const a = await page(c); await draw(a); await a.locator('.practice-save-status.saved').waitFor()
    const b = await page(c); await b.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(200)
    await freezeStorage(b)
    await draw(a, .1); await a.locator('.practice-save-status.saved').waitFor()
    await a.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('tracebuddy-work-fence')
      open.onsuccess = () => {
        const db = open.result
        if (!db.objectStoreNames.contains('fence')) { db.close(); resolve(); return }
        const tx = db.transaction('fence', 'readwrite'); tx.objectStore('fence').clear()
        tx.oncomplete = () => { db.close(); resolve() }
      }
      open.onerror = () => resolve()
    }))
    await draw(b, .2); await settled(b)
    await thawStorage(b); await pause(300)
    const inks = [await ink(a), await ink(b)]
    const saved = (await work(a))[0].strokes.map((stroke) => stroke.path)
    const conflicts = [await conflictShown(a), await conflictShown(b)]
    assert(conflicts.some(Boolean), 'a same-revision overwrite must surface as a conflict')
    inks.forEach((tabInk, i) => { if (!conflicts[i]) assert.deepEqual(tabInk, saved, `tab ${i ? 'B' : 'A'} silently differs from the saved drawing`) })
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
    const blocker = await page(c, 'home'); await holdWorkLock(blocker)
    await draw(b, .2, 0); await waitForPendingWorkLocks(blocker, [b])
    await draw(a, .1, 0); await a.close({ runBeforeUnload: true })
    await blocker.waitForFunction(() => Object.keys(localStorage).filter((key) => key.startsWith('tracebuddy.work.pending.v1.')).length === 1)
    const journaled = await blocker.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith('tracebuddy.work.pending.v1.')))).session.strokes.map((stroke) => stroke.path))
    await blocker.evaluate(() => window.__releaseWorkLock())
    await b.locator('.practice-save-status.saved').waitFor()
    const bInk = await ink(b)
    const restored = await page(c); await restored.locator('.practice-ink > g > path').first().waitFor({ state: 'attached' }); await pause(300)
    const sessions = await work(restored)
    assert.deepEqual(sessions.find((s) => s.sessionId === original)?.strokes.map((stroke) => stroke.path), bInk, 'the other tab\u2019s save stands')
    const copy = sessions.find((s) => s.sessionId !== original)
    assert(copy, 'the journal whose base was overwritten is kept as a separate drawing')
    assert.deepEqual(copy.strokes.map((stroke) => stroke.path), journaled)
    assert.deepEqual(await ink(restored), journaled, 'reload reopens the recovered strokes')
    assert.equal(await restored.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('tracebuddy.work.pending.v1.')).length), 0)
    assert.equal(await conflictShown(b), false)
    return 'A journal whose base changed is recovered as a copy; the other tab\u2019s save is untouched.'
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
      await shot(b, `B01-conflict-${name}`)
      await saveCopy(b)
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
  assert.deepEqual(errors, [])
} finally {
  if (output) writeFileSync(`${output}/${engine}-round2.json`, JSON.stringify({ results, errors }, null, 2))
  await browser.close(); await server.close(); life('release')
}
