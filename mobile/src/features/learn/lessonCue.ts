import type { DrawingLessonStep, LessonStroke } from '../../../../shared/lessons/drawingLessons'

/**
 * The timing side of a lesson step: one short demonstration stroke and one spoken cue per visit, while the canvas
 * takes ink from the first touch. Pure, so a fake clock and a stubbed speech module can drive it (see
 * scripts/lesson-cue-check.ts). The screen owns the step; this only answers three questions:
 *
 * - Is the demonstration still showing? It yields by itself when it ends, after a fixed hold for the still example,
 *   when the child starts a stroke, or when the app leaves the foreground. Only a callback for the demonstration
 *   showing now can end it.
 * - Should the cue be spoken? Once per visit, only when sound is on, only from `show`. No callback, timer or repeat
 *   of the same visit speaks again, and nothing here ever changes the step.
 * - Which step owns a finished stroke? The step showing when the finger went down, even if Next, Skip, Back or
 *   Replay ran before it lifted.
 */

export type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void }

/** Speaks a line if the app can speak now (focused and in the foreground). False when it did not speak. */
export type SpeakCue = (line: string) => boolean

export type CueView = {
  /** One per step visit: a new step, Back, Replay or reopening. */
  visit: string | undefined
  /** One per demonstration: a new visit, or switching between the moving and the still example. */
  demo: string | undefined
  step: number
  playing: boolean
}

export type ShowCue = {
  visit: string
  step: number
  say: string
  still: boolean
  sound: boolean
  /** How long the demonstration runs before it yields by itself. */
  demoMs: number
  speak: SpeakCue
}

/** The still example stays this long unless the child starts drawing first. */
export const stillHoldMs = 1800
/** Extra time a moving demonstration gets for its own finish callback before the clock ends it. */
export const finishGraceMs = 400

const announceMs = 200
const leadMs = 250
const minimumStrokeMs = 250
const maximumStrokeMs = 1400
const pencilSpeed = 430 // Document units per second, as the earlier full demonstration drew.

export type DemoStroke = LessonStroke & { start: number; duration: number }

/** The one short stroke a step shows: its first stroke, sped up so a long body line still takes under 1.5 s. */
export function demoTimeline(step: Pick<DrawingLessonStep, 'strokes'>) {
  const first = step.strokes[0]
  if (!first) return { stroke: undefined, end: 0 }
  const duration = Math.min(maximumStrokeMs, Math.max(minimumStrokeMs, first.len / pencilSpeed * 1000))
  const stroke: DemoStroke = { ...first, start: leadMs + announceMs, duration }
  return { stroke, end: stroke.start + duration + 100 }
}

export function createLessonCue(timers: Timers) {
  let view: CueView = { visit: undefined, demo: undefined, step: 0, playing: false }
  let spoken: string | undefined
  let timer: unknown
  // The step showing when the latest stroke started. The canvas draws one stroke at a time and sends its start
  // before its one end (a commit or a cancel), so the next end always belongs to the latest start.
  let owner: number | undefined
  const listeners = new Set<() => void>()

  function set(next: Partial<CueView>) {
    view = { ...view, ...next }
    for (const listener of listeners) listener()
  }

  function clearTimer() {
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = undefined
  }

  function yieldDemo(demo: string | undefined) {
    if (demo === undefined || demo !== view.demo || !view.playing) return
    clearTimer()
    set({ playing: false })
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    view: () => view,

    /**
     * Shows a step. A new visit speaks its cue once (if sound is on) and plays the demonstration; a new demo key on
     * the same visit (the still example turned on or off) plays the demonstration again without speaking. Showing
     * the same visit and demo again changes nothing.
     */
    show({ visit, step, say, still, sound, demoMs, speak }: ShowCue) {
      const demo = `${visit}/${still ? 'still' : 'moving'}`
      if (visit === view.visit && demo === view.demo) return
      const newVisit = visit !== view.visit
      clearTimer()
      set({ visit, demo, step, playing: true })
      if (newVisit && sound && spoken !== visit && speak(say)) spoken = visit
      timer = timers.setTimeout(() => {
        timer = undefined
        yieldDemo(demo)
      }, still ? stillHoldMs : demoMs + finishGraceMs)
    },

    /** The moving demonstration drew its stroke. A late finish from an earlier demonstration is ignored. */
    demoFinished(demo: string) {
      yieldDemo(demo)
    },

    /** A finger went down on the canvas: this stroke belongs to the step showing now, and the demonstration yields. */
    strokeStarted() {
      owner = view.step
      yieldDemo(view.demo)
    },

    /**
     * The started stroke was withdrawn without a commit (a pinch, a palm under the Pencil, a system cancel). Its step
     * is forgotten, so a later commit with no start of its own (a fill) belongs to the step showing then.
     */
    strokeCancelled() {
      owner = undefined
    },

    /** The step a finished stroke belongs to. A stroke with no start (a fill) belongs to the step showing now. */
    strokeEnded() {
      const step = owner ?? view.step
      owner = undefined
      return step
    },

    /** The app left the foreground or the lesson finished: the demonstration ends and does not come back by itself. */
    suspend() {
      yieldDemo(view.demo)
    },

    /** The player unmounted: no clock is left running. Subscribers leave through their own unsubscribe. */
    dispose() {
      clearTimer()
    },
  }
}

export type LessonCue = ReturnType<typeof createLessonCue>
