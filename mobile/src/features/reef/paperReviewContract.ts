import type { PaperAccess, PaperCapture, PaperEnd } from './paperReviewModel'

// What may cross the bridge from the native paper review (#128): opaque request IDs, geometry, states and answers.
// Never pixels, a file path or URL, a data URI or anything an Image component could load. Every value from native
// code passes through one of these readers, which accept exactly the expected shape and nothing more: an unexpected
// key or a string that isn't an ID makes the whole value unreadable, and the flow treats that as a failure.
// No React Native imports, so the scripts can check them.

const requestIdPattern = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/

/** A native request ID: an uppercase UUID, as Foundation's UUID().uuidString writes it. */
export function readRequestId(value: unknown): string | null {
  return typeof value === 'string' && requestIdPattern.test(value) ? value : null
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && own.every((key) => keys.includes(key))
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * A view event's payload without the `target` React Native's new architecture adds to every native view event (the
 * view's integer tag, #130). Anything else in `target`, or any other extra key, still makes the event unreadable.
 */
function viewEvent(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('target' in value)) return value
  const { target, ...rest } = value as Record<string, unknown>
  return Number.isInteger(target) && (target as number) >= 0 ? rest : null
}
const pixels = (value: unknown): value is number => finite(value) && Number.isInteger(value) && value > 0 && value <= 20000

export function readCapture(value: unknown): PaperCapture | null {
  if (value === null || !exactKeys(value, ['requestId', 'width', 'height'])) return null
  const requestId = readRequestId(value.requestId)
  return requestId && pixels(value.width) && pixels(value.height) ? { requestId, width: value.width, height: value.height } : null
}

const accesses: readonly PaperAccess[] = ['granted', 'denied', 'revoked']
export function readAccess(value: unknown): PaperAccess {
  return accesses.includes(value as PaperAccess) ? value as PaperAccess : 'revoked'
}

export const readAnswer = (value: unknown) => value === true

const nativeEnds: readonly PaperEnd[] = ['interrupted', 'background', 'source', 'failed']
export function readEnded(value: unknown): { requestId: string; reason: PaperEnd } | null {
  if (!exactKeys(value, ['requestId', 'reason'])) return null
  const requestId = readRequestId(value.requestId)
  const reason = nativeEnds.includes(value.reason as PaperEnd) ? value.reason as PaperEnd : null
  return requestId && reason ? { requestId, reason } : null
}

/** Where the native view drew the whole photo, in its own points. */
export type PaperImageFrame = { requestId: string; x: number; y: number; width: number; height: number }

export function readImageFrame(event: unknown): PaperImageFrame | null {
  const value = viewEvent(event)
  if (!exactKeys(value, ['requestId', 'x', 'y', 'width', 'height'])) return null
  const requestId = readRequestId(value.requestId)
  const { x, y, width, height } = value
  return requestId && finite(x) && finite(y) && finite(width) && finite(height) && width > 0 && height > 0
    ? { requestId, x, y, width, height } : null
}

export type PaperViewState = 'showing' | 'missing' | 'concealed' | 'failed' | 'waiting' | 'empty' | 'excessive'
const viewStates: readonly PaperViewState[] = ['showing', 'missing', 'concealed', 'failed', 'waiting', 'empty', 'excessive']
export type PaperViewPart = 'frame' | 'page' | 'top' | 'right' | 'bottom' | 'left' | 'postcard' | 'cutout'
const viewParts: readonly PaperViewPart[] = ['frame', 'page', 'top', 'right', 'bottom', 'left', 'postcard', 'cutout']

/**
 * One review part's state for one crop revision. `preview` names the preview version it drew, present only (and
 * then required) while a page or edge is drawn.
 */
export type PaperViewReport = { requestId: string; part: PaperViewPart; revision: number; state: PaperViewState; preview?: string; resultRevision?: number; editable?: boolean }

export function readViewState(event: unknown): PaperViewReport | null {
  const value = viewEvent(event)
  const showsPreview = typeof value === 'object' && value !== null && 'preview' in value
  const isCutout = typeof value === 'object' && value !== null && 'part' in value && value.part === 'cutout'
  const hasEditable = typeof value === 'object' && value !== null && 'editable' in value
  if (!exactKeys(value, ['requestId', 'part', 'revision', 'state', ...(showsPreview ? ['preview'] : []),
    ...(isCutout ? ['resultRevision'] : []), ...(hasEditable ? ['editable'] : [])])) return null
  const requestId = readRequestId(value.requestId)
  const part = viewParts.includes(value.part as PaperViewPart) ? value.part as PaperViewPart : null
  const state = viewStates.includes(value.state as PaperViewState) ? value.state as PaperViewState : null
  const { revision, resultRevision, editable } = value
  if (!requestId || !part || !state || !finite(revision) || !Number.isInteger(revision) || revision < 0
    || (isCutout && (!finite(resultRevision) || !Number.isSafeInteger(resultRevision) || resultRevision < 0))
    || (hasEditable && (!isCutout || typeof editable !== 'boolean'
      || (state !== 'showing' && state !== 'empty' && state !== 'failed' && state !== 'excessive')))
    || ((state === 'empty' || state === 'excessive') && !isCutout)) return null
  const report = { requestId, part, revision, state, ...(isCutout && { resultRevision: resultRevision as number }),
    ...(typeof editable === 'boolean' && { editable }) }
  if (!showsPreview) return part !== 'frame' && state === 'showing' ? null : report
  const preview = readRequestId(value.preview)
  return preview && state === 'showing' && part !== 'frame' ? { ...report, preview } : null
}

/** The page and its four edges: all must draw one preview version before the crop can be confirmed. */
export const previewParts = ['page', 'top', 'right', 'bottom', 'left'] as const

/** The preview version every part shows for this request and revision, or null while any is missing or differs. */
export function shownPreview(reports: readonly PaperViewReport[], requestId: string, revision: number) {
  const latest = new Map<PaperViewPart, PaperViewReport>()
  for (const report of reports) if (report.requestId === requestId && report.revision === revision) latest.set(report.part, report)
  const versions = previewParts.map((part) => latest.get(part)).map((report) => (report?.state === 'showing' ? report.preview : undefined))
  return versions[0] && versions.every((version) => version === versions[0]) ? versions[0] : null
}

/** True while the page part's latest report for this revision says it couldn't be drawn. */
export function previewFailed(reports: readonly PaperViewReport[], requestId: string, revision: number) {
  const page = reports.filter((report) => report.requestId === requestId && report.revision === revision && report.part === 'page').at(-1)
  return page?.state === 'failed'
}
