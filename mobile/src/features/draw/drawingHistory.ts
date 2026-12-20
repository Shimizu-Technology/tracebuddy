import type { PracticeStroke } from '../../../practiceStorageModel'

/**
 * Session-scoped undo/redo state for drawing marks.
 * Undone strokes live in memory for this open session only; any new edit clears Redo.
 */
export type DrawingHistory = {
  redo: readonly PracticeStroke[]
}

export const emptyDrawingHistory: DrawingHistory = { redo: [] }

export function canRedoHistory(history: DrawingHistory) {
  return history.redo.length > 0
}

export function applyNewStroke(strokes: readonly PracticeStroke[], stroke: PracticeStroke): {
  strokes: PracticeStroke[]
  history: DrawingHistory
} {
  return {
    strokes: [...strokes, stroke],
    history: emptyDrawingHistory,
  }
}

export function undoLastStroke(strokes: readonly PracticeStroke[], history: DrawingHistory): {
  strokes: PracticeStroke[]
  history: DrawingHistory
  changed: boolean
} {
  if (strokes.length === 0) {
    return { strokes: [...strokes], history, changed: false }
  }
  const removed = strokes[strokes.length - 1]
  return {
    strokes: strokes.slice(0, -1),
    history: { redo: [...history.redo, removed] },
    changed: true,
  }
}

export function redoLastStroke(strokes: readonly PracticeStroke[], history: DrawingHistory): {
  strokes: PracticeStroke[]
  history: DrawingHistory
  changed: boolean
} {
  if (history.redo.length === 0) {
    return { strokes: [...strokes], history, changed: false }
  }
  const restored = history.redo[history.redo.length - 1]
  return {
    strokes: [...strokes, restored],
    history: { redo: history.redo.slice(0, -1) },
    changed: true,
  }
}

export function clearDrawingRedo(): DrawingHistory {
  return emptyDrawingHistory
}

/**
 * Session-scoped undo/redo state for guided lessons, keyed by `lessonStep`.
 * Clearing one step removes only that step's strokes as a single undoable edit with Redo;
 * any new edit on that step discards its Redo, and other steps are never touched.
 */
export type RemovedLessonStroke = {
  index: number
  stroke: PracticeStroke
}

export type LessonStepUndoEntry =
  | { kind: 'stroke' }
  | { kind: 'clear'; removed: readonly RemovedLessonStroke[] }

export type LessonStepRedoEntry =
  | { kind: 'stroke'; removed: RemovedLessonStroke }
  | { kind: 'clear' }

export type LessonStepHistory = {
  undo: readonly LessonStepUndoEntry[]
  redo: readonly LessonStepRedoEntry[]
}

export type LessonEditHistory = Readonly<Record<number, LessonStepHistory>>

export const emptyLessonStepHistory: LessonStepHistory = { undo: [], redo: [] }
export const emptyLessonEditHistory: LessonEditHistory = {}

export function lessonStepHistory(history: LessonEditHistory, step: number): LessonStepHistory {
  return history[step] ?? emptyLessonStepHistory
}

export function hasLessonStepStrokes(strokes: readonly PracticeStroke[], step: number) {
  return strokes.some((stroke) => stroke.lessonStep === step)
}

export function lessonStepUndoKind(
  strokes: readonly PracticeStroke[],
  step: number,
  history: LessonEditHistory,
): 'clear' | 'stroke' | null {
  const top = lessonStepHistory(history, step).undo.at(-1)
  if (top?.kind === 'clear' && top.removed.length > 0) return 'clear'
  return hasLessonStepStrokes(strokes, step) ? 'stroke' : null
}

export function lessonStepRedoKind(step: number, history: LessonEditHistory): 'clear' | 'stroke' | null {
  return lessonStepHistory(history, step).redo.at(-1)?.kind ?? null
}

export function canUndoLessonStep(strokes: readonly PracticeStroke[], step: number, history: LessonEditHistory) {
  return lessonStepUndoKind(strokes, step, history) !== null
}

export function canRedoLessonStep(step: number, history: LessonEditHistory) {
  return lessonStepRedoKind(step, history) !== null
}

function withLessonStepHistory(history: LessonEditHistory, step: number, next: LessonStepHistory): LessonEditHistory {
  if (next.undo.length === 0 && next.redo.length === 0) {
    if (!(step in history)) return history
    const rest = { ...history }
    delete rest[step]
    return rest
  }
  return { ...history, [step]: next }
}

export function recordLessonStrokeEdit(history: LessonEditHistory, step: number): LessonEditHistory {
  const current = lessonStepHistory(history, step)
  return withLessonStepHistory(history, step, {
    undo: [...current.undo, { kind: 'stroke' }],
    redo: [],
  })
}

