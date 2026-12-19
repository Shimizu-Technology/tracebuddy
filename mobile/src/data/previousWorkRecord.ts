// Reading one stored drawing record: what counts as readable, and the error that says it isn't. previousWork.ts
// re-exports these, so existing imports keep working.
import { normalizeSavedPracticeSession } from '../../practiceStorageModel'
import type { SavedPracticeSession } from '../../practiceStorageModel'

export class UnreadableDrawingRecordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnreadableDrawingRecordError'
  }
}

// Match by name as well as class: a module loaded twice (tsx, Metro fast
// refresh) has two copies of the class, and instanceof fails across them.
export function isUnreadableDrawingRecordError(error: unknown): error is UnreadableDrawingRecordError {
  return error instanceof Error && error.name === 'UnreadableDrawingRecordError'
}

export function parsePreviousWorkSession(rawSession: string | null) {
  if (rawSession === null) return null
  let value: unknown
  try { value = JSON.parse(rawSession) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new UnreadableDrawingRecordError('Saved drawing is not valid JSON')
  }
  return normalizePreviousWorkSession(value)
}

export function normalizePreviousWorkSession(value: unknown) {
  if (value === null) return null // A tombstone written by an older 2.0 lesson restart.
  const session = normalizeSavedPracticeSession(value)
  const raw = value as Partial<SavedPracticeSession>
  if (!session || (raw.strokes !== undefined && (!Array.isArray(raw.strokes) || raw.strokes.length !== session.strokes.length))
    || (raw.stickers !== undefined && (!Array.isArray(raw.stickers) || raw.stickers.length !== session.stickers.length))
    // A paper photo the normalizer can't read would otherwise vanish and its file be swept as unused.
    || (raw.paperPhoto !== undefined && !session.paperPhoto)) {
    throw new UnreadableDrawingRecordError('Saved drawing has unreadable content')
  }
  return session
}

export function parseRecord(raw: string, id: string, allowTombstone: boolean) {
  const session = parsePreviousWorkSession(raw)
  if (!session && !allowTombstone) throw new UnreadableDrawingRecordError('Drawing file has no drawing')
  if (session && session.sessionId !== id) throw new UnreadableDrawingRecordError('Drawing ID does not match its record')
  return session
}
