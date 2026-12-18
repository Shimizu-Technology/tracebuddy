import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  launchBrowser,
  clickByText,
  closeBrowser,
  findChromeExecutable,
  waitForSelector,
} from './browser-utils.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const staticOnly = process.argv.includes('--static')
const DUMMY_ANALYTICS_KEY = 'phc_dummy_regression_key_0000'
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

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

async function drawStroke(page) {
  const canvas = await page.$('.practice-canvas')
  const bounds = await canvas?.boundingBox()
  if (!bounds) throw new Error('Practice canvas is unavailable')
  await page.mouse.move(bounds.x + 60, bounds.y + 80)
  await page.mouse.down()
  await page.mouse.move(bounds.x + 170, bounds.y + 150, { steps: 6 })
  await page.mouse.up()
}

function isForbiddenTelemetryUrl(rawUrl, previewOrigin, trapOrigin) {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return false
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return true
  }
  if (parsed.origin === trapOrigin) return true
  if (parsed.origin !== previewOrigin) return true
  return /posthog|telemetry|analytics|session.?replay|\/decide|\/flags/i.test(
    `${parsed.hostname}${parsed.pathname}${parsed.search}`,
  )
}

const failures = []
const trapRequests = []
const forbiddenRequests = []
const pageErrors = []

const tempBuildDir = staticOnly
  ? null
  : await fs.mkdtemp(path.join(os.tmpdir(), 'tracebuddy-privacy-build-'))
let trapServer = null
let previewServer = null
let browser = null

