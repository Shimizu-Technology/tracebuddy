import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Scripts that produce workspace build outputs (such as `dist/`) and run in an initial serial phase
 * before any other check starts, so no check can race `build` or quietly read stale output.
 */
export const FIRST_PHASE_SCRIPTS = new Set(['build'])

/**
 * Explicit task dependencies by script name (only enforced when the dependency is part of this run).
 * When a dependency fails, dependents are marked skipped instead of running against broken output.
 */
export const SCRIPT_DEPENDENCIES = {
  'check:privacy-static': ['build'],
}

/**
 * Explicit serial list for Swift/Metal native checks and CPU/timing-budget checks.
 * Every script listed here (plus any command containing `--jitless`) runs alone with no other check running.
 * Add new native or timing-sensitive check names here (for example `check:page-follow` from #218).
 */
export const EXCLUSIVE_SCRIPTS = new Set([
  'check:page-finder',
  'check:upright-native',
  'check:postcard-native',
  'check:paper-privacy-native',
  'check:paper-native',
  'check:photo-metadata-native',
  'check:native-practice-model',
  'check:page-follow',
])

/**
 * Composite `&&` scripts whose sub-commands are known to be independent checks.
 * Any `&&` chain NOT listed here stays atomic so ordered chains (such as "generate && verify") keep their order.
 */
export const SPLITTABLE_SCRIPTS = new Set([
  'check:finish-find-model',
  'check:drawing-lessons',
  'check:paper-model',
  'check:native-practice-operations',
  'check:native-storage-model',
  'check:home-model',
  'check:drawing-backup',
])

/** Heavy parallel tasks prioritized first so long jobs do not form a sequential tail at the end of the pool. */
const PRIORITY_PATTERNS = [
  /^lint$/,
  /lesson-artwork-fuzz-check\.ts$/,
  /recently-deleted-check\.ts$/,
  /drawing-restore-check\.ts$/,
  /drawing-backup-check\.ts$/,
  /side-fit-check\.ts$/,
  /^mobile:typecheck$/,
  /^mobile:doctor$/,
  /lesson-recovery-check\.ts$/,
  /clear-all-check\.ts$/,
]

export const DEFAULT_HEARTBEAT_MS = 60_000
export const DEFAULT_TIMEOUT_MS = 600_000
export const DEFAULT_KILL_GRACE_MS = 2_000
export const DEFAULT_CLEANUP_WAIT_MS = 5_000

const useProcessGroups = process.platform !== 'win32'