export function syncLessonHistoryAfterChange(
  prevStrokes: readonly PracticeStroke[],
  nextStrokes: readonly PracticeStroke[],
  history: LessonEditHistory,
): LessonEditHistory {
  if (prevStrokes === nextStrokes) return history
  if (
    nextStrokes.length === prevStrokes.length + 1
    && prevStrokes.every((stroke, index) => stroke === nextStrokes[index])
  ) {
    const added = nextStrokes[nextStrokes.length - 1]
    return added.lessonStep === undefined ? history : recordLessonStrokeEdit(history, added.lessonStep)
  }
  const steps = new Set<number>()
  for (const key of Object.keys(history)) steps.add(Number(key))
  for (const stroke of prevStrokes) if (stroke.lessonStep !== undefined) steps.add(stroke.lessonStep)
  for (const stroke of nextStrokes) if (stroke.lessonStep !== undefined) steps.add(stroke.lessonStep)
  let updated = history
  for (const step of steps) {
    const before = prevStrokes.filter((stroke) => stroke.lessonStep === step)
    const after = nextStrokes.filter((stroke) => stroke.lessonStep === step)
    const same = before.length === after.length && before.every((stroke, index) => stroke === after[index])
    if (!same) updated = withLessonStepHistory(updated, step, emptyLessonStepHistory)
  }
  return updated
}

function collectLessonStepStrokes(strokes: readonly PracticeStroke[], step: number): RemovedLessonStroke[] {
  const removed: RemovedLessonStroke[] = []
  for (let index = 0; index < strokes.length; index += 1) {
    const stroke = strokes[index]
    if (stroke.lessonStep === step) removed.push({ index, stroke })
  }
  return removed
}

export function clearLessonStepStrokes(
  strokes: readonly PracticeStroke[],
  step: number,
  history: LessonEditHistory,
): { strokes: PracticeStroke[]; history: LessonEditHistory; changed: boolean } {
  const removed = collectLessonStepStrokes(strokes, step)
  if (removed.length === 0) {
    return { strokes: [...strokes], history, changed: false }
  }
  const current = lessonStepHistory(history, step)
  return {
    strokes: strokes.filter((stroke) => stroke.lessonStep !== step),
    history: withLessonStepHistory(history, step, {
      undo: [...current.undo, { kind: 'clear', removed }],
      redo: [],
    }),
    changed: true,
  }
}

export function undoLessonStepEdit(
  strokes: readonly PracticeStroke[],
  step: number,
  history: LessonEditHistory,
): { strokes: PracticeStroke[]; history: LessonEditHistory; changed: boolean } {
  const current = lessonStepHistory(history, step)
  const top = current.undo.at(-1)
  if (top?.kind === 'clear' && top.removed.length > 0) {
    const nextStrokes = [...strokes]
    for (const { index, stroke } of top.removed) {
      nextStrokes.splice(Math.min(index, nextStrokes.length), 0, stroke)
    }
    return {
      strokes: nextStrokes,
      history: withLessonStepHistory(history, step, {
        undo: current.undo.slice(0, -1),
        redo: [...current.redo, { kind: 'clear' }],
      }),
      changed: true,
    }
  }
  const last = strokes.findLastIndex((stroke) => stroke.lessonStep === step)
  if (last === -1) {
    return { strokes: [...strokes], history, changed: false }
  }
  const removed: RemovedLessonStroke = { index: last, stroke: strokes[last] }
  return {
    strokes: [...strokes.slice(0, last), ...strokes.slice(last + 1)],
    history: withLessonStepHistory(history, step, {
      undo: top?.kind === 'stroke' ? current.undo.slice(0, -1) : current.undo,
      redo: [...current.redo, { kind: 'stroke', removed }],
    }),
    changed: true,
  }
}

export function redoLessonStepEdit(
  strokes: readonly PracticeStroke[],
  step: number,
  history: LessonEditHistory,
): { strokes: PracticeStroke[]; history: LessonEditHistory; changed: boolean } {
  const current = lessonStepHistory(history, step)
  const top = current.redo.at(-1)
  if (!top) {
    return { strokes: [...strokes], history, changed: false }
  }
  if (top.kind === 'clear') {
    const removed = collectLessonStepStrokes(strokes, step)
    if (removed.length === 0) {
      return {
        strokes: [...strokes],
        history: withLessonStepHistory(history, step, {
          undo: current.undo,
          redo: current.redo.slice(0, -1),
        }),
        changed: false,
      }
    }
    return {
      strokes: strokes.filter((stroke) => stroke.lessonStep !== step),
      history: withLessonStepHistory(history, step, {
        undo: [...current.undo, { kind: 'clear', removed }],
        redo: current.redo.slice(0, -1),
      }),
      changed: true,
    }
  }
  const nextStrokes = [...strokes]
  nextStrokes.splice(Math.min(top.removed.index, nextStrokes.length), 0, top.removed.stroke)
  return {
    strokes: nextStrokes,
    history: withLessonStepHistory(history, step, {
      undo: [...current.undo, { kind: 'stroke' }],
      redo: current.redo.slice(0, -1),
    }),
    changed: true,
  }
}
