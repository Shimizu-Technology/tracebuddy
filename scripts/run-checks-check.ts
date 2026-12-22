import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEFAULT_CLEANUP_WAIT_MS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  EXCLUSIVE_SCRIPTS,
  FIRST_PHASE_SCRIPTS,
  SPLITTABLE_SCRIPTS,
  defaultJobs,
  parseJobs,
  parseNonNegativeInt,
  planCheckTasks,
  runChecks,
} from './run-checks.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runnerUrl = pathToFileURL(path.join(repoRoot, 'scripts/run-checks.mjs')).href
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

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForDead(pids: readonly number[], maxMs = 1500) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isPidAlive(pid))) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const survivors = pids.filter(isPidAlive)
  assert.deepEqual(survivors, [], `expected PIDs to be dead, still alive: ${survivors.join(', ')}`)
}

async function waitForPids(file: string, count: number, maxMs = 6000) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const pids = readFileSync(file, 'utf8').trim().split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)
      if (pids.length >= count) return pids
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${count} PID(s) in ${file}`)
}

/** Spawns a driver script running `runChecks`, captures its stdout/stderr, and returns its exit code. */
function spawnDriver(dir: string, code: string) {
  const driver = path.join(dir, 'driver.mjs')
  writeFileSync(driver, code)
  const child = spawn(process.execPath, [driver], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  const chunks: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
  const exited = (maxMs = 6000) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Driver did not exit within ${maxMs}ms`)), maxMs)
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      resolve({ code: exitCode, output: Buffer.concat(chunks).toString('utf8') })
    })
  })
  return { child, exited }
}

await test('parseJobs, defaultJobs and parseNonNegativeInt validate bounds', () => {
  assert.equal(defaultJobs(10), 6)
  assert.equal(defaultJobs(4), 4)
  assert.equal(defaultJobs(1), 1)
  assert.equal(parseJobs(undefined, 4), 4)
  assert.equal(parseJobs('3', 4), 3)
  assert.throws(() => parseJobs('0'), /positive integer/)
  assert.throws(() => parseJobs('-2'), /positive integer/)
  assert.throws(() => parseJobs('abc'), /positive integer/)
  assert.equal(DEFAULT_HEARTBEAT_MS, 60_000)
  assert.ok(DEFAULT_TIMEOUT_MS >= 600_000)
  assert.ok(DEFAULT_KILL_GRACE_MS >= 1_000)
  assert.ok(DEFAULT_CLEANUP_WAIT_MS >= 1_000)
  assert.equal(parseNonNegativeInt('0', 60_000, 'test'), 0)
  assert.equal(parseNonNegativeInt('1500', 60_000, 'test'), 1500)
  assert.throws(() => parseNonNegativeInt('-1', 60_000, 'test'), /non-negative integer/)
})

