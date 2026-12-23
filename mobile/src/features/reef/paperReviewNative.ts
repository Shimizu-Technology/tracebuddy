import { hasTraceBuddyCamera } from '../../../modules/tracebuddy-ar/src/TraceBuddyARModule'
import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { readAccess, readAnswer, readCapture, readEnded, readRequestId } from './paperReviewContract'
import type { PaperEnd, PaperReviewPort, Quad } from './paperReviewModel'

const flat = (quad: Quad) => quad.flatMap(({ x, y }) => [x, y])
const settle = <T>(promise: Promise<unknown>, read: (value: unknown) => T, fallback: T) => promise.then(read, () => fallback)

/** Development builds can use a drawn test page in memory instead of the camera. */
export const paperSyntheticAllowed = Boolean(paperReviewModule?.syntheticAllowed())

/**
 * Whether paper review can open here: the iOS review module and the native camera coordinator are both in this build.
 * It doesn't check camera hardware or permission; the review handles those after it opens. Grown-ups' notes use it too.
 */
export function paperReviewAvailable() {
  return Boolean(paperReviewModule && hasTraceBuddyCamera())
}

/**
 * The native review as the flow's port, or null where it doesn't exist. `cameraShot` takes the still through the
 * ordinary camera view on screen. Everything native code answers passes the contract readers first.
 */
export function createPaperReviewPort(cameraShot: (requestId: string) => Promise<unknown>, existingShot?: (requestId: string) => Promise<unknown>): PaperReviewPort | null {
  const native = paperReviewModule
  if (!native || !paperReviewAvailable()) return null
  const select = native.selectPaperResult
  const inspect = native.inspectPaperShadow
  const edit = native.editPaperCutout
  return {
    begin: (source) => settle(native.begin(source), readRequestId, null),
    // The reason is for JavaScript's own state; native code erases the same way whatever it is.
    end: (requestId) => { void native.end(requestId).catch(() => undefined) },
    requestAccess: (requestId) => settle(native.requestAccess(requestId), readAccess, 'revoked'),
    capture: (requestId, source) => settle(source === 'synthetic' ? native.loadSynthetic(requestId) : source === 'existing' ? existingShot?.(requestId) ?? Promise.resolve(null) : cameraShot(requestId), readCapture, null),
    setCrop: (requestId, revision, quad) => settle(native.setCrop(requestId, revision, flat(quad)), readAnswer, false),
    confirmCrop: (requestId, revision, quad, preview) => settle(native.confirmCrop(requestId, revision, flat(quad), preview), readAnswer, false),
    ...(edit && {
      editCutout: (id, revision, previous, result, edits) => settle(
        edit.call(native, id, revision, previous, result, edits), readAnswer, false),
    }),
    ...(inspect && {
      inspectShadow: (id, revision, preview) => settle(
        inspect.call(native, id, revision, preview), (value) => value === true, false),
    }),
    ...(select && {
      selectResult: (id, revision, cropPreview, result, sensitivity) => settle(
        select.call(native, id, revision, cropPreview, result, sensitivity), readAnswer, false),
    }),
  }
}

/** Requests that native code ended by itself: the app resigned active or went to the background. */
export function onPaperReviewEnded(listener: (requestId: string, reason: PaperEnd) => void) {
  const subscription = paperReviewModule?.addListener('onPaperReviewEnded', (event) => {
    const ended = readEnded(event)
    if (ended) listener(ended.requestId, ended.reason)
  })
  return () => subscription?.remove()
}
