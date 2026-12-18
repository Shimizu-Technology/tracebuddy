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
  await button(page, 'Resume').click()
  const path = await page.locator('.practice-document .practice-ink path').getAttribute('d')
  assert(path === expectedPath, 'Reopened drawing did not preserve the stroke')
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
const forbiddenRequests = new Set()
const pageErrors = []

const tempBuildDir = staticOnly
  ? null
  : await fs.mkdtemp(path.join(os.tmpdir(), 'tracebuddy-privacy-build-'))
let trapServer = null
let previewServer = null
let browserServer = null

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
    assert(existsSync(path.join(distDir, 'index.html')), 'Run npm run build before check:privacy-static')
    await checkBuiltBundle(distDir)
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

  function recordRequest(method, url) {
    if (isForbiddenTelemetryUrl(url, preview.origin, trap.origin)) {
      forbiddenRequests.add(method + ' ' + url)
    }
  }

  // 5. Serve built bundle locally
  const preview = await startServer(async (req, res) => {
    // Chromium can detach the page before reporting a final sendBeacon request.
    const requestUrl = new URL(req.url || '/', preview.origin)
    recordRequest(req.method, requestUrl.href)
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

  // Observe the whole Chromium context, including requests initiated by the service worker.
  browserServer = await chromium.launchServer({ executablePath: findChromeExecutable(), headless: true })
  browserLifecycle('claim', browserServer.process().pid)
  const browser = await chromium.connect(browserServer.wsEndpoint())
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
  context.setDefaultTimeout(8_000)
  context.on('request', (request) => recordRequest(request.method(), request.url()))
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push('console: ' + message.text())
  })

  // Mobile 390x844: home, service worker cache, privacy notice, draw, save, reload & reopen
  await page.goto(preview.origin)
  await page.locator('.hero-screen').waitFor()
  const heroText = await page.evaluate(() => document.body.innerText)
  assert(!/sign in|log in|cookie consent|accept cookies/i.test(heroText), 'Home screen unexpectedly prompted for sign-in or cookie consent')

  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))

  await page.goto(`${preview.origin}/privacy.html`)
  const privacyNoticeText = await page.evaluate(() => document.body.innerText)
  assert(
    privacyNoticeText.includes('no accounts, ads, analytics, or tracking'),
    'Served /privacy.html did not show the no-analytics family notice',
  )

  await page.goto(preview.origin)
  await page.addStyleTag({ content: 'html { font-size: 200% !important }' })
  await button(page, 'Practice on screen').click()
  const stroke = await drawStroke(page)
  await page.setViewportSize({ width: 844, height: 390 })
  await openGallery(page)
  await page.reload()
  await page.locator('.drawings-screen').waitFor()
  await reopenDrawing(page, stroke)

  // Desktop activities and worksheet generation
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(preview.origin)
  await page.addStyleTag({ content: 'html { font-size: 200% !important }' })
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
  const printedHtml = await page.evaluate(() => window.__traceBuddyPrintedHtml)
  assert(
    printedHtml.includes('Guam Memory Map') && printedHtml.includes('TRACEBUDDY WORKSHEET'),
    'Printable worksheet output did not include the selected family activity',
  )

  // Offline reopen after initial caching at 390x844
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('about:blank')
  await context.setOffline(true)
  await page.goto(preview.origin, { waitUntil: 'domcontentloaded' })
  await page.locator('.hero-screen').waitFor()
  await openGallery(page)
  await reopenDrawing(page, stroke)
  await context.setOffline(false)

  // Keep the observer and trap active through pagehide and unload.
  await page.goto('about:blank', { waitUntil: 'networkidle' })
  await context.close()
  await browser.close()

  if (trapRequests.length > 0) {
    failures.push(`Local telemetry trap received ${trapRequests.length} request(s): ${JSON.stringify(trapRequests)}`)
  }
  if (forbiddenRequests.size > 0) {
    failures.push(`Observed forbidden/external request(s): ${[...forbiddenRequests].join(' | ')}`)
  }
  if (pageErrors.length > 0) {
    failures.push(`Browser journey emitted page errors: ${pageErrors.join(' | ')}`)
  }

  if (failures.length > 0) {
    throw new Error(`Privacy regression check failed:\n- ${failures.join('\n- ')}`)
  }

  console.log('Privacy check passed: no telemetry or external requests observed with the dummy key across home, privacy notice, drawing, saving, reopening, family activities, worksheet printing, and offline reopening.')
} finally {
  if (browserServer) {
    await browserServer.close()
    browserLifecycle('release', browserServer.process().pid)
  }
  await closeServer(previewServer)
  await closeServer(trapServer)
  if (tempBuildDir) await fs.rm(tempBuildDir, { recursive: true, force: true })
}
