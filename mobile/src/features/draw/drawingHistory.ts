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
 * Clearing one step removes only that step's strokes as a single undoable edit with per-step Redo;
 * any new edit on that step discards its Redo, and other steps are never touched.
 * Restoring strokes puts them back in their original order relative to surviving strokes and
 * strokes held in other steps' history.
 */
export type LessonStepUndoEntry =
  | { kind: 'stroke' }
  | { kind: 'clear'; removed: readonly PracticeStroke[] }

export type LessonStepRedoEntry =
  | { kind: 'stroke'; removed: PracticeStroke }
  | { kind: 'clear' }

export type LessonStepHistory = {
  undo: readonly LessonStepUndoEntry[]
  redo: readonly LessonStepRedoEntry[]
}

export type LessonEditHistory = {
  readonly byStep: Readonly<Record<number, LessonStepHistory>>
  readonly order: readonly PracticeStroke[]
}

export const emptyLessonStepHistory: LessonStepHistory = { undo: [], redo: [] }
export const emptyLessonEditHistory: LessonEditHistory = { byStep: {}, order: [] }

export function lessonStepHistory(history: LessonEditHistory, step: number): LessonStepHistory {
  return history.byStep[step] ?? emptyLessonStepHistory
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

function mergeStrokeOrder(order: readonly PracticeStroke[], strokes: readonly PracticeStroke[]): PracticeStroke[] {
  const known = new Set(order)
  if (strokes.every((stroke) => known.has(stroke))) return [...order]
  const next = [...order]
  for (let i = 0; i < strokes.length; i += 1) {
    const stroke = strokes[i]
    if (known.has(stroke)) continue
    known.add(stroke)
    let insertAt = next.length
    for (let after = i + 1; after < strokes.length; after += 1) {
      const idx = next.indexOf(strokes[after])
      if (idx !== -1) {
        insertAt = idx
        break
      }
    }
    next.splice(insertAt, 0, stroke)
  }
  return next
}

function pruneStrokeOrder(
  order: readonly PracticeStroke[],
  byStep: Readonly<Record<number, LessonStepHistory>>,
  liveStrokes: readonly PracticeStroke[],
): PracticeStroke[] {
  if (Object.keys(byStep).length === 0) return []
  const reachable = new Set<PracticeStroke>(liveStrokes)
  for (const stepHistory of Object.values(byStep)) {
    for (const entry of stepHistory.undo) {
      if (entry.kind === 'clear') {
        for (const stroke of entry.removed) reachable.add(stroke)
      }
    }
    for (const entry of stepHistory.redo) {
      if (entry.kind === 'stroke') reachable.add(entry.removed)
    }
  }
  return order.filter((stroke) => reachable.has(stroke))
}

function restoreStrokesInOrder(
  strokes: readonly PracticeStroke[],
  restored: readonly PracticeStroke[],
  order: readonly PracticeStroke[],
): PracticeStroke[] {
  const rank = new Map<PracticeStroke, number>()
  for (let index = 0; index < order.length; index += 1) {
    if (!rank.has(order[index])) rank.set(order[index], index)
  }
  return [...strokes, ...restored]
    .map((stroke, tie) => ({ stroke, rank: rank.get(stroke) ?? order.length + tie, tie }))
    .sort((a, b) => (a.rank - b.rank) || (a.tie - b.tie))
    .map(({ stroke }) => stroke)
}

function withLessonStepHistory(
  history: LessonEditHistory,
  step: number,
  next: LessonStepHistory,
  order?: readonly PracticeStroke[],
  liveStrokes?: readonly PracticeStroke[],
): LessonEditHistory {
  let byStep: Readonly<Record<number, LessonStepHistory>>
  if (next.undo.length === 0 && next.redo.length === 0) {
    if (step in history.byStep) {
      const rest = { ...history.byStep }
      delete rest[step]
      byStep = rest
    } else {
      byStep = history.byStep
    }
  } else {
    byStep = { ...history.byStep, [step]: next }
  }
  const baseOrder = order ?? history.order
  const nextOrder = liveStrokes ? pruneStrokeOrder(baseOrder, byStep, liveStrokes) : baseOrder
  if (byStep === history.byStep && nextOrder === history.order) return history
  return { byStep, order: nextOrder }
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
    if (added.lessonStep === undefined) {
      if (Object.keys(history.byStep).length === 0) return history
      const merged = mergeStrokeOrder(mergeStrokeOrder(history.order, prevStrokes), nextStrokes)
      return { byStep: history.byStep, order: pruneStrokeOrder(merged, history.byStep, nextStrokes) }
    }
    const mergedOrder = mergeStrokeOrder(mergeStrokeOrder(history.order, prevStrokes), nextStrokes)
    const current = lessonStepHistory(history, added.lessonStep)
    return withLessonStepHistory(
      history,
      added.lessonStep,
      { undo: [...current.undo, { kind: 'stroke' }], redo: [] },
      mergedOrder,
      nextStrokes,
    )
  }
  const steps = new Set<number>()
  for (const key of Object.keys(history.byStep)) steps.add(Number(key))
  for (const stroke of prevStrokes) if (stroke.lessonStep !== undefined) steps.add(stroke.lessonStep)
  for (const stroke of nextStrokes) if (stroke.lessonStep !== undefined) steps.add(stroke.lessonStep)
  let updated = history
  for (const step of steps) {
    const before = prevStrokes.filter((stroke) => stroke.lessonStep === step)
    const after = nextStrokes.filter((stroke) => stroke.lessonStep === step)
    const same = before.length === after.length && before.every((stroke, index) => stroke === after[index])
    if (!same) updated = withLessonStepHistory(updated, step, emptyLessonStepHistory)
  }
  const nextOrder = pruneStrokeOrder(mergeStrokeOrder(updated.order, nextStrokes), updated.byStep, nextStrokes)
  return updated.byStep === history.byStep && nextOrder === history.order
    ? history
    : { byStep: updated.byStep, order: nextOrder }
}

