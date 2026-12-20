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
