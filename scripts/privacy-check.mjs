import { approveWebTransfer } from './approve-web-transfer.mjs'
import assert from 'node:assert/strict'
import { preview } from 'vite'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { findChromeExecutable } from './browser-utils.mjs'
import { browserLifecycle } from './browser-lifecycle.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const staticOnly = process.argv.includes('--static')
const DUMMY_ANALYTICS_KEY = 'phc_dummy_regression_key_0000'

async function listFilesRecursive(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursive(fullPath))
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files
}

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Could not determine local server port')
  }
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function closeServer(server) {
  if (!server) return
  await new Promise((resolve) => server.close(() => resolve()))
}

function button(scope, name) {
  return scope.getByRole('button', { name, exact: true })
}

async function openGallery(page) {
  const menu = button(page, 'Menu')
  if (await menu.isVisible()) await menu.click()
  await button(page.locator('#main-nav'), 'My drawings').click()
  await page.locator('.drawings-screen').waitFor()
}

async function drawStroke(page) {
  const canvas = page.locator('.practice-document')
  await canvas.waitFor()
  const bounds = await canvas.boundingBox()
  if (!bounds) throw new Error('Practice canvas is unavailable')
  await page.mouse.move(bounds.x + bounds.width * 0.3, bounds.y + bounds.height * 0.4)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width * 0.65, bounds.y + bounds.height * 0.55, { steps: 6 })
  await page.mouse.up()
  const path = await canvas.locator('.practice-ink path').getAttribute('d')
  assert(path, 'The drawing has no ink')
  return path
}

async function reopenDrawing(page, expectedPath) {
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize), '32px')
  await button(page, 'Resume').click()
  const path = await page.locator('.practice-document .practice-ink path').getAttribute('d')
  assert(path === expectedPath, 'Reopened drawing did not preserve the stroke')
}

function isNonLocalOrTelemetryRequest(rawUrl, previewOrigin) {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return false
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return true
  }
  if (parsed.origin !== previewOrigin) return true
  return /posthog|telemetry|analytics|session.?replay|\/decide|\/flags/i.test(
    `${parsed.hostname}${parsed.pathname}${parsed.search}`,
  )
}

