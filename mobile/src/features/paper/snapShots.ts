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

export type SnapShots = ReturnType<typeof createSnapShots>

export function createSnapShots(discard: (uri: string) => void) {
  let attempt = 0
  let open = true
  let pending: string | null = null
  const held = new Set<string>()

  /** The photo in review isn't wanted any more. A save holding it deletes it when its copy settles. */
  function drop() {
    if (pending && !held.has(pending)) discard(pending)
    pending = null
  }

  /** Keep it holds the photo until its copy settles. The returned release deletes it unless review still shows it. */
  function hold(uri: string) {
    held.add(uri)
    return () => {
      held.delete(uri)
      if (pending !== uri) discard(uri)
    }
  }

  return {
    isOpen: () => open,
    pending: () => pending,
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
     */
    keep(uri: string) {
      let live = open && pending === uri
      const release = hold(uri)
      return {
        isCurrent() {
          live = live && open && pending === uri
          return live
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

export type KeepOutcome = { kind: 'kept' } | { kind: 'failed' } | { kind: 'canceled' }

/**
 * One Keep it: `save` publishes the photo only while `isCurrent` holds (savePaperKeepsake). `kept` means the drawing
 * is in My drawings, even if review closed while it was writing. `failed` means nothing was kept and the same review
 * is still on screen for Retry. `canceled` means review was retired first: nothing was kept and nothing is reported.
 * The temporary file is deleted once, when the save settles, unless review still shows it.
 */
export async function keepReviewedShot(
  shots: SnapShots,
  shot: PaperShot,
  save: (isCurrent: () => boolean) => Promise<{ kind: 'kept' | 'canceled' }>,
): Promise<KeepOutcome> {
  const keep = shots.keep(shot.uri)
  try {
    const result = await save(keep.isCurrent)
    return { kind: result.kind }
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