try {
  // 1. Static dependency, source, and privacy notice checks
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

  const checkBuiltBundle = async (bundleDir, extraPatterns = []) => {
    const builtFiles = await listFilesRecursive(bundleDir)
    const patterns = [
      ...extraPatterns,
      { label: 'PostHog cloud host', pattern: /posthog\.com/i },
      { label: 'PostHog SDK reference', pattern: /posthog-js|posthog\.init|__posthog/i },
      { label: 'session recording config', pattern: /disable_session_recording|session_recording/i },
    ]
    for (const filePath of builtFiles) {
      if (!/\.(html|js|mjs|css)$/i.test(filePath)) continue
      const content = await fs.readFile(filePath, 'utf8')
      const relPath = path.relative(bundleDir, filePath)
      for (const { label, pattern } of patterns) {
        if (pattern.test(content)) {
          failures.push(`Built asset ${relPath} contains ${label}`)
        }
      }
    }
  }

  if (staticOnly) {
    const distDir = path.join(rootDir, 'dist')
    if (existsSync(distDir)) {
      await checkBuiltBundle(distDir)
    }
    if (failures.length > 0) {
      throw new Error(`Static privacy check failed:\n- ${failures.join('\n- ')}`)
    }
    console.log('Static privacy check passed: no analytics dependency, entry point, or bundle telemetry references found, and privacy notices match the family build.')
    process.exit(0)
  }

  // 2. Start local telemetry trap server (safe local destination)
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

  // 3. Build production bundle with a dummy analytics key and the local trap host
  const viteBin = path.join(rootDir, 'node_modules/.bin/vite')
  execFileSync(viteBin, ['build', '--outDir', tempBuildDir, '--emptyOutDir'], {
    cwd: rootDir,
    stdio: 'pipe',
    env: {
      ...process.env,
      VITE_PUBLIC_POSTHOG_KEY: DUMMY_ANALYTICS_KEY,
      VITE_PUBLIC_POSTHOG_HOST: trap.origin,
      VITE_ENABLE_ANALYTICS_IN_DEV: 'true',
    },
  })

  // 4. Inspect built bundle for any embedded telemetry key, host, or PostHog code
  await checkBuiltBundle(tempBuildDir, [
    { label: 'dummy analytics key', pattern: new RegExp(DUMMY_ANALYTICS_KEY) },
    { label: 'trap telemetry host', pattern: new RegExp(trap.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) },
  ])

  // 5. Serve built bundle locally
  const preview = await startServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const safePath = path.normalize(requestUrl.pathname).replace(/^(\.\.(\/|\\|$))+/, '')
    let filePath = path.join(tempBuildDir, safePath === '/' ? 'index.html' : safePath)
    if (!existsSync(filePath) || (await fs.stat(filePath)).isDirectory()) {
      filePath = path.join(tempBuildDir, 'index.html')
    }
    const ext = path.extname(filePath).toLowerCase()
    const body = await fs.readFile(filePath)
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' })
    res.end(body)
  })
  previewServer = preview.server

  // 6. Exercise affected web family journey in Chromium and inspect every outgoing request
  browser = await launchBrowser({
    executablePath: findChromeExecutable(),
    headless: true,
    args: ['--no-sandbox'],
  })
  const page = await browser.newPage()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(`console: ${message.text()}`)
  })
  page.on('request', (request) => {
    const requestUrl = request.url()
    if (isForbiddenTelemetryUrl(requestUrl, preview.origin, trap.origin)) {
      forbiddenRequests.push(`${request.method()} ${requestUrl}`)
    }
  })

  // Mobile 390x844: home, service worker cache, privacy notice, draw, save, reload & reopen
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.goto(preview.origin, { waitUntil: 'networkidle0' })
  await waitForSelector(page, '.hero-screen')
  const heroText = await page.evaluate(() => document.body.innerText)
  assert(!/sign in|log in|cookie consent|accept cookies/i.test(heroText), 'Home screen unexpectedly prompted for sign-in or cookie consent')

  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise((resolveController) => navigator.serviceWorker.addEventListener('controllerchange', resolveController, { once: true })),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Service worker did not take control')), 8_000)),
      ])
    }
  })

  await page.goto(`${preview.origin}/privacy.html`, { waitUntil: 'networkidle0' })
  const privacyNoticeText = await page.evaluate(() => document.body.innerText)
  assert(
    privacyNoticeText.includes('no accounts, ads, analytics, or tracking'),
    'Served /privacy.html did not show the no-analytics family notice',
  )

  await page.goto(preview.origin, { waitUntil: 'networkidle0' })
  await waitForSelector(page, '.hero-screen')
  await clickByText(page, 'Practice on screen')
  await waitForSelector(page, '.practice-screen')
  await drawStroke(page)
  await clickByText(page, 'My drawings', 'nav button')
  await waitForSelector(page, '.drawings-screen')
  const savedCardMeta = await page.evaluate(() => document.querySelector('.previous-work-card small')?.textContent ?? '')
  assert(savedCardMeta.includes('1 strokes'), `Saved drawing metadata missing stroke count: ${savedCardMeta}`)

  await page.reload({ waitUntil: 'networkidle0' })
  await clickByText(page, 'My drawings', 'nav button')
  await waitForSelector(page, '.drawings-screen')
  await clickByText(page, 'Resume')
  await waitForSelector(page, '.practice-screen')

  // Desktop 1280x800: activities and printable worksheet without telemetry
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 })
  await page.goto(preview.origin, { waitUntil: 'networkidle0' })
  await waitForSelector(page, '.hero-screen')
  await clickByText(page, 'Play together')
  await waitForSelector(page, '.family-screen')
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
  await clickByText(page, 'Print worksheet')
  const printedHtml = await page.evaluate(() => window.__traceBuddyPrintedHtml)
  assert(
    printedHtml.includes('Guam Memory Map') && printedHtml.includes('TRACEBUDDY WORKSHEET'),
    'Printable worksheet output did not include the selected family activity',
  )

  // Offline reopen after initial caching at 390x844
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.setOfflineMode(true)
  await page.goto(preview.origin, { waitUntil: 'domcontentloaded', timeout: 10_000 })
  await waitForSelector(page, '.hero-screen')
  await clickByText(page, 'My drawings', 'nav button')
  await waitForSelector(page, '.drawings-screen')
  await clickByText(page, 'Resume')
  await waitForSelector(page, '.practice-screen')
  await page.setOfflineMode(false)

  // Give any deferred beacons a short window to flush if present
  await new Promise((resolve) => setTimeout(resolve, 400))

  if (trapRequests.length > 0) {
    failures.push(`Local telemetry trap received ${trapRequests.length} request(s): ${JSON.stringify(trapRequests)}`)
  }
  if (forbiddenRequests.length > 0) {
    failures.push(`Observed forbidden/external request(s): ${forbiddenRequests.join(' | ')}`)
  }
  if (pageErrors.length > 0) {
    failures.push(`Browser journey emitted page errors: ${pageErrors.join(' | ')}`)
  }

  if (failures.length > 0) {
    throw new Error(`Privacy regression check failed:\n- ${failures.join('\n- ')}`)
  }

  console.log('Privacy check passed: production build with configured dummy analytics key emitted zero telemetry/external requests across home, privacy notice, drawing, saving, reopening, family activities, worksheet printing, and offline reopening.')
} finally {
  if (browser) await closeBrowser(browser)
  await closeServer(previewServer)
  await closeServer(trapServer)
  if (tempBuildDir) await fs.rm(tempBuildDir, { recursive: true, force: true })
}