async function checkSourceAndNotices(failures) {
  const packageJson = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const allDeps = { ...packageJson.dependencies, ...packageJson.devDependencies }
  if ('posthog-js' in allDeps) {
    failures.push('package.json still declares posthog-js')
  }
  if (existsSync(path.join(rootDir, 'src/lib/analytics.ts'))) {
    failures.push('src/lib/analytics.ts still exists in the family build')
  }

  const privacyHtml = await fs.readFile(path.join(rootDir, 'public/privacy.html'), 'utf8')
  assert(
    privacyHtml.includes('no accounts, ads, analytics, or tracking'),
    'public/privacy.html is missing the no-analytics statement',
  )
  assert(
    privacyHtml.includes('does not use advertising identifiers or third-party analytics, advertising, or tracking tools'),
    'public/privacy.html is missing the children/family no-tracking statement',
  )

  const privacyDoc = await fs.readFile(path.join(rootDir, 'docs/PRIVACY.md'), 'utf8')
  assert(
    privacyDoc.includes('do not include accounts, a backend, analytics, ads, or cloud uploads'),
    'docs/PRIVACY.md is missing the no-analytics statement',
  )
  checkGuidanceClaims(failures, privacyDoc, await fs.readFile(path.join(rootDir, 'docs/FAMILY_CHECK_FIRST_USE.md'), 'utf8'))
  // The quarantine steps (#248, round 7): removing a postcard from the reef only moves it to Recently Deleted.
  const runbook = await fs.readFile(path.join(rootDir, 'docs/PAPER_PRIVACY_CHECK.md'), 'utf8')
  for (const [ok, message] of [
    [!/cleanup deletes the file|It doesn't go to Recently Deleted/.test(runbook), 'says removing a drawing’s postcard from the reef deletes its file'],
    [runbook.includes('The PNG is still on the device after this step.') && runbook.includes('**In Recently Deleted**, choose Remove postcard for good.')
      && runbook.includes('choose Remove leftover files;'), 'drops a step of removing a blocked postcard'],
    [runbook.includes('Rolling back to main also brings back main\'s startup folder delete'), 'omits main’s startup delete on rollback'],
  ]) if (!ok) failures.push(`docs/PAPER_PRIVACY_CHECK.md ${message}`)
}

/** Claims in the privacy guidance and the #112 kit that review found wrong once (#207). Keep them from coming back. */
function checkGuidanceClaims(failures, privacyDoc, kit) {
  const doc = [
    // Restore: a newer backup version can change the photos a drawing uses (drawingBackupModel.ts).
    [!/loses no photo|no photo would be lost/i.test(privacyDoc), 'promises a newer backup version never loses a photo'],
    [privacyDoc.includes('The newer version can change which photos the drawing uses'), 'no longer says a newer backup version can change its photos'],
    // A recorded clear is retried, and can stay on hold (localClear.ts).
    [privacyDoc.includes('tries to finish the clear') && privacyDoc.includes('the app stays on hold'), 'describes a recorded clear as always finishing'],
    // The paper gate checks the native pieces, not camera hardware (paperReviewNative.ts).
    [!privacyDoc.includes('supported camera') && privacyDoc.includes('native camera coordinator'), 'misdescribes what the paper review gate checks'],
    [privacyDoc.includes("the lesson is still at that drawing's step or at the first step"), 'drops the step condition for a lesson drawing coming back'],
    // Orphan photo cleanup after a restore is best effort (drawingBackup.ts, drawingImageFiles.ts).
    [privacyDoc.includes("tries to remove that photo's private file") && privacyDoc.includes('the file can stay on the device'), 'promises a restore always removes an unused photo file'],
    // A skipped restore skips only that drawing (drawingBackupModel.ts).
    [privacyDoc.includes('Other drawings in the backup can still restore'), 'implies one skipped drawing stops the whole restore'],
    [privacyDoc.includes('TraceBuddy stores a list of drawing IDs and creation times on this device.')
      && privacyDoc.includes('The reef now has two places for approved paper drawings.')
      && privacyDoc.includes('The camera frame and unapproved previews stay in native memory.')
      && privacyDoc.includes('The saved postcard has no camera metadata, GPS, embedded thumbnail or pixels from outside the crop.'),
      'misstates what the reef stores on the device'],
    [privacyDoc.includes('Each postcard is stored in its own PNG file.')
      && privacyDoc.includes('The reef record holds its ID and checksum.'), 'misstates what the postcard files and reef record hold'],
    [privacyDoc.includes('The grown-up checks the crop and separately confirms the exact postcard shown.')
      && privacyDoc.includes('Making or removing a postcard leaves the original in My drawings alone.'), 'omits the final approval or original photo protection'],
    [privacyDoc.includes('Clear all and Delete all erase the reef list, the old reef record, the postcards and their Recently Deleted copies, even when both reef flags are off.')
      && privacyDoc.includes('TraceBuddy drawing backups omit the reef list, postcards and their recovery copies.')
      && privacyDoc.includes('Approved postcards can be included in iCloud or computer backups of the device')
      && privacyDoc.includes('TraceBuddy builds from before reef postcards refuse the postcard reef record and leave it alone.')
      && privacyDoc.includes('Builds that already had postcards, including the build just before paper containment (#248), read it normally')
      && privacyDoc.includes('so any build used to roll back must carry it too.')
      && privacyDoc.includes('Rolling back to that build also brings back its cleanup at launch: if postcard files restored without the reef pointer are still on the device, its first launch deletes them.'), 'misstates postcard clear, backups or rollback'],
    [privacyDoc.includes('A grown-up can still remove each one with a hold and the grown-up question')
      && privacyDoc.includes('A build can also quarantine postcard versions it knows to be defective.')
      && privacyDoc.includes('so it applies from the first launch, including offline and after a device restore')
      && privacyDoc.includes('A grown-up can still remove that postcard for good from Recently Deleted')
      && privacyDoc.includes('If the deletion fails or the app is closed first, nothing retries on its own: the file stays, and Recently Deleted lists it as a leftover picture.')
      && privacyDoc.includes('Remove leftover files deletes exactly the items it listed, folders included, and nothing if the folder changed since.')
      && privacyDoc.includes('It is offered only when every reef record can be read, and only for names TraceBuddy recognises as its own.')
      && privacyDoc.includes('Opening the reef or Recently Deleted, and launch, don\'t write the reef record either')
      && privacyDoc.includes('Each save stages under names of its own and never removes or replaces what another save left.')
      && privacyDoc.includes('A postcard whose drawing is no longer on the device, or can\'t be opened, is listed there the same way.')
      && privacyDoc.includes('Builds with the reef turned off, as production builds are, still list every stored postcard in Recently Deleted')
      && privacyDoc.includes('Grown-ups still says stored postcards can be included in iCloud or computer backups. That note follows the files on the device: it shows whenever any reef file other than a readable reef record is there')
      && privacyDoc.includes('they don\'t reappear in the reef, and TraceBuddy doesn\'t delete them on its own')
      && privacyDoc.includes('If the restored reef record is from a newer TraceBuddy or can\'t be read, the files are kept instead')
      && privacyDoc.includes('Removing such a postcard from the reef clears that drawing’s reef place and moves the postcard to Recently Deleted')
      && privacyDoc.includes('If the drawing is removed for good, its postcard stays in Recently Deleted until a grown-up removes it.'),
      'misstates postcard removal with paper or the reef off, or the quarantine (#248)'],
    [privacyDoc.includes('Replacing or removing one moves it to Recently Deleted.')
      && privacyDoc.includes('keeps any displaced standalone postcard in Recently Deleted.')
      && privacyDoc.includes('is also replaced only when a grown-up approves it, and that postcard goes to Recently Deleted too.'), 'omits visible postcard recovery'],
    [privacyDoc.includes('Apart from a failed save removing its own uncommitted files, TraceBuddy never deletes a reef file on its own: a launch, a visit to the reef or Recently Deleted, or a retry deletes nothing. The one exception is a Clear all a grown-up already confirmed: if the app closed before it finished, the next launch finishes it (see above). Only three grown-up actions delete reef files')
      // Round 10 (#248): a failed native save can unlink the picture it just moved into place; the text says so, no more.
      && privacyDoc.includes('A save that fails removes only what it created itself: its staging, and a new postcard picture it had just moved into place before the reef record that would name it was committed.')
      && privacyDoc.includes('the record is read back before it replaces the reef file, and again before TraceBuddy relies on it')
      && privacyDoc.includes('With VoiceOver, activating the button asks the grown-up question directly; the question is the check.')
      && privacyDoc.includes('a record that wouldn\'t read back is refused with nothing written, so no save can lock the next one')
      && privacyDoc.includes('A postcard is listed and can be removed whichever of its files are still there, even none.')
      && privacyDoc.includes('Paper review says when a paper save is blocked.')
      && privacyDoc.includes('A quick second tap on a reef button does nothing.')
      && privacyDoc.includes('Clear local work removes the same local work, the reef included, and takes the same grown-up check first: a hold, then the grown-up question, then its own confirmation.')
      && !privacyDoc.includes('whose pictures are there go to Recently Deleted')
      && !privacyDoc.includes('not at launch, on a visit')
      && privacyDoc.includes('No save names fewer postcards than the reef records already name')
      && privacyDoc.includes('It reports success only once no reef record names the postcard.')
      && privacyDoc.includes('Recently Deleted lists each postcard the restored reef file names, in every build')
      && privacyDoc.includes('a drawing that couldn\'t join the reef is never sent again unless the child chooses Send again')
      && privacyDoc.includes('A control to remove or restore a postcard is shown only when that change can be saved')
      && !/next launch removes|first launch is designed to delete|retries at the next launch/.test(privacyDoc),
      'misstates who can delete a postcard (#248)'],
    [privacyDoc.includes('It also removes any legacy copy of the drawing’s marks from the reef.')
      && privacyDoc.includes('The drawing is gone from the reef when it is gone from My drawings.'), 'omits the effect of permanent drawing removal on the reef'],
    [privacyDoc.includes('A drawing that is in Recently Deleted stays offscreen. Restoring it brings it back if it is still on the list.')
      && privacyDoc.includes('A legacy copy can stay in its place, even while its drawing is in Recently Deleted.')
      && privacyDoc.includes('Remove for good, Clear all, or using that place for paper removes the legacy copy.'), 'misstates when deleted drawings appear or when legacy copies are removed'],
    // Photo-only Start over is a 2.0 case; 1.x disables Clear drawing there (App.tsx).
    [privacyDoc.includes('In the 2.0 interface, Start over on a page that only has a chosen photo'), 'puts photo-only Start over under both native interfaces'],
    // Pending restore receipt persistence (#185): counts and fixed status messages only, cleared on close, replacement or Clear all.
    [privacyDoc.includes('After a restore, the native app keeps a short summary of the result (counts and fixed status messages, no drawing names or photos) until a grown-up closes it, starts another backup or restore, or uses Clear all.'), 'omits or misstates the persisted restore summary'],
  ]
  for (const [ok, message] of doc) if (!ok) failures.push(`docs/PRIVACY.md ${message}`)
  const kitClaims = [
    [kit.includes('the reef stays on the device. It can hold screen drawings and, if the paper trial is enabled, postcards a grown-up approved. Clear all removes the reef and its Recently Deleted postcards.'),
      'misstates what the reef stores or what Clear all removes'],
    [kit.includes('Ask for each recorded drawing in turn') && kit.includes('R2 passes only if every recorded drawing was found'), 'R2 checks only one play-time drawing'],
    [kit.includes('If any checked drawing was not found, R2 fails, even if others were not checked'), 'an observed R2 failure can be recorded as not run'],
    [/\*\*unverified\*\*:[^\n]*"blocked"/.test(kit), 'a blocked observation no longer leaves an item unverified'],
    [kit.includes('Start over on a page with only a chosen photo and nothing drawn keeps the photo on the page'), 'the recovery check no longer allows photo-only Start over'],
    [kit.includes('Device backup (iCloud Backup, Google One backup) was off for the whole study. If it was on at any point, confirm separately')
      && kit.includes('Photo sync (iCloud Photos, Google Photos) was off for the whole study. If it was on at any point, confirm separately'),
      'clean-up no longer confirms device backup and photo sync separately'],
  ]
  for (const [ok, message] of kitClaims) if (!ok) failures.push(`docs/FAMILY_CHECK_FIRST_USE.md: ${message}`)
}

async function checkBuiltBundle(failures, bundleDir, env = process.env) {
  const builtFiles = await listFilesRecursive(bundleDir)
  const patterns = [
    { label: 'PostHog cloud host', pattern: /posthog\.com/i },
    { label: 'PostHog SDK reference', pattern: /posthog-js|posthog\.init|__posthog/i },
    { label: 'session recording config', pattern: /disable_session_recording|session_recording/i },
  ]
  for (const filePath of builtFiles) {
    if (!/\.(html|js|mjs|css)$/i.test(filePath)) continue
    const content = await fs.readFile(filePath, 'utf8')
    const relPath = path.relative(bundleDir, filePath)
    // Keep configured values out of diagnostics. The static check may run with real build settings.
    for (const name of ['VITE_PUBLIC_POSTHOG_KEY', 'VITE_PUBLIC_POSTHOG_HOST']) {
      const value = env[name] || (name === 'VITE_PUBLIC_POSTHOG_KEY' ? DUMMY_ANALYTICS_KEY : undefined)
      if (value && content.includes(value)) failures.push(`Built asset ${relPath} contains ${name}`)
    }
    for (const { label, pattern } of patterns) {
      if (pattern.test(content)) {
        failures.push(`Built asset ${relPath} contains ${label}`)
      }
    }
  }
}

async function exerciseDrawingSession(page, origin, stopPreview) {
  const context = page.context()
  // Mobile 390x844: home, service worker cache, privacy notice, draw, save, reload & reopen
  await page.goto(origin)
  await page.locator('.hero-screen').waitFor()
  const heroText = await page.evaluate(() => document.body.innerText)
  assert(!/sign in|log in|cookie consent|accept cookies/i.test(heroText), 'Home screen unexpectedly prompted for sign-in or cookie consent')

  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))

  await page.goto(`${origin}/privacy.html`)
  const privacyNoticeText = await page.evaluate(() => document.body.innerText)
  assert(
    privacyNoticeText.includes('no accounts, ads, analytics, or tracking'),
    'Served /privacy.html did not show the no-analytics family notice',
  )

  await page.goto(origin)
  await button(page, 'Practice on screen').click()
  const stroke = await drawStroke(page)
  await page.setViewportSize({ width: 844, height: 390 })
  await openGallery(page)
  await page.reload()
  await page.locator('.drawings-screen').waitFor()
  await reopenDrawing(page, stroke)

  // Desktop activities and worksheet generation
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(origin)
  await button(page, 'Play together').click()
  await page.click('[data-family-activity-id="guam-memory-map"]')
  const activityTitle = await page.$eval('.family-feature h2', (node) => node.textContent?.trim())
  assert(activityTitle === 'Guam Memory Map', `Unexpected activity title: ${activityTitle}`)

  await page.evaluate(() => {
    window.__traceBuddyPrintedHtml = ''
    window.open = () => ({
      opener: null,
      document: {
        open() {},
        write(html) { window.__traceBuddyPrintedHtml += String(html) },
        close() {},
      },
    })
  })
  await page.setViewportSize({ width: 800, height: 1280 })
  await button(page, 'Print worksheet').click()
  await approveWebTransfer(page, 'Open printable worksheet')
  const printedHtml = await page.evaluate(() => window.__traceBuddyPrintedHtml)
  assert(
    printedHtml.includes('Guam Memory Map') && printedHtml.includes('TRACEBUDDY WORKSHEET'),
    'Printable worksheet output did not include the selected family activity',
  )

  // Offline reopen after initial caching at 390x844
  await page.setViewportSize({ width: 390, height: 844 })
  // Flush pagehide with both listeners active, then remove the network fallback.
  await page.goto('about:blank', { waitUntil: 'networkidle' })
  await stopPreview()
  await context.setOffline(true)
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await page.locator('.hero-screen').waitFor()
  await openGallery(page)
  await reopenDrawing(page, stroke)
  await page.goto('about:blank')
}

