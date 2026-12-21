// Who owns each temporary photo file while snapping a paper drawing, so every file is deleted exactly once and
// never while something still reads it:
// - a capture owns its file from the moment the camera (or the Simulator stand-in) returns it;
// - review owns the one photo on screen;
// - Keep it owns the photo until the copy into My drawings has settled. Its guard stays true only while review still
//   shows that photo on an open screen; once false it never turns true again, so a canceled Keep never publishes.
// Back, losing the camera, the app going inactive, another screen covering On paper and closing the screen
// start a new capture attempt, so a photo that arrives late for an older attempt is deleted instead of opening
// review.

import type { PaperShot } from '../../data/paperKeepsake'
import type { PaperKeepsake } from '../../data/paperKeepsakeModel'

export type SnapShots = ReturnType<typeof createSnapShots>

export function createSnapShots(discard: (uri: string) => void) {
  let attempt = 0
  let open = true
  let pending: string | null = null
  // Counts reviews ending, so a Keep's guard can't be revived by the same file name coming back into review.
  let review = 0
  // A Keep of the photo in review that may have been saved (its record couldn't be read back). Try again settles it.
  let unconfirmed: PaperKeepsake | undefined
  // How many settling saves hold each file. A file is deleted only once nothing holds it and review doesn't show it.
  const held = new Map<string, number>()

  /**
   * The photo in review isn't wanted any more. A save holding it deletes it when its copy settles. An unconfirmed
   * Keep is only forgotten: if its drawing was saved, it is a real one and stays in My drawings with its photo.
   */
  function drop() {
    if (pending && !held.has(pending)) discard(pending)
    pending = null
    unconfirmed = undefined
    review += 1
  }

  /**
   * Keep it holds the photo until its copy settles. The returned release runs once (later calls do nothing); the last
   * release deletes the file unless review still shows it.
   */
  function hold(uri: string) {
    held.set(uri, (held.get(uri) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (held.get(uri) ?? 1) - 1
      if (left > 0) {
        held.set(uri, left)
        return
      }
      held.delete(uri)
      if (pending !== uri) discard(uri)
    }
  }

  return {
    isOpen: () => open,
    pending: () => pending,
    hasUnconfirmedKeep: () => unconfirmed !== undefined,
    /** This photo is still the one in review: a save's late result may report to it. */
    isReviewing: (uri: string) => open && pending === uri,
    drop,
    /** Back or camera loss: a capture in flight no longer opens review. */
    invalidate() {
      attempt += 1
    },
    /** A new capture. Call `own` as soon as its file exists, then `settle` once. */
    begin() {
      attempt += 1
      const mine = attempt
      let file: string | null = null
      return {
        own(uri: string) {
          file = uri
        },
        /** Still the current attempt on an open screen. */
        current: () => open && mine === attempt,
        /** True when the photo should be reviewed (it becomes the pending photo); otherwise its file is deleted. */
        settle(ok: boolean) {
          const accepted = ok && file !== null && open && mine === attempt
          if (accepted) {
            drop()
            pending = file
          } else if (file) discard(file)
          file = null
          return accepted
        },
      }
    },
    hold,
    /**
     * Keep it on the photo in review: holds its file (see `hold`) and returns the Keep's guard. The guard is checked
     * where the drawing is published. Retake, Back, an interruption, camera loss or closing the screen cancel it.
     * A Keep of a photo that isn't in review (a stale tap after Retake) is never current, holds nothing and its
     * release does nothing: that file is not this Keep's to delete.
     */
    keep(uri: string) {
      const mine = review
      let live = open && pending === uri
      const release = live ? hold(uri) : () => undefined
      function isCurrent() {
        live = live && open && mine === review && pending === uri
        return live
      }
      return {
        isCurrent,
        /** This review's earlier Keep that may have been saved. */
        earlier: live ? unconfirmed : undefined,
        /** This Keep may have been saved: remembered for Try again until its review ends. */
        remember(attempt: PaperKeepsake) {
          if (isCurrent()) unconfirmed = attempt
        },
        release,
      }
    },
    /** The screen closed: nothing reopens review, and the photo in review goes (once any save of it settles). */
    close() {
      open = false
      attempt += 1
      drop()
    },
  }
}

/**
 * `reviewing` says whether the review this Keep came from is still the one on screen. Only then may the screen react:
 * a drawing written after its review was retired stays in My drawings, but the family has moved on (aiming again,
 * Keep tracing, another picture) and hears nothing about it.
 */
export type KeepOutcome =
  | { kind: 'kept'; reviewing: boolean }
  | { kind: 'unconfirmed'; reviewing: boolean }
  | { kind: 'failed' }
  | { kind: 'canceled' }

/**
 * One Keep it: `save` publishes the photo only while `isCurrent` holds (savePaperKeepsake). `kept` means the drawing
 * is in My drawings, even if review closed while it was writing. `failed` means nothing was kept and the same review
 * is still on screen for Try again. `unconfirmed` means the drawing may already be in My drawings: the review remembers
 * that attempt, and Try again passes it to `save` as `earlier` so the photo is never kept twice. `canceled` means
 * review was retired first: this Keep published nothing and nothing is reported (an earlier unconfirmed Keep of the
 * photo may still be in My drawings). A Keep of a photo no longer in review is canceled without saving anything. The
 * temporary file is deleted once, when the save settles, unless review still shows it.
 */
export async function keepReviewedShot(
  shots: SnapShots,
  shot: PaperShot,
  save: (isCurrent: () => boolean, earlier?: PaperKeepsake) => Promise<{ kind: 'kept' | 'canceled' } | { kind: 'unconfirmed'; attempt: PaperKeepsake }>,
): Promise<KeepOutcome> {
  const keep = shots.keep(shot.uri)
  if (!keep.isCurrent()) return { kind: 'canceled' }
  try {
    const result = await save(keep.isCurrent, keep.earlier)
    if (result.kind === 'canceled') return { kind: 'canceled' }
    if (result.kind === 'unconfirmed') keep.remember(result.attempt)
    return { kind: result.kind, reviewing: keep.isCurrent() }
  } catch {
    return keep.isCurrent() ? { kind: 'failed' } : { kind: 'canceled' }
  } finally {
    keep.release()
  }
}

export type CaptureOutcome = { kind: 'review'; shot: PaperShot } | { kind: 'failed' } | { kind: 'stale' }

/**
 * One Snap: take the photo, own its file as soon as it exists, read its size if the camera didn't give one,
 * and settle. A capture retired meanwhile (interruption, camera loss, another screen, leaving) deletes its file
 * exactly once and reports nothing, not even a failure.
 */
export async function captureShot(
  shots: SnapShots,
  take: () => Promise<{ uri: string; width?: number; height?: number } | undefined>,
  measure: (uri: string) => Promise<{ width: number; height: number }>,
): Promise<CaptureOutcome> {
  const capture = shots.begin()
  try {
    const photo = await take()
    if (!photo) throw new Error('The camera is not ready')
    capture.own(photo.uri)
    if (!capture.current()) {
      capture.settle(false)
      return { kind: 'stale' }
    }
    const size = photo.width !== undefined && photo.height !== undefined ? { width: photo.width, height: photo.height } : await measure(photo.uri)
    const shot = { uri: photo.uri, ...size }
    return capture.settle(true) ? { kind: 'review', shot } : { kind: 'stale' }
  } catch {
    const current = capture.current()
    capture.settle(false)
    return current ? { kind: 'failed' } : { kind: 'stale' }
  }
}
