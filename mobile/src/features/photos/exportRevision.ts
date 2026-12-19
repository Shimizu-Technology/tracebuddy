import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { contentFingerprint } from './photoSaveFlow'
import type { PhotoItem } from './photoSaveFlow'

type Identity = { content: string; revision: string }
const identities = new WeakMap<object, Identity>()

/**
 * The exact content of a saved drawing (every field: ink, stickers and their image references, the picture and any
 * uploaded or paper photo reference, stamp, title, settings, date) and the revision derived from it. Sessions are
 * immutable, so both are cached per object.
 */
function sessionIdentity(session: SavedPracticeSession): Identity {
  let identity = identities.get(session)
  if (!identity) {
    const content = JSON.stringify(session)
    identity = { content, revision: `${session.updatedAt}#${contentFingerprint(content)}` }
    identities.set(session, identity)
  }
  return identity
}

/** The revision a saved drawing's approval is bound to: its date plus a fingerprint of its exact content. */
export function sessionExportRevision(session: SavedPracticeSession) {
  return sessionIdentity(session).revision
}

/**
 * The approval item for a saved drawing: its id, revision, exact content (compared in full, so a fingerprint
 * collision can't pass for the approved picture) and the snapshot that gets exported.
 */
export function drawingPhotoItem(session: SavedPracticeSession | null | undefined): (PhotoItem & { snapshot: SavedPracticeSession }) | null {
  if (!session) return null
  const { content, revision } = sessionIdentity(session)
  return { itemId: session.sessionId, revision, content, snapshot: session }
}