// Chromium can detach a page before Playwright sees a pagehide beacon. Inspect the
// browser's network log after shutdown, restricting it to requests from this app.
async function checkNetworkLog(file, origin, recordRequest) {
  const { constants, events } = JSON.parse(await fs.readFile(file, 'utf8'))
  const start = constants.logEventTypes.URL_REQUEST_START_JOB
  const requests = events.filter(({ type, params }) => type === start && params?.initiator === origin)
  assert(requests.length > 0, 'Chromium network log did not capture requests from the preview')
  for (const { params } of requests) recordRequest(params.method, params.url)
}

async function checkBrowser(failures) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tracebuddy-privacy-build-'))
  const tempBuildDir = path.join(tempDir, 'dist')
  const networkLog = path.join(tempDir, 'network.json')
  const trapRequests = []
  const forbiddenRequests = new Set()
  const pageErrors = []
  let trapServer
  let previewServer
  let browserServer
  async function stopBrowser() {
    if (!browserServer) return
    const server = browserServer
    browserServer = undefined
    await server.close()
    browserLifecycle('release', server.process().pid)
  }

  try {
    // Only use a local receiver for the configured analytics host.
    const trap = await startServer((req, res) => {
      trapRequests.push({ method: req.method, url: req.url })
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      })
      res.end()
    })
    trapServer = trap.server

    // Build production bundle with a dummy analytics key and the local trap host
    const viteBin = path.join(rootDir, 'node_modules/.bin/vite')
    const env = {
      ...process.env,
      VITE_PUBLIC_POSTHOG_KEY: DUMMY_ANALYTICS_KEY,
      VITE_PUBLIC_POSTHOG_HOST: trap.origin,
      VITE_ENABLE_ANALYTICS_IN_DEV: 'true',
    }
    execFileSync(viteBin, ['build', '--outDir', tempBuildDir, '--emptyOutDir'], {
      cwd: rootDir, stdio: 'pipe', env,
    })
    await checkBuiltBundle(failures, tempBuildDir, env)

    function recordRequest(method, url) {
      if (isNonLocalOrTelemetryRequest(url, origin)) {
        forbiddenRequests.add(method + ' ' + url)
      }
    }

    // Serve the same temporary build we scanned.
    previewServer = await preview({
      configFile: false,
      build: { outDir: tempBuildDir },
      preview: { host: '127.0.0.1', port: 0, strictPort: true },
    })
    const origin = new URL(previewServer.resolvedUrls.local[0]).origin
    // Chromium can detach the page before reporting a final sendBeacon request.
    previewServer.httpServer.prependListener('request', (req) => {
      recordRequest(req.method, new URL(req.url, origin).href)
    })

    // Observe the whole Chromium context, including requests initiated by the service worker.
    browserServer = await chromium.launchServer({
      executablePath: findChromeExecutable(),
      headless: true,
      args: [`--log-net-log=${networkLog}`],
    })
    browserLifecycle('claim', browserServer.process().pid)
    const browser = await chromium.connect(browserServer.wsEndpoint())
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
    context.setDefaultTimeout(8_000)
    context.on('request', (request) => recordRequest(request.method(), request.url()))
    context.on('page', (page) => {
      page.on('websocket', (socket) => recordRequest('WebSocket', socket.url()))
    })
    await context.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('font-size', '200%', 'important')
      }, { once: true })
    })
    const page = await context.newPage()
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.location().url + ' ' + message.text())
    })

    await exerciseDrawingSession(page, origin, async () => {
      await previewServer.close()
      previewServer = undefined
    })
    await context.close()
    await browser.close()
    await stopBrowser()
    await checkNetworkLog(networkLog, origin, recordRequest)

    if (trapRequests.length > 0) {
      failures.push(`Local telemetry trap received ${trapRequests.length} request(s): ${JSON.stringify(trapRequests)}`)
    }
    if (forbiddenRequests.size > 0) {
      failures.push(`Observed forbidden/external request(s): ${[...forbiddenRequests].join(' | ')}`)
    }
    if (pageErrors.length > 0) {
      failures.push(`Browser journey emitted page errors: ${pageErrors.join(' | ')}`)
    }
  } finally {
    try {
      await Promise.all([stopBrowser(), previewServer?.close(), closeServer(trapServer)])
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  }
}

const failures = []
await checkSourceAndNotices(failures)
if (staticOnly) {
  const distDir = path.join(rootDir, 'dist')
  assert(existsSync(path.join(distDir, 'index.html')), 'Run npm run build before check:privacy-static')
  await checkBuiltBundle(failures, distDir)
} else {
  await checkBrowser(failures)
}

if (failures.length > 0) {
  throw new Error(`Privacy regression check failed:\n- ${failures.join('\n- ')}`)
}
console.log(staticOnly
  ? 'Static web privacy checks passed for dependencies, source, notices and built assets.'
  : 'Web privacy checks passed. No telemetry or external requests observed while drawing, reopening, generating a worksheet and reopening offline.')
