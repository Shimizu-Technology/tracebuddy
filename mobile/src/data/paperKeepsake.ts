import * as FileSystem from 'expo-file-system/legacy'

import type { OperationGuard } from '../../practiceOperations'
import type { Picture } from './catalog'
import { sourceForPicture } from './catalog'
import { keepDrawingImages } from './drawingImageFiles'
import { newDrawing } from './drawingSession'
import { previousWorkStorage } from './nativeStorage'
import { makePaperKeepsake } from './paperKeepsakeModel'
import type { PaperKeepsake } from './paperKeepsakeModel'
import { sanitizePhotoToExactFile } from './photoSanitizer'
import { createPracticeSessionId, keepsakeImageFolder } from './practiceSource'
import { drawingSignature, openDrawingLease } from './previousWork'

export type PaperShot = { uri: string; width: number; height: number }

/**
 * `canceled`: the family left the review (or the screen) before this Keep published anything.
 * `unconfirmed`: the record write failed and the record can't be read back, so the drawing may already be in My
 * drawings. Pass `attempt` to the next Keep of the same photo, which settles it instead of saving a second drawing.
 */
export type PaperKeepOutcome =
  | { kind: 'kept'; keepsake: PaperKeepsake }
  | { kind: 'unconfirmed'; attempt: PaperKeepsake }
  | { kind: 'canceled' }

/**
 * Keeps a snapped photo of a paper drawing in My drawings: the photo is copied to Documents/tracebuddy-keepsakes
 * (out of reach of the 1.x uploads sweep) and saved as a new drawing of the traced picture.
 *
 * The copy and the record are one turn of the library queue, and `isCurrent` (the review is still open on this photo)
 * is checked at the point of publication, inside that turn. A Keep canceled before the record is written publishes
 * nothing, even when its copy is already staged. Deleting the staged copy in that turn is best effort: if the delete
 * fails, the app-local copy can outlast the Keep, for the release sweep (or a later sweep) to remove. A Keep whose
 * record was written is kept even if the review closed while it was writing: the caller reports it, it is not undone.
 * When the record write itself fails the record is read back: only a copy that no record uses is removed, so a lost
 * acknowledgement never leaves a drawing without its photo. A failure before the record write started removes the copy
 * at once (best effort too), and a library that can't admit writes refuses the Keep before copying anything.
 *
 * `earlier` is the unconfirmed attempt at keeping this same photo, if there was one. It is settled first, in the same
 * turn: a record that landed is reported as kept, a missing one is saved under the same drawing ID and file name, and
 * while it still can't be read nothing new is created.
 */
export async function savePaperKeepsake(
  picture: Picture,
  guideSvg: string,
  shot: PaperShot,
  isCurrent: OperationGuard,
  earlier?: PaperKeepsake,
): Promise<PaperKeepOutcome> {
  if (!FileSystem.documentDirectory) throw new Error('App storage is unavailable')
  const directory = `${FileSystem.documentDirectory}${keepsakeImageFolder}/`
  const extension = /\.(png|jpe?g)$/i.exec(shot.uri)?.[1]?.toLowerCase() ?? 'jpg'
  const keepsake = earlier ?? makePaperKeepsake(
    newDrawing(sourceForPicture(picture, guideSvg)),
    { uri: `${directory}${createPracticeSessionId()}.${extension}`, width: shot.width, height: shot.height },
  )
  const { uri } = keepsake.paperPhoto
  // The cleanup sweep leaves the copy alone until this Keep settles. Its release sweeps the copy if nothing uses it.
  const release = keepDrawingImages([uri])
  try {
    return await previousWorkStorage.queuePreviousWorkWrite(async (): Promise<PaperKeepOutcome> => {
      if (!isCurrent()) return { kind: 'canceled' }
      if (earlier) {
        const published = await publishedInQueue(earlier)
        if (published === 'yes') return { kind: 'kept', keepsake: earlier }
        if (published === 'unknown') return { kind: 'unconfirmed', attempt: earlier }
        // It never landed, so nothing uses a copy it left behind. The save below starts over with the same identity.
        await removeStagedCopy(uri)
      }
      const lease = openDrawingLease(keepsake.sessionId, null)
      let status: Awaited<ReturnType<typeof previousWorkStorage.writeLeasedInQueue>>
      // A library held by unfinished work (a damaged Delete all marker, a failed clear, blocked replay) refuses the
      // Keep before anything is copied. The Keep fails; the same review stays for Try again or Retake.
      await previousWorkStorage.admitSessionInQueue(keepsake.sessionId)
      // Admission can settle unfinished work first; if review closed meanwhile, copy nothing.
      if (!isCurrent()) return { kind: 'canceled' }
      try {
        await FileSystem.makeDirectoryAsync(directory, { intermediates: true })
        await sanitizePhotoToExactFile(shot.uri, uri)
        status = await previousWorkStorage.writeLeasedInQueue(lease, keepsake, isCurrent)
      } catch (error) {
        // The record write never started (the copy failed, or admission or the lease check threw): nothing can use
        // the copy, so it goes now, even if a readback would fail the same way.
        if (lease.unconfirmed === null) {
          await removeStagedCopy(uri)
          throw error
        }
        const published = await publishedInQueue(keepsake)
        if (published === 'yes') return { kind: 'kept', keepsake }
        if (published === 'unknown') return { kind: 'unconfirmed', attempt: keepsake }
        await removeStagedCopy(uri)
        throw error
      }
      // The lease moves to the record only once it is written: a guard that turned false after that is still kept.
      if (status === 'current' || (status === 'revoked' && lease.base !== null)) return { kind: 'kept', keepsake }
      await removeStagedCopy(uri)
      if (status === 'revoked') return { kind: 'canceled' }
      throw new Error('Could not save the photo')
    })
  } finally {
    await release()
  }
}

/**
 * After a failed write: did this keepsake's record land anyway? When even that read fails the answer is unknown: the
 * Keep is unconfirmed, and its copy stays for the cleanup sweep, which removes it only if no record uses it.
 */
async function publishedInQueue(keepsake: PaperKeepsake): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const saved = await previousWorkStorage.readSessionInQueue(keepsake.sessionId)
    if (!saved) return 'no'
    return drawingSignature(saved) === drawingSignature(keepsake) ? 'yes' : 'unknown'
  } catch {
    return 'unknown'
  }
}

function removeStagedCopy(uri: string) {
  return FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
}

/** A snapped photo that wasn't kept. */
export function discardPaperShot(shot: Pick<PaperShot, 'uri'>) {
  return FileSystem.deleteAsync(shot.uri, { idempotent: true }).catch(() => undefined)
}