await test('planCheckTasks keeps && chains atomic by default, splits only opt-in scripts, and marks firstPhase and explicit exclusive scripts', () => {
  const scripts = {
    build: 'tsc -b && vite build',
    'check:privacy-static': 'node scripts/privacy-check.mjs --static',
    'check:gen-verify': 'node gen.mjs && tsx scripts/verify.ts',
    'check:home-model': 'tsx scripts/home-model-check.ts && tsx scripts/home-hook-check.ts',
    'check:drawing-lessons': 'tsx scripts/drawing-lessons-check.ts && npm run check:lesson-cue',
    'check:lesson-cue': 'tsx scripts/lesson-cue-check.ts',
    'check:page-follow': 'bash scripts/page-follow-check.sh',
    'check:native-practice-model': 'tsx scripts/native-practice-model-check.ts && node --jitless --import tsx scripts/coloring-tools-check.ts',
    'check:jitless-other': 'node --jitless --import tsx scripts/other.ts',
  }
  const tasks = planCheckTasks(
    [
      'build', 'check:privacy-static', 'check:gen-verify', 'check:home-model',
      'check:drawing-lessons', 'check:page-follow', 'check:native-practice-model', 'check:jitless-other',
    ],
    scripts,
  )
  assert.deepEqual(
    tasks.map(({ name, command, afterScripts, firstPhase, exclusive }) => ({ name, command, afterScripts, firstPhase, exclusive })),
    [
      { name: 'build', command: 'tsc -b && vite build', afterScripts: [], firstPhase: true, exclusive: false },
      { name: 'check:privacy-static', command: 'node scripts/privacy-check.mjs --static', afterScripts: ['build'], firstPhase: false, exclusive: false },
      { name: 'check:gen-verify', command: 'node gen.mjs && tsx scripts/verify.ts', afterScripts: [], firstPhase: false, exclusive: false },
      { name: 'check:home-model (home-model-check.ts)', command: 'tsx scripts/home-model-check.ts', afterScripts: [], firstPhase: false, exclusive: false },
      { name: 'check:home-model (home-hook-check.ts)', command: 'tsx scripts/home-hook-check.ts', afterScripts: [], firstPhase: false, exclusive: false },
      { name: 'check:drawing-lessons (drawing-lessons-check.ts)', command: 'tsx scripts/drawing-lessons-check.ts', afterScripts: [], firstPhase: false, exclusive: false },
      { name: 'check:lesson-cue', command: 'tsx scripts/lesson-cue-check.ts', afterScripts: [], firstPhase: false, exclusive: false },
      { name: 'check:page-follow', command: 'bash scripts/page-follow-check.sh', afterScripts: [], firstPhase: false, exclusive: true },
      { name: 'check:native-practice-model', command: 'tsx scripts/native-practice-model-check.ts && node --jitless --import tsx scripts/coloring-tools-check.ts', afterScripts: [], firstPhase: false, exclusive: true },
      { name: 'check:jitless-other', command: 'node --jitless --import tsx scripts/other.ts', afterScripts: [], firstPhase: false, exclusive: true },
    ],
  )
  assert.throws(() => planCheckTasks(['does-not-exist'], scripts), /Unknown check script/)
})

