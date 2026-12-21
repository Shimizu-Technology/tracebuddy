import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultJobs, parseJobs, planCheckTasks, runChecks } from './run-checks.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const passed: string[] = []
const failed: string[] = []

async function test(name: string, run: () => Promise<void> | void) {
  try {
    await run()
    passed.push(name)
  } catch (error) {
    failed.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

await test('parseJobs and defaultJobs validate concurrency bounds', () => {
  assert.equal(defaultJobs(10), 6)
  assert.equal(defaultJobs(4), 4)
  assert.equal(defaultJobs(1), 1)
  assert.equal(parseJobs(undefined, 4), 4)
  assert.equal(parseJobs('3', 4), 3)
  assert.throws(() => parseJobs('0'), /positive integer/)
  assert.throws(() => parseJobs('-2'), /positive integer/)
  assert.throws(() => parseJobs('abc'), /positive integer/)
})

await test('planCheckTasks expands independent && chains, keeps build atomic, marks --jitless exclusive, and rejects unknown scripts', () => {
  const scripts = {
    build: 'tsc -b && vite build',
    'check:privacy-static': 'node scripts/privacy-check.mjs --static',
    'check:group': 'tsx scripts/a.ts && tsx scripts/b.ts',
    'check:nested': 'tsx scripts/c.ts && npm run check:leaf',
    'check:leaf': 'tsx scripts/leaf.ts',
    'check:native-practice-model': 'tsx scripts/native-practice-model-check.ts && node --jitless --import tsx scripts/coloring-tools-check.ts',
  }
  const tasks = planCheckTasks(
    ['build', 'check:privacy-static', 'check:group', 'check:nested', 'check:native-practice-model'],
    scripts,
  )
  assert.deepEqual(
    tasks.map(({ name, command, afterScripts, exclusive }) => ({ name, command, afterScripts, exclusive })),
    [
      { name: 'build', command: 'tsc -b && vite build', afterScripts: [], exclusive: false },
      { name: 'check:privacy-static', command: 'node scripts/privacy-check.mjs --static', afterScripts: ['build'], exclusive: false },
      { name: 'check:group (a.ts)', command: 'tsx scripts/a.ts', afterScripts: [], exclusive: false },
      { name: 'check:group (b.ts)', command: 'tsx scripts/b.ts', afterScripts: [], exclusive: false },
      { name: 'check:nested (c.ts)', command: 'tsx scripts/c.ts', afterScripts: [], exclusive: false },
      { name: 'check:leaf', command: 'tsx scripts/leaf.ts', afterScripts: [], exclusive: false },
      { name: 'check:native-practice-model (native-practice-model-check.ts)', command: 'tsx scripts/native-practice-model-check.ts', afterScripts: [], exclusive: false },
      { name: 'check:native-practice-model (coloring-tools-check.ts)', command: 'node --jitless --import tsx scripts/coloring-tools-check.ts', afterScripts: [], exclusive: true },
    ],
  )
  assert.throws(() => planCheckTasks(['does-not-exist'], scripts), /Unknown check script/)
})

await test('runChecks runs independent checks in parallel within the bounded pool, respects dependencies, and runs --jitless solo', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-run-checks-'))
  try {
    const traceFile = path.join(dir, 'trace.log')
    const helper = path.join(dir, 'step.mjs')
    writeFileSync(helper, `
      import { appendFileSync } from 'node:fs'
      const [name, delayMs] = process.argv.slice(2)
      appendFileSync(${JSON.stringify(traceFile)}, 'START ' + name + '\\n')
      await new Promise((r) => setTimeout(r, Number(delayMs)))
      appendFileSync(${JSON.stringify(traceFile)}, 'END ' + name + '\\n')
      console.log('ran ' + name)
    `)
    const scripts = {
      build: `node ${JSON.stringify(helper)} build 40`,
      'check:privacy-static': `node ${JSON.stringify(helper)} privacy 20`,
      'check:a': `node ${JSON.stringify(helper)} a 80`,
      'check:b': `node ${JSON.stringify(helper)} b 80`,
      'check:c': `node ${JSON.stringify(helper)} c 80`,
      'check:solo': `node --jitless ${JSON.stringify(helper)} solo 40`,
    }
    const logs: string[] = []
    const errors: string[] = []
    const result = await runChecks({
      scriptNames: ['build', 'check:privacy-static', 'check:a', 'check:b', 'check:c', 'check:solo'],
      scripts,
      cwd: dir,
      jobs: 2,
      log: (line) => logs.push(line),
      logError: (line) => errors.push(line),
    })
    assert.equal(result.ok, true)
    assert.equal(result.passed.length, 6)
    assert.equal(errors.length, 0)

    const events = readFileSync(traceFile, 'utf8').trim().split('\n')
    let current = 0
    let maxConcurrent = 0
    let soloOverlap = false
    let soloRunning = false
    for (const line of events) {
      const [kind, name] = line.split(' ')
      if (kind === 'START') {
        if (name === 'solo') {
          if (current > 0) soloOverlap = true
          soloRunning = true
        } else if (soloRunning) {
          soloOverlap = true
        }
        current += 1
        maxConcurrent = Math.max(maxConcurrent, current)
      } else {
        current -= 1
        if (name === 'solo') soloRunning = false
      }
    }
    assert.equal(soloOverlap, false, '--jitless check ran without concurrent checks')
    assert.equal(maxConcurrent, 2, 'bounded pool reached jobs=2 without exceeding it')
    assert.ok(events.indexOf('END build') < events.indexOf('START privacy'), 'check:privacy-static ran only after build finished')
    assert.ok(logs.some((line) => line.startsWith('PASS check:a (')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('runChecks fails with the failing check name and output, and skips dependent checks when build fails', async () => {
  const logs: string[] = []
  const errors: string[] = []
  const result = await runChecks({
    scriptNames: ['build', 'check:privacy-static', 'check:good', 'check:bad'],
    scripts: {
      build: 'node -e "console.error(\'build boom\'); process.exit(2)"',
      'check:privacy-static': 'node -e "console.log(\'should not run\')"',
      'check:good': 'node -e "console.log(\'ok\')"',
      'check:bad': 'node -e "console.error(\'bad failure\'); process.exit(1)"',
    },
    cwd: repoRoot,
    jobs: 2,
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.passed.map((item) => item.task.name), ['check:good'])
  assert.deepEqual(result.failed.map((item) => item.task.name).sort(), ['build', 'check:bad'])
  assert.deepEqual(result.skipped.map((item) => item.task.name), ['check:privacy-static'])
  const errorText = errors.join('\n')
  assert.match(errorText, /FAIL build \(exit 2/)
  assert.match(errorText, /build boom/)
  assert.match(errorText, /FAIL check:bad \(exit 1/)
  assert.match(errorText, /bad failure/)
  assert.match(errorText, /Failed checks:/)
  assert.match(errorText, /- check:bad \(exit 1\)/)
  assert.match(errorText, /- check:privacy-static \(Blocked by failed build\)/)
})

await test('root package.json check script includes every expected check without dropping any', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  const checkCmd = pkg.scripts.check
  assert.match(checkCmd, /^node scripts\/run-checks\.mjs /)
  const names = checkCmd.replace(/^node scripts\/run-checks\.mjs\s+/, '').trim().split(/\s+/)
  const required = [
    'check:netlify-ignore', 'art:check', 'glyphs:check', 'check:text-guide', 'check:picture-line-model',
    'check:picture-sections', 'lint', 'build', 'check:privacy-static', 'check:finish-find-model',
    'check:practice-model', 'check:discovery-model', 'check:learning-model', 'check:drawing-lessons',
    'check:setup-model', 'check:family-model', 'check:mobile-print', 'check:ar-model', 'check:paper-model',
    'check:side-fit', 'check:camera-free', 'check:native-practice-model', 'check:drawing-tools', 'check:just-draw',
    'check:native-practice-operations', 'check:native-safety-model', 'check:photo-approval',
    'check:transfer-approval', 'check:native-finish-find-model', 'check:finish-destination', 'check:reef',
    'check:native-storage-model', 'check:home-model', 'check:find-drawing', 'check:drawing-backup',
    'check:recently-deleted', 'check:guide-visibility', 'check:paper-copy', 'check:audit-model',
    'check:contrast', 'mobile:typecheck', 'mobile:doctor', 'check:reef-paper', 'check:paper-native',
    'check:lesson-recovery', 'check:clear-all', 'check:page-finder', 'check:upright-native',
    'check:postcard-native', 'check:run-checks',
  ]
  for (const name of required) {
    assert.ok(names.includes(name), `package.json check includes ${name}`)
    assert.equal(typeof pkg.scripts[name], 'string', `package.json defines ${name}`)
  }
  // Ensure planCheckTasks resolves every script listed in package.json without error.
  const planned = planCheckTasks(names, pkg.scripts)
  assert.ok(planned.length >= required.length)
  assert.ok(planned.some((task) => task.name === 'check:privacy-static' && task.afterScripts.includes('build')))
  assert.ok(planned.some((task) => task.command.includes('--jitless') && task.exclusive))
})

if (failed.length) {
  console.error(`Run checks: ${failed.length} failed, ${passed.length} passed\n${failed.map((line) => `- ${line}`).join('\n')}`)
  process.exit(1)
}
console.log(`Run checks: ${passed.length} cases passed\n${passed.map((name) => `- ${name}`).join('\n')}`)
