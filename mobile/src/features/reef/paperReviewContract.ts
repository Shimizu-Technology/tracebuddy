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

export function readImageFrame(value: unknown): PaperImageFrame | null {
  if (!exactKeys(value, ['requestId', 'x', 'y', 'width', 'height'])) return null
  const requestId = readRequestId(value.requestId)
  const { x, y, width, height } = value
  return requestId && finite(x) && finite(y) && finite(width) && finite(height) && width > 0 && height > 0
    ? { requestId, x, y, width, height } : null
}

export type PaperViewState = 'showing' | 'missing' | 'concealed' | 'failed'
const viewStates: readonly PaperViewState[] = ['showing', 'missing', 'concealed', 'failed']

export function readViewState(value: unknown): { requestId: string; state: PaperViewState } | null {
  if (!exactKeys(value, ['requestId', 'state'])) return null
  const requestId = readRequestId(value.requestId)
  const state = viewStates.includes(value.state as PaperViewState) ? value.state as PaperViewState : null
  return requestId && state ? { requestId, state } : null
}