export function clearLessonStepStrokes(
  strokes: readonly PracticeStroke[],
  step: number,
  history: LessonEditHistory,
): { strokes: PracticeStroke[]; history: LessonEditHistory; changed: boolean } {
  const removed = strokes.filter((stroke) => stroke.lessonStep === step)
  if (removed.length === 0) {
    return { strokes: [...strokes], history, changed: false }
  }
  const mergedOrder = mergeStrokeOrder(history.order, strokes)
  const nextStrokes = strokes.filter((stroke) => stroke.lessonStep !== step)
  const current = lessonStepHistory(history, step)
  return {
    strokes: nextStrokes,
    history: withLessonStepHistory(
      history,
      step,
      { undo: [...current.undo, { kind: 'clear', removed }], redo: [] },
      mergedOrder,
      nextStrokes,
    ),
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
    const mergedOrder = mergeStrokeOrder(history.order, strokes)
    const nextStrokes = restoreStrokesInOrder(strokes, top.removed, mergedOrder)
    return {
      strokes: nextStrokes,
      history: withLessonStepHistory(
        history,
        step,
        { undo: current.undo.slice(0, -1), redo: [...current.redo, { kind: 'clear' }] },
        mergedOrder,
        nextStrokes,
      ),
      changed: true,
    }
  }
  const last = strokes.findLastIndex((stroke) => stroke.lessonStep === step)
  if (last === -1) {
    return { strokes: [...strokes], history, changed: false }
  }
  const mergedOrder = mergeStrokeOrder(history.order, strokes)
  const removed = strokes[last]
  const nextStrokes = [...strokes.slice(0, last), ...strokes.slice(last + 1)]
  return {
    strokes: nextStrokes,
    history: withLessonStepHistory(
      history,
      step,
      {
        undo: top?.kind === 'stroke' ? current.undo.slice(0, -1) : current.undo,
        redo: [...current.redo, { kind: 'stroke', removed }],
      },
      mergedOrder,
      nextStrokes,
    ),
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
  const mergedOrder = mergeStrokeOrder(history.order, strokes)
  if (top.kind === 'clear') {
    const removed = strokes.filter((stroke) => stroke.lessonStep === step)
    if (removed.length === 0) {
      return {
        strokes: [...strokes],
        history: withLessonStepHistory(
          history,
          step,
          { undo: current.undo, redo: current.redo.slice(0, -1) },
          mergedOrder,
          strokes,
        ),
        changed: false,
      }
    }
    const nextStrokes = strokes.filter((stroke) => stroke.lessonStep !== step)
    return {
      strokes: nextStrokes,
      history: withLessonStepHistory(
        history,
        step,
        { undo: [...current.undo, { kind: 'clear', removed }], redo: current.redo.slice(0, -1) },
        mergedOrder,
        nextStrokes,
      ),
      changed: true,
    }
  }
  const nextStrokes = restoreStrokesInOrder(strokes, [top.removed], mergedOrder)
  return {
    strokes: nextStrokes,
    history: withLessonStepHistory(
      history,
      step,
      { undo: [...current.undo, { kind: 'stroke' }], redo: current.redo.slice(0, -1) },
      mergedOrder,
      nextStrokes,
    ),
    changed: true,
  }
}