await test('runChecks runs build in a first serial phase, keeps unlisted && chains in order, enforces bounded concurrency with explicit readiness, and runs exclusive scripts alone', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-run-checks-'))
  try {
    const traceFile = path.join(dir, 'trace.log')
    const generatedFile = path.join(dir, 'generated.txt')
    const helper = path.join(dir, 'step.mjs')
    const barrierHelper = path.join(dir, 'barrier.mjs')
    const gen = path.join(dir, 'gen.mjs')
    const verify = path.join(dir, 'verify.mjs')
    // Plain step: records START/END without timing assumptions.
    writeFileSync(helper, `
      import { appendFileSync } from 'node:fs'
      const [name] = process.argv.slice(2)
      appendFileSync(${JSON.stringify(traceFile)}, 'START ' + name + '\\n')
      appendFileSync(${JSON.stringify(traceFile)}, 'END ' + name + '\\n')
      console.log('ran ' + name)
    `)
    // Explicit two-party readiness barrier: proves two parallel checks overlap regardless of CPU load, while bounded by jobs=2.
    writeFileSync(barrierHelper, `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
      const [name, ownFlag, peerFlag] = process.argv.slice(2)
      appendFileSync(${JSON.stringify(traceFile)}, 'START ' + name + '\\n')
      writeFileSync(ownFlag, 'ready')
      const deadline = Date.now() + 10000
      while (!existsSync(peerFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      if (!existsSync(peerFlag)) process.exit(1)
      appendFileSync(${JSON.stringify(traceFile)}, 'END ' + name + '\\n')
      console.log('ran ' + name)
    `)
    writeFileSync(gen, `
      import { appendFileSync, writeFileSync } from 'node:fs'
      appendFileSync(${JSON.stringify(traceFile)}, 'START gen\\n')
      writeFileSync(${JSON.stringify(generatedFile)}, 'fresh')
      appendFileSync(${JSON.stringify(traceFile)}, 'END gen\\n')
    `)
    writeFileSync(verify, `
      import { appendFileSync, readFileSync, unlinkSync } from 'node:fs'
      appendFileSync(${JSON.stringify(traceFile)}, 'START verify\\n')
      if (readFileSync(${JSON.stringify(generatedFile)}, 'utf8') !== 'fresh') process.exit(1)
      unlinkSync(${JSON.stringify(generatedFile)})
      appendFileSync(${JSON.stringify(traceFile)}, 'END verify\\n')
    `)
    const flagA = path.join(dir, 'ready-a.flag')
    const flagB = path.join(dir, 'ready-b.flag')
    const scripts = {
      build: `node ${JSON.stringify(helper)} build`,
      // Unlisted in SCRIPT_DEPENDENCIES: must still wait for build's first serial phase.
      'check:reads-dist': `node ${JSON.stringify(helper)} reads-dist`,
      'check:gen-verify': `node ${JSON.stringify(gen)} && node ${JSON.stringify(verify)}`,
      'check:a': `node ${JSON.stringify(barrierHelper)} a ${JSON.stringify(flagA)} ${JSON.stringify(flagB)}`,
      'check:b': `node ${JSON.stringify(barrierHelper)} b ${JSON.stringify(flagB)} ${JSON.stringify(flagA)}`,
      'check:c': `node ${JSON.stringify(helper)} c`,
      // Explicitly listed in EXCLUSIVE_SCRIPTS (no --jitless flag in command).
      'check:page-follow': `node ${JSON.stringify(helper)} page-follow`,
      'check:jitless-solo': `node --jitless ${JSON.stringify(helper)} jitless-solo`,
    }
    const logs: string[] = []
    const errors: string[] = []
    const result = await runChecks({
      scriptNames: ['check:reads-dist', 'check:gen-verify', 'check:a', 'check:b', 'check:c', 'check:page-follow', 'check:jitless-solo', 'build'],
      scripts,
      cwd: dir,
      jobs: 2,
      heartbeatMs: 0,
      log: (line) => logs.push(line),
      logError: (line) => errors.push(line),
    })
    assert.equal(result.ok, true, errors.join('\n'))
    assert.equal(result.passed.length, 8)
    assert.equal(errors.length, 0)
    assert.equal(existsSync(generatedFile), false, 'gen && verify ran in order and cleaned up')

    const events = readFileSync(traceFile, 'utf8').trim().split('\n')
    const endBuild = events.indexOf('END build')
    assert.ok(endBuild > 0, 'build ran')
    for (const other of ['reads-dist', 'gen', 'verify', 'a', 'b', 'c', 'page-follow', 'jitless-solo']) {
      assert.ok(endBuild < events.indexOf(`START ${other}`), `${other} started only after first-phase build finished`)
    }
    assert.ok(events.indexOf('END gen') < events.indexOf('START verify'), 'unlisted && chain stayed strictly ordered')

    let current = 0
    let maxConcurrent = 0
    const serialNames = new Set(['build', 'page-follow', 'jitless-solo'])
    let activeSerial: string | null = null
    let serialOverlap = false
    for (const line of events) {
      const [kind, name] = line.split(' ')
      if (kind === 'START') {
        if (serialNames.has(name)) {
          if (current > 0) serialOverlap = true
          activeSerial = name
        } else if (activeSerial !== null) {
          serialOverlap = true
        }
        current += 1
        maxConcurrent = Math.max(maxConcurrent, current)
      } else {
        current -= 1
        if (activeSerial === name) activeSerial = null
      }
    }
    assert.equal(serialOverlap, false, 'build, explicit EXCLUSIVE_SCRIPTS entries, and --jitless checks never overlap with other checks')
    assert.equal(maxConcurrent, 2, 'bounded pool reached jobs=2 without exceeding it')
    assert.ok(logs.some((line) => line.startsWith('PASS check:a (')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('runChecks prints a heartbeat naming still-running checks and fails a timed-out check with exit 124 (load-robust)', async () => {
  const logs: string[] = []
  const errors: string[] = []
  const result = await runChecks({
    scriptNames: ['check:slow-pass', 'check:hung'],
    scripts: {
      'check:slow-pass': 'node -e "setTimeout(() => console.log(\'done\'), 100)"',
      'check:hung': 'node -e "setTimeout(() => console.log(\'never\'), 60000)"',
    },
    cwd: repoRoot,
    jobs: 2,
    heartbeatMs: 120,
    timeoutMs: 2500,
    killGraceMs: 250,
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
  })
  assert.equal(result.ok, false)
  assert.ok(logs.some((line) => /^Still running \(\d+\) after .+check:hung/.test(line)), `expected heartbeat log, got: ${logs.join('\n')}`)
  assert.deepEqual(result.passed.map((item) => item.task.name), ['check:slow-pass'])
  assert.deepEqual(result.failed.map((item) => item.task.name), ['check:hung'])
  assert.equal(result.failed[0].timedOut, true)
  assert.equal(result.failed[0].code, 124, 'timed-out check exits with code 124')
  const errorText = errors.join('\n')
  assert.match(errorText, /FAIL check:hung \(timed out/)
  assert.match(errorText, /- check:hung \(timed out\)/)
})

await test('timeout kills whole process groups (bash sleep, chained node, and redirected-stdio SIGTERM-ignoring bg) before returning', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-pg-timeout-'))
  try {
    const bashPidsFile = path.join(dir, 'bash.pids')
    const chainPidFile = path.join(dir, 'chain.pid')
    const bgPidFile = path.join(dir, 'bg.pid')
    const chainHelper = path.join(dir, 'chain-hang.mjs')
    const stubbornBg = path.join(dir, 'stubborn-bg.mjs')
    writeFileSync(chainHelper, `
      import { writeFileSync } from 'node:fs'
      writeFileSync(${JSON.stringify(chainPidFile)}, String(process.pid))
      setTimeout(() => {}, 30000)
    `)
    writeFileSync(stubbornBg, `
      import { writeFileSync } from 'node:fs'
      process.on('SIGTERM', () => {})
      process.on('SIGINT', () => {})
      writeFileSync(${JSON.stringify(bgPidFile)}, String(process.pid))
      setTimeout(() => {}, 30000)
    `)
    const startedAt = Date.now()
    const result = await runChecks({
      scriptNames: ['check:bash-sleep', 'check:chain-node', 'check:bg-stubborn'],
      scripts: {
        'check:bash-sleep': `bash -c 'sleep 30 & child=$!; printf "%s %s\\n" "$$" "$child" > ${JSON.stringify(bashPidsFile)}; wait $child'`,
        'check:chain-node': `node ${JSON.stringify(chainHelper)} && echo should-not-run`,
        // Shell + sleep die on SIGTERM while redirected-stdio stubbornBg ignores SIGTERM; close must SIGKILL the group before returning.
        'check:bg-stubborn': `node ${JSON.stringify(stubbornBg)} >/dev/null 2>&1 & sleep 30`,
      },
      cwd: dir,
      jobs: 3,
      heartbeatMs: 0,
      timeoutMs: 1400,
      killGraceMs: 250,
      log: () => undefined,
      logError: () => undefined,
    })
    const elapsedMs = Date.now() - startedAt
    assert.equal(result.ok, false)
    assert.ok(elapsedMs < 8_000, `expected timeout cleanup well before 30s sleep, took ${elapsedMs}ms`)
    assert.deepEqual(result.failed.map((item) => item.task.name).sort(), ['check:bash-sleep', 'check:bg-stubborn', 'check:chain-node'])
    for (const item of result.failed) {
      assert.equal(item.timedOut, true, `${item.task.name} marked timedOut`)
      assert.equal(item.code, 124, `${item.task.name} exited with 124`)
    }
    const chainResult = result.failed.find((item) => item.task.name === 'check:chain-node')!
    assert.doesNotMatch(chainResult.output, /should-not-run/, 'chained command after timed-out node never ran')

    // Assert every PID is ALREADY dead immediately upon runChecks returning (no post-return wait).
    const bashPids = readFileSync(bashPidsFile, 'utf8').trim().split(/\s+/).map(Number)
    const chainPid = Number(readFileSync(chainPidFile, 'utf8').trim())
    const bgPid = Number(readFileSync(bgPidFile, 'utf8').trim())
    assert.equal(bashPids.length, 2, 'recorded both bash and sleep PIDs')
    assert.ok(Number.isInteger(chainPid) && chainPid > 0, 'recorded chained node PID')
    assert.ok(Number.isInteger(bgPid) && bgPid > 0, 'recorded redirected-stdio background PID')
    for (const pid of [...bashPids, chainPid, bgPid]) {
      assert.equal(isPidAlive(pid), false, `PID ${pid} must already be dead when runChecks returns`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('timeout escalates to SIGKILL after killGraceMs when direct child ignores SIGTERM (portable across dash and bash)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-sigkill-'))
  try {
    const pidFile = path.join(dir, 'stubborn.pid')
    const survivedFile = path.join(dir, 'survived.txt')
    const stubborn = path.join(dir, 'stubborn.mjs')
    writeFileSync(stubborn, `
      import { writeFileSync } from 'node:fs'
      process.on('SIGTERM', () => {})
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
      setTimeout(() => { writeFileSync(${JSON.stringify(survivedFile)}, 'survived') }, 6000)
    `)
    const result = await runChecks({
      scriptNames: ['check:stubborn'],
      // Use `exec` so on Linux (dash) and macOS (bash) alike, node replaces /bin/sh as the direct child and group leader.
      scripts: { 'check:stubborn': `exec node ${JSON.stringify(stubborn)}` },
      cwd: dir,
      jobs: 1,
      heartbeatMs: 0,
      timeoutMs: 800,
      killGraceMs: 200,
      log: () => undefined,
      logError: () => undefined,
    })
    assert.equal(result.ok, false)
    assert.equal(result.failed.length, 1)
    const [failedItem] = result.failed
    // With killGraceMs=200 (total ~1000ms), durationMs stays well under 2400ms; reverting killGraceMs plumbing to DEFAULT_KILL_GRACE_MS (2000ms) yields >=2800ms.
    assert.ok(failedItem.durationMs < 2400, `expected SIGKILL after custom killGraceMs (200ms), took ${failedItem.durationMs}ms`)
    assert.equal(failedItem.timedOut, true)
    assert.equal(failedItem.code, 124)
    assert.equal(failedItem.signal, 'SIGKILL', 'escalated to SIGKILL after SIGTERM was ignored')
    assert.equal(existsSync(survivedFile), false, 'SIGKILL stopped the process before it finished')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.equal(isPidAlive(pid), false, `PID ${pid} must already be dead when runChecks returns`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('SIGINT (130) and SIGTERM (143) track redirected-stdio SIGTERM-ignoring groups until empty before exit, skip later tasks/logs, send SIGTERM to detached groups, and force-kill on second signal', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-signals-'))
  try {
    const stubbornBg = path.join(dir, 'stubborn-bg.mjs')
    const markSecond = path.join(dir, 'mark-second.mjs')
    writeFileSync(stubbornBg, `
      import { writeFileSync } from 'node:fs'
      process.on('SIGTERM', () => {})
      process.on('SIGINT', () => {})
      writeFileSync(process.argv[2], String(process.pid))
      setTimeout(() => {}, 30000)
    `)
    writeFileSync(markSecond, `
      import { writeFileSync } from 'node:fs'
      writeFileSync(process.argv[2], 'ran')
    `)

    // Control run (no cancellation): verify the queued-task marker command actually creates its file when allowed to run.
    const controlMarker = path.join(dir, 'control-marker.txt')
    const controlResult = await runChecks({
      scriptNames: ['check:second'],
      scripts: { 'check:second': `node ${JSON.stringify(markSecond)} ${JSON.stringify(controlMarker)}` },
      cwd: dir,
      jobs: 1,
      heartbeatMs: 0,
      log: () => undefined,
      logError: () => undefined,
    })
    assert.equal(controlResult.ok, true, 'control marker run succeeded')
    assert.equal(existsSync(controlMarker), true, 'control marker command creates its file without cancellation')

    // Subcase 1 & 2: SIGINT (130) and SIGTERM (143) with redirected-stdio SIGTERM-ignoring bg + queued second task.
    const runStubbornSignal = async (signal: 'SIGINT' | 'SIGTERM', expectedCode: number) => {
      const subDir = mkdtempSync(path.join(dir, `${signal}-`))
      const bgPidFile = path.join(subDir, 'bg.pid')
      const afterAbortFile = path.join(subDir, 'after-abort.txt')
      const { child, exited } = spawnDriver(subDir, `
        import { runChecks } from ${JSON.stringify(runnerUrl)}
        await runChecks({
          scriptNames: ['check:first', 'check:second'],
          scripts: {
            'check:first': ${JSON.stringify(`node ${JSON.stringify(stubbornBg)} ${JSON.stringify(bgPidFile)} >/dev/null 2>&1 & sleep 30`)},
            'check:second': ${JSON.stringify(`node ${JSON.stringify(markSecond)} ${JSON.stringify(afterAbortFile)}`)},
          },
          cwd: ${JSON.stringify(subDir)},
          jobs: 1,
          heartbeatMs: 0,
          timeoutMs: 30000,
          killGraceMs: 250,
        })
      `)
      try {
        const [bgPid] = await waitForPids(bgPidFile, 1)
        const signaledAt = Date.now()
        child.kill(signal)
        const { code, output } = await exited(5000)
        const waitMs = Date.now() - signaledAt
        // Must have waited for killGraceMs (250ms) and escalated to SIGKILL before exiting, so bgPid is ALREADY dead.
        assert.equal(code, expectedCode, `${signal} exits with ${expectedCode}`)
        assert.equal(isPidAlive(bgPid), false, `${signal}: redirected-stdio bg PID ${bgPid} must be dead BEFORE runner exits`)
        assert.ok(waitMs >= 200, `${signal}: waited for killGraceMs before SIGKILL (${waitMs}ms)`)
        assert.equal(existsSync(afterAbortFile), false, `${signal}: queued check:second never started after abort`)
        assert.doesNotMatch(output, /\b(PASS|FAIL) check:first\b/, `${signal}: no result line logged after abort`)
      } finally {
        try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      }
    }

    // Subcase 3: SIGINT sends SIGTERM (not SIGINT) to detached groups so non-interactive `bash -c 'sleep 30 & wait'` dies immediately instead of waiting for a 10s killGraceMs.
    const runBashSigtermOnSigint = async () => {
      const subDir = mkdtempSync(path.join(dir, 'bash-sigint-'))
      const pidsFile = path.join(subDir, 'bash.pids')
      const { child, exited } = spawnDriver(subDir, `
        import { runChecks } from ${JSON.stringify(runnerUrl)}
        await runChecks({
          scriptNames: ['check:bash-sleep'],
          scripts: {
            'check:bash-sleep': ${JSON.stringify(`bash -c 'sleep 30 & child=$!; printf "%s %s\\n" "$$" "$child" > ${JSON.stringify(pidsFile)}; wait $child'`)},
          },
          cwd: ${JSON.stringify(subDir)},
          jobs: 1,
          heartbeatMs: 0,
          timeoutMs: 30000,
          killGraceMs: 10000,
        })
      `)
      try {
        const pids = await waitForPids(pidsFile, 2)
        const signaledAt = Date.now()
        child.kill('SIGINT')
        const { code } = await exited(5000)
        const elapsedMs = Date.now() - signaledAt
        assert.equal(code, 130, 'bash-sleep SIGINT exits 130')
        assert.ok(elapsedMs < 3500, `SIGTERM stopped non-interactive bash background sleep without waiting 10s grace (${elapsedMs}ms)`)
        for (const pid of pids) assert.equal(isPidAlive(pid), false, `bash-sleep PID ${pid} dead before exit`)
      } finally {
        try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      }
    }

    // Subcase 4: Second SIGINT escalates immediately to SIGKILL without waiting for a 10s killGraceMs.
    const runDoubleSigint = async () => {
      const subDir = mkdtempSync(path.join(dir, 'double-sigint-'))
      const bgPidFile = path.join(subDir, 'bg.pid')
      const { child, exited } = spawnDriver(subDir, `
        import { runChecks } from ${JSON.stringify(runnerUrl)}
        await runChecks({
          scriptNames: ['check:stubborn'],
          scripts: {
            'check:stubborn': ${JSON.stringify(`node ${JSON.stringify(stubbornBg)} ${JSON.stringify(bgPidFile)} >/dev/null 2>&1 & sleep 30`)},
          },
          cwd: ${JSON.stringify(subDir)},
          jobs: 1,
          heartbeatMs: 0,
          timeoutMs: 30000,
          killGraceMs: 10000,
        })
      `)
      try {
        const [bgPid] = await waitForPids(bgPidFile, 1)
        const firstAt = Date.now()
        child.kill('SIGINT')
        await new Promise((resolve) => setTimeout(resolve, 120))
        child.kill('SIGINT')
        const { code } = await exited(5000)
        const elapsedMs = Date.now() - firstAt
        assert.equal(code, 130, 'double SIGINT exits 130')
        assert.ok(elapsedMs < 3500, `second SIGINT force-killed immediately instead of waiting 10s grace (${elapsedMs}ms)`)
        await waitForDead([bgPid])
      } finally {
        try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      }
    }

    await Promise.all([
      runStubbornSignal('SIGINT', 130),
      runStubbornSignal('SIGTERM', 143),
      runBashSigtermOnSigint(),
      runDoubleSigint(),
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('bounded cleanup wait and second Ctrl-C forced exit report incomplete cleanup when a process group never empties', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tracebuddy-stuck-group-'))
  try {
    // 1. Timeout path with a group that never reports ESRCH (simulates a Linux zombie or uninterruptible kernel wait).
    const timeoutErrors: string[] = []
    const timeoutStart = Date.now()
    const timeoutResult = await runChecks({
      scriptNames: ['check:stuck'],
      scripts: { 'check:stuck': 'bash -c "sleep 30"' },
      cwd: dir,
      jobs: 1,
      heartbeatMs: 0,
      timeoutMs: 300,
      killGraceMs: 100,
      cleanupWaitMs: 200,
      isGroupAliveFn: () => true,
      log: () => undefined,
      logError: (line) => timeoutErrors.push(line),
    })
    const timeoutElapsed = Date.now() - timeoutStart
    assert.equal(timeoutResult.ok, false)
    assert.ok(timeoutElapsed < 3500, `timeout cleanup wait must be bounded, took ${timeoutElapsed}ms`)
    assert.equal(timeoutResult.failed[0].code, 124)
    assert.equal(timeoutResult.failed[0].cleanupIncomplete, true)
    assert.match(timeoutErrors.join('\n'), /cleanup incomplete: check:stuck \(pgid \d+\)/)

    // 2. First SIGINT with a group that never empties: waits killGraceMs + cleanupWaitMs, logs incomplete cleanup, exits 130.
    const runStuckShutdown = async (doubleSigint: boolean) => {
      const subDir = mkdtempSync(path.join(dir, doubleSigint ? 'double-' : 'bounded-'))
      const pidFile = path.join(subDir, 'stuck.pid')
      const { child, exited } = spawnDriver(subDir, `
        import { runChecks } from ${JSON.stringify(runnerUrl)}
        await runChecks({
          scriptNames: ['check:stuck'],
          scripts: { 'check:stuck': ${JSON.stringify(`bash -c 'echo $$ > ${JSON.stringify(pidFile)}; sleep 30'`)} },
          cwd: ${JSON.stringify(subDir)},
          jobs: 1,
          heartbeatMs: 0,
          timeoutMs: 30000,
          killGraceMs: ${doubleSigint ? 10000 : 150},
          cleanupWaitMs: ${doubleSigint ? 10000 : 200},
          isGroupAliveFn: () => true,
        })
      `)
      try {
        const [pid] = await waitForPids(pidFile, 1)
        const startedAt = Date.now()
        child.kill('SIGINT')
        if (doubleSigint) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          child.kill('SIGINT')
        }
        const { code, output } = await exited(4000)
        const elapsedMs = Date.now() - startedAt
        assert.equal(code, 130, `${doubleSigint ? 'double' : 'bounded'} SIGINT exits 130`)
        assert.ok(elapsedMs < 3000, `${doubleSigint ? 'second Ctrl-C exits immediately' : 'bounded shutdown wait exits promptly'} (${elapsedMs}ms)`)
        assert.match(output, /cleanup incomplete: check:stuck \(pgid \d+\)/)
        await waitForDead([pid])
      } finally {
        try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      }
    }

    await Promise.all([runStuckShutdown(false), runStuckShutdown(true)])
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
    heartbeatMs: 0,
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

await test('root package.json check script includes every expected check and configures serial/first-phase lists properly', () => {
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
    'check:postcard-native', 'check:paper-privacy', 'check:paper-privacy-native', 'check:run-checks', 'check:photo-metadata', 'check:photo-metadata-native',
  ]
  for (const name of required) {
    assert.ok(names.includes(name), `package.json check includes ${name}`)
    assert.equal(typeof pkg.scripts[name], 'string', `package.json defines ${name}`)
  }
  assert.ok(FIRST_PHASE_SCRIPTS.has('build'))
  for (const serial of [
    'check:page-finder', 'check:upright-native', 'check:postcard-native', 'check:paper-privacy-native',
    'check:paper-native', 'check:photo-metadata-native', 'check:native-practice-model', 'check:page-follow',
  ]) {
    assert.ok(EXCLUSIVE_SCRIPTS.has(serial), `EXCLUSIVE_SCRIPTS includes ${serial}`)
  }
  for (const split of SPLITTABLE_SCRIPTS) {
    assert.equal(typeof pkg.scripts[split], 'string', `SPLITTABLE_SCRIPTS entry ${split} exists in package.json`)
  }
  const planned = planCheckTasks(names, pkg.scripts)
  assert.ok(planned.length >= required.length)
  assert.ok(planned.some((task) => task.name === 'build' && task.firstPhase))
  assert.ok(planned.some((task) => task.name === 'check:privacy-static' && task.afterScripts.includes('build')))
  for (const serial of ['check:page-finder', 'check:upright-native', 'check:postcard-native', 'check:paper-privacy-native', 'check:paper-native', 'check:photo-metadata-native', 'check:native-practice-model']) {
    assert.ok(planned.some((task) => task.name === serial && task.exclusive), `${serial} is planned as exclusive`)
  }
})

if (failed.length) {
  console.error(`Run checks: ${failed.length} failed, ${passed.length} passed\n${failed.map((line) => `- ${line}`).join('\n')}`)
  process.exit(1)
}
console.log(`Run checks: ${passed.length} cases passed\n${passed.map((name) => `- ${name}`).join('\n')}`)
