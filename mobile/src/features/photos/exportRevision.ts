import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { contentHash } from './photoSaveFlow'
import type { PhotoItem } from './photoSaveFlow'

const revisions = new WeakMap<object, string>()

/**
 * The revision a saved drawing's approval is bound to. It covers every field of the session (ink, stickers and their
 * image references, the picture and any uploaded or paper photo reference, stamp, title, settings) plus its date,
 * so a replacement saved with the same date still gives a new revision. Sessions are immutable, so it's cached.
 */
export function sessionExportRevision(session: SavedPracticeSession) {
  let revision = revisions.get(session)
  if (!revision) {
    revision = `${session.updatedAt}#${contentHash(JSON.stringify(session))}`
    revisions.set(session, revision)
  }
  return revision
}

/** The approval item for a saved drawing: its id, exact-content revision and the snapshot that gets exported. */
export function drawingPhotoItem(session: SavedPracticeSession | null | undefined): (PhotoItem & { snapshot: SavedPracticeSession }) | null {
  return session ? { itemId: session.sessionId, revision: sessionExportRevision(session), snapshot: session } : null
}
