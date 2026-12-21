import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Scripts whose `&&` steps are ordered and must run as one unit. */
const ATOMIC_SCRIPTS = new Set(['build'])

/** Explicit task dependencies by script name (only enforced when the dependency is part of this run). */
const SCRIPT_DEPENDENCIES = {
  'check:privacy-static': ['build'],
}

/** Heavy tasks prioritized first so long jobs do not form a sequential tail at the end of the pool. */
const PRIORITY_PATTERNS = [
  /^lint$/,
  /^build$/,
  /lesson-artwork-fuzz-check\.ts$/,
  /recently-deleted-check\.ts$/,
  /drawing-restore-check\.ts$/,
  /drawing-backup-check\.ts$/,
  /side-fit-check\.ts$/,
  /^mobile:typecheck$/,
  /^mobile:doctor$/,
  /lesson-recovery-check\.ts$/,
  /paper-native-check\.sh$/,
  /upright-native-check\.sh$/,
  /page-finder-check\.sh$/,
  /postcard-native-check\.sh$/,
  /clear-all-check\.ts$/,
]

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
 * Expands requested package.json script names into runnable tasks, preserving ordering dependencies
 * and marking CPU-timing-sensitive `--jitless` checks as exclusive so they run without contention.
 */
export function planCheckTasks(scriptNames, scripts, { dependencies = SCRIPT_DEPENDENCIES, atomic = ATOMIC_SCRIPTS } = {}) {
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
    const segments = atomic.has(scriptName) ? [command] : splitIndependentAndChain(command)
    const deps = (dependencies[scriptName] ?? []).filter((dep) => requested.has(dep))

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
        exclusive: /(?:^|\s)--jitless(?:\s|$)/.test(segment),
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

function runCommand(command, { cwd, env, onSpawn }) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    onSpawn?.(child)
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.message}\n`))
      resolve({
        code: 1,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      })
    })
    child.on('close', (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : 0),
        signal,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      })
    })
  })
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`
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
  atomic = ATOMIC_SCRIPTS,
  log = (line) => console.log(line),
  logError = (line) => console.error(line),
}) {
  const tasks = planCheckTasks(scriptNames, scripts, { dependencies, atomic })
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
  const results = []
  const activeChildren = new Set()
  let runningCount = 0
  let runningExclusive = false

  const forwardSignal = (signal) => {
    for (const child of activeChildren) {
      try { child.kill(signal) } catch { /* Already exited. */ }
    }
  }
  const onSigInt = () => { forwardSignal('SIGINT'); process.exit(130) }
  const onSigTerm = () => { forwardSignal('SIGTERM'); process.exit(143) }
  process.on('SIGINT', onSigInt)
  process.on('SIGTERM', onSigTerm)

  const scriptStatus = (name) => {
    const ids = tasksByScript.get(name) ?? []
    if (ids.some((id) => state.get(id) === 'failed' || state.get(id) === 'skipped')) return 'failed'
    if (ids.every((id) => state.get(id) === 'passed')) return 'passed'
    return 'pending'
  }

  log(`Running ${tasks.length} checks (jobs=${jobs})...`)

  try {
    await new Promise((resolveAll) => {
      const schedule = () => {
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

        const ready = tasks
          .filter((task) => state.get(task.id) === 'pending' && task.afterScripts.every((dep) => scriptStatus(dep) === 'passed'))
          .sort((a, b) => Number(b.exclusive) - Number(a.exclusive) || b.priority - a.priority)

        if (ready.length === 0 && runningCount === 0) {
          resolveAll()
          return
        }

        // If an exclusive task is ready, wait for the pool to drain, then run it solo.
        const readyExclusive = ready.find((task) => task.exclusive)
        if (readyExclusive) {
          if (runningCount === 0) launch(readyExclusive)
          return
        }

        if (runningExclusive) return

        for (const task of ready) {
          if (runningCount >= jobs) break
          if (task.exclusive) continue
          launch(task)
        }
      }

      const launch = (task) => {
        state.set(task.id, 'running')
        runningCount += 1
        if (task.exclusive) runningExclusive = true

        void runCommand(task.command, {
          cwd,
          env: taskEnv,
          onSpawn: (child) => activeChildren.add(child),
        }).then((outcome) => {
          for (const child of activeChildren) {
            if (child.exitCode !== null || child.signalCode !== null) activeChildren.delete(child)
          }
          runningCount -= 1
          if (task.exclusive) runningExclusive = false
          const passed = outcome.code === 0
          state.set(task.id, passed ? 'passed' : 'failed')
          results.push({ task, status: passed ? 'passed' : 'failed', ...outcome })
          if (passed) {
            log(`PASS ${task.name} (${formatSeconds(outcome.durationMs)})`)
            for (const line of skipLines(outcome.output)) log(`  ${line.trim()}`)
          } else {
            logError(`FAIL ${task.name} (exit ${outcome.code}, ${formatSeconds(outcome.durationMs)})`)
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
    for (const item of failed) logError(`- ${item.task.name} (exit ${item.code})`)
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
  return { jobs: parseJobs(jobsArg), scriptNames }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { jobs, scriptNames } = parseArgs(process.argv.slice(2))
    if (scriptNames.length === 0) {
      console.error('Usage: node scripts/run-checks.mjs [--jobs N] <script-name> [...]')
      process.exit(1)
    }
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
    const result = await runChecks({ scriptNames, scripts: pkg.scripts ?? {}, jobs })
    process.exit(result.ok ? 0 : 1)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