/** True when a command is a simple `&&` chain with no shell grouping, pipes, redirections or subshells. */
function splitIndependentAndChain(command) {
  if (/[;|<>()`$&\n]/.test(command.replaceAll(' && ', ' '))) return [command]
  const parts = command.split(' && ').map((part) => part.trim()).filter(Boolean)
  return parts.length > 1 ? parts : [command]
}

function labelForSegment(scriptName, segment, index, total) {
  if (total === 1) return scriptName
  const fileMatch = segment.match(/(?:^|\s)(scripts\/[^\s]+)/)
  if (fileMatch) return `${scriptName} (${path.basename(fileMatch[1])})`
  return `${scriptName} [#${index + 1}]`
}

function priorityOf(name, command) {
  for (let i = 0; i < PRIORITY_PATTERNS.length; i += 1) {
    if (PRIORITY_PATTERNS[i].test(name) || PRIORITY_PATTERNS[i].test(command)) return PRIORITY_PATTERNS.length - i
  }
  return 0
}

/**
 * Expands requested package.json script names into runnable tasks:
 * - Only scripts explicitly listed in `splittable` have `&&` chains split into parallel sub-tasks; all others stay ordered.
 * - Scripts in `firstPhase` run serially before all other checks.
 * - Scripts in `exclusive` (or commands containing `--jitless`) run serially with nothing else running.
 */
export function planCheckTasks(
  scriptNames,
  scripts,
  {
    dependencies = SCRIPT_DEPENDENCIES,
    firstPhase = FIRST_PHASE_SCRIPTS,
    exclusive = EXCLUSIVE_SCRIPTS,
    splittable = SPLITTABLE_SCRIPTS,
  } = {},
) {
  const unknown = scriptNames.filter((name) => typeof scripts[name] !== 'string')
  if (unknown.length > 0) {
    throw new Error(`Unknown check script(s): ${unknown.join(', ')}`)
  }
  const requested = new Set(scriptNames)
  const tasks = []

  function expand(scriptName, rootName, visiting) {
    if (visiting.has(scriptName)) {
      throw new Error(`Cyclic check script reference: ${scriptName}`)
    }
    const command = scripts[scriptName]
    if (typeof command !== 'string') {
      throw new Error(`Unknown check script referenced by ${rootName}: ${scriptName}`)
    }
    const nextVisiting = new Set(visiting)
    nextVisiting.add(scriptName)
    const segments = splittable.has(scriptName) ? splitIndependentAndChain(command) : [command]
    const deps = (dependencies[scriptName] ?? []).filter((dep) => requested.has(dep))
    const isFirstPhase = firstPhase.has(scriptName) || firstPhase.has(rootName)
    const isExclusiveScript = exclusive.has(scriptName) || exclusive.has(rootName)

    segments.forEach((segment, index) => {
      const nested = segment.match(/^npm run ([A-Za-z0-9:_-]+)$/)
      if (nested && typeof scripts[nested[1]] === 'string') {
        expand(nested[1], rootName, nextVisiting)
        return
      }
      const name = labelForSegment(scriptName, segment, index, segments.length)
      tasks.push({
        id: `${tasks.length}:${name}`,
        name,
        scriptName,
        command: segment,
        afterScripts: deps,
        firstPhase: isFirstPhase,
        exclusive: !isFirstPhase && (isExclusiveScript || /(?:^|\s)--jitless(?:\s|$)/.test(segment)),
        priority: priorityOf(name, segment),
      })
    })
  }

  for (const scriptName of scriptNames) expand(scriptName, scriptName, new Set())
  return tasks
}

export function defaultJobs(parallelism = os.availableParallelism()) {
  return Math.max(1, Math.min(parallelism, 6))
}

export function parseJobs(raw, fallback = defaultJobs()) {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid job count "${raw}": expected a positive integer`)
  }
  return value
}

export function parseNonNegativeInt(raw, fallback, label) {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${label} "${raw}": expected a non-negative integer`)
  }
  return value
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`
}

/** Sends `signal` to a POSIX process group by PGID. Ignores ESRCH and macOS's EPERM on tearing-down zombie groups. */
function killGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal)
  } catch (error) {
    if (error && (error.code === 'ESRCH' || error.code === 'EPERM')) return
    throw error
  }
}

/** True until `kill(-pgid, 0)` returns ESRCH (on macOS, EPERM can appear transiently while a killed member is still tearing down). */
function isGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

/** Sends `signal` to the entire detached process group on POSIX (falling back to `child.kill`). */
function killProcessTree(child, signal) {
  if (child.pid && useProcessGroups) {
    try {
      killGroup(child.pid, signal)
      return
    } catch { /* Fall back to direct child kill. */ }
  }
  try { child.kill(signal) } catch { /* Already exited. */ }
}

function runCommand(command, { cwd, env, timeoutMs, killGraceMs, cleanupWaitMs, isGroupAliveFn = isGroupAlive, onSpawn }) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      detached: useProcessGroups,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const pgid = useProcessGroups && child.pid ? child.pid : undefined
    onSpawn?.(child)
    const chunks = []
    let timedOut = false
    let killTimer
    const timeoutTimer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        chunks.push(Buffer.from(`\nTimed out after ${formatSeconds(timeoutMs)}\n`))
        killProcessTree(child, 'SIGTERM')
        killTimer = setTimeout(() => {
          killProcessTree(child, 'SIGKILL')
        }, killGraceMs)
        killTimer.unref?.()
      }, timeoutMs)
      : undefined
    timeoutTimer?.unref?.()

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
    }

    const settleAfterGroupExit = (outcome) => {
      clearTimers()
      // If a timed-out check left a detached-stdio descendant alive after its shell closed, SIGKILL the group and wait up to cleanupWaitMs.
      if (timedOut && pgid !== undefined && isGroupAliveFn(pgid)) {
        killGroup(pgid, 'SIGKILL')
        const waitDeadline = Date.now() + cleanupWaitMs
        const poll = setInterval(() => {
          if (!isGroupAliveFn(pgid)) {
            clearInterval(poll)
            resolve(outcome)
            return
          }
          if (Date.now() >= waitDeadline) {
            clearInterval(poll)
            resolve({ ...outcome, code: 124, cleanupIncomplete: true, pgid })
          }
        }, 10)
        return
      }
      resolve(outcome)
    }

    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.message}\n`))
      settleAfterGroupExit({
        code: 1,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      })
    })
    child.on('close', (code, signal) => {
      settleAfterGroupExit({
        code: timedOut ? 124 : (code ?? (signal ? 1 : 0)),
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      })
    })
  })
}

function skipLines(output) {
  return output.split(/\r?\n/).filter((line) => /\bSKIP\b/.test(line.trim()))
}

export async function runChecks({
  scriptNames,
  scripts,
  cwd = repoRoot,
  jobs = defaultJobs(),
  env = process.env,
  dependencies = SCRIPT_DEPENDENCIES,
  firstPhase = FIRST_PHASE_SCRIPTS,
  exclusive = EXCLUSIVE_SCRIPTS,
  splittable = SPLITTABLE_SCRIPTS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  cleanupWaitMs = DEFAULT_CLEANUP_WAIT_MS,
  isGroupAliveFn = isGroupAlive,
  log = (line) => console.log(line),
  logError = (line) => console.error(line),
}) {
  const tasks = planCheckTasks(scriptNames, scripts, { dependencies, firstPhase, exclusive, splittable })
  const startedAt = Date.now()
  const binDir = path.join(cwd, 'node_modules', '.bin')
  const taskEnv = {
    ...env,
    PATH: env.PATH ? `${binDir}${path.delimiter}${env.PATH}` : binDir,
  }

  // Track completion of every task belonging to a given scriptName so dependents wait for all parts of it.
  const tasksByScript = new Map()
  for (const task of tasks) {
    const list = tasksByScript.get(task.scriptName) ?? []
    list.push(task.id)
    tasksByScript.set(task.scriptName, list)
  }

  const state = new Map(tasks.map((task) => [task.id, 'pending']))
  const runningTasks = new Map()
  const results = []
  const activeChildren = new Set()
  /** POSIX PGID -> check name, kept tracked until `isGroupAliveFn(pgid)` confirms ESRCH, even if the shell exits first. */
  const trackedGroups = new Map()
  let runningExclusive = false
  let aborted = false
  let shuttingDown = false
  let finishShutdown
  let clearShutdownTimers

  const pruneDeadGroups = () => {
    for (const pgid of trackedGroups.keys()) {
      if (!isGroupAliveFn(pgid)) trackedGroups.delete(pgid)
    }
  }

  const reportIncompleteCleanup = () => {
    pruneDeadGroups()
    for (const [pgid, name] of trackedGroups) {
      logError(`cleanup incomplete: ${name} (pgid ${pgid})`)
    }
  }

  const signalAll = (signal) => {
    for (const pgid of trackedGroups.keys()) {
      try { killGroup(pgid, signal) } catch { /* Best effort. */ }
    }
    for (const child of activeChildren) {
      if (!child.pid || !trackedGroups.has(child.pid)) killProcessTree(child, signal)
    }
  }

  const shutdown = (exitCode) => {
    aborted = true
    if (shuttingDown) {
      // A second Ctrl-C / signal escalates immediately and forces exit so an unkillable group cannot trap the terminal.
      signalAll('SIGKILL')
      clearShutdownTimers?.()
      reportIncompleteCleanup()
      process.exit(exitCode)
    }
    shuttingDown = true
    pruneDeadGroups()
    if (activeChildren.size === 0 && trackedGroups.size === 0) process.exit(exitCode)
    // Use SIGTERM for detached process groups so non-interactive shell descendants (which ignore SIGINT) stop too.
    signalAll('SIGTERM')
    let cleanupDeadline
    const stopTimers = () => {
      clearInterval(poll)
      clearTimeout(deadline)
      if (cleanupDeadline) clearTimeout(cleanupDeadline)
    }
    clearShutdownTimers = stopTimers
    const tryFinish = () => {
      pruneDeadGroups()
      if (activeChildren.size === 0 && trackedGroups.size === 0) {
        stopTimers()
        process.exit(exitCode)
      }
    }
    const deadline = setTimeout(() => {
      signalAll('SIGKILL')
      tryFinish()
      cleanupDeadline = setTimeout(() => {
        stopTimers()
        reportIncompleteCleanup()
        process.exit(exitCode)
      }, cleanupWaitMs)
    }, killGraceMs)
    finishShutdown = tryFinish
    const poll = setInterval(tryFinish, 15)
  }
  const onSigInt = () => shutdown(130)
  const onSigTerm = () => shutdown(143)
  process.on('SIGINT', onSigInt)
  process.on('SIGTERM', onSigTerm)

  const heartbeat = heartbeatMs > 0
    ? setInterval(() => {
      if (runningTasks.size === 0) return
      const now = Date.now()
      const active = [...runningTasks.values()]
        .sort((a, b) => a.startedAt - b.startedAt)
        .map(({ task, startedAt: taskStart }) => `${task.name} (${formatSeconds(now - taskStart)})`)
        .join(', ')
      log(`Still running (${runningTasks.size}) after ${formatSeconds(now - startedAt)}: ${active}`)
    }, heartbeatMs)
    : undefined
  heartbeat?.unref?.()

  const scriptStatus = (name) => {
    const ids = tasksByScript.get(name) ?? []
    if (ids.some((id) => state.get(id) === 'failed' || state.get(id) === 'skipped')) return 'failed'
    if (ids.every((id) => state.get(id) === 'passed')) return 'passed'
    return 'pending'
  }

  const firstPhasePending = () => tasks.some((task) => task.firstPhase && (state.get(task.id) === 'pending' || state.get(task.id) === 'running'))

  log(`Running ${tasks.length} checks (jobs=${jobs})...`)

  try {
    await new Promise((resolveAll) => {
      const schedule = () => {
        pruneDeadGroups()

        // First mark any pending tasks whose dependency failed as skipped.
        let changed = true
        while (changed) {
          changed = false
          for (const task of tasks) {
            if (state.get(task.id) !== 'pending') continue
            const failedDep = task.afterScripts.find((dep) => scriptStatus(dep) === 'failed')
            if (failedDep) {
              state.set(task.id, 'skipped')
              results.push({ task, status: 'skipped', code: 1, durationMs: 0, output: `Blocked by failed ${failedDep}` })
              log(`SKIP ${task.name} (blocked by failed ${failedDep})`)
              changed = true
            }
          }
        }

        const isReady = (task) => state.get(task.id) === 'pending' && task.afterScripts.every((dep) => scriptStatus(dep) === 'passed')

        // Phase 1: run first-phase build tasks serially before anything else starts.
        if (firstPhasePending()) {
          if (runningTasks.size > 0) return
          const nextFirst = tasks.find((task) => task.firstPhase && isReady(task))
          if (nextFirst) {
            launch(nextFirst, true)
            return
          }
        }

        const ready = tasks.filter((task) => !task.firstPhase && isReady(task))
        if (ready.length === 0 && runningTasks.size === 0) {
          resolveAll()
          return
        }

        if (runningExclusive) return

        // Phase 2: run normal checks in parallel up to the bounded pool size.
        const readyParallel = ready.filter((task) => !task.exclusive).sort((a, b) => b.priority - a.priority)
        if (readyParallel.length > 0) {
          for (const task of readyParallel) {
            if (runningTasks.size >= jobs) break
            launch(task, false)
          }
          return
        }

        // Phase 3: once parallel checks have drained, run exclusive checks one at a time.
        const readyExclusive = ready.find((task) => task.exclusive)
        if (readyExclusive && runningTasks.size === 0) {
          launch(readyExclusive, true)
        }
      }

      const launch = (task, isSerial) => {
        state.set(task.id, 'running')
        runningTasks.set(task.id, { task, startedAt: Date.now() })
        if (isSerial) runningExclusive = true
        let spawnedChild

        void runCommand(task.command, {
          cwd,
          env: taskEnv,
          timeoutMs,
          killGraceMs,
          cleanupWaitMs,
          isGroupAliveFn,
          onSpawn: (child) => {
            spawnedChild = child
            activeChildren.add(child)
            if (useProcessGroups && child.pid) trackedGroups.set(child.pid, task.name)
          },
        }).then((outcome) => {
          if (spawnedChild) {
            activeChildren.delete(spawnedChild)
            if (!aborted && spawnedChild.pid && !isGroupAliveFn(spawnedChild.pid)) trackedGroups.delete(spawnedChild.pid)
          }
          runningTasks.delete(task.id)
          if (isSerial) runningExclusive = false
          if (aborted) {
            finishShutdown?.()
            return
          }
          const passed = outcome.code === 0
          state.set(task.id, passed ? 'passed' : 'failed')
          results.push({ task, status: passed ? 'passed' : 'failed', ...outcome })
          if (passed) {
            log(`PASS ${task.name} (${formatSeconds(outcome.durationMs)})`)
            for (const line of skipLines(outcome.output)) log(`  ${line.trim()}`)
          } else {
            const detail = outcome.timedOut ? `timed out, ${formatSeconds(outcome.durationMs)}` : `exit ${outcome.code}, ${formatSeconds(outcome.durationMs)}`
            logError(`FAIL ${task.name} (${detail})`)
            if (outcome.cleanupIncomplete && outcome.pgid !== undefined) {
              logError(`cleanup incomplete: ${task.name} (pgid ${outcome.pgid})`)
            }
            const trimmed = outcome.output.trimEnd()
            if (trimmed) {
              logError(`--- ${task.name} output ---`)
              logError(trimmed)
              logError(`--- end ${task.name} ---`)
            }
          }
          schedule()
        })
      }

      schedule()
    })
  } finally {
    if (heartbeat) clearInterval(heartbeat)
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
  }

  const passed = results.filter((item) => item.status === 'passed')
  const failed = results.filter((item) => item.status === 'failed')
  const skipped = results.filter((item) => item.status === 'skipped')
  const totalMs = Date.now() - startedAt
  const skipSummary = skipped.length > 0 ? `, ${skipped.length} skipped` : ''
  const summary = `Checks: ${passed.length} passed, ${failed.length} failed${skipSummary} in ${formatSeconds(totalMs)} (jobs=${jobs})`
  if (failed.length > 0 || skipped.length > 0) {
    logError(summary)
    logError('Failed checks:')
    for (const item of failed) {
      logError(`- ${item.task.name} (${item.timedOut ? 'timed out' : `exit ${item.code}`})`)
    }
    for (const item of skipped) logError(`- ${item.task.name} (${item.output})`)
  } else {
    log(summary)
  }

  return { ok: failed.length === 0 && skipped.length === 0, passed, failed, skipped, totalMs }
}

function parseArgs(argv) {
  let jobsArg = process.env.CHECK_JOBS
  const scriptNames = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--jobs' || arg === '-j') {
      jobsArg = argv[++i]
      if (jobsArg === undefined) throw new Error('Missing value for --jobs')
    } else if (arg.startsWith('--jobs=')) {
      jobsArg = arg.slice('--jobs='.length)
    } else {
      scriptNames.push(arg)
    }
  }
  return {
    jobs: parseJobs(jobsArg),
    heartbeatMs: parseNonNegativeInt(process.env.CHECK_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS, 'CHECK_HEARTBEAT_MS'),
    timeoutMs: parseNonNegativeInt(process.env.CHECK_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 'CHECK_TIMEOUT_MS'),
    scriptNames,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { jobs, heartbeatMs, timeoutMs, scriptNames } = parseArgs(process.argv.slice(2))
    if (scriptNames.length === 0) {
      console.error('Usage: node scripts/run-checks.mjs [--jobs N] <script-name> [...]')
      process.exit(1)
    }
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    const result = await runChecks({ scriptNames, scripts: pkg.scripts ?? {}, jobs, heartbeatMs, timeoutMs })
    process.exit(result.ok ? 0 : 1)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
