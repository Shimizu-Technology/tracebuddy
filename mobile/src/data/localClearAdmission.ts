import { operationGuard } from '../../practiceOperations'

// Closed synchronously at the second confirmation, before the storage queue turns.
let generation = 0
let open = true
const clearListeners = new Set<{ revoke: () => void; deleting?: () => void; reopened?: () => void }>()

export const localWorkAllowed = () => open
export const currentLocalWork = () => open ? operationGuard(generation, () => generation, localWorkAllowed) : () => false

export function onLocalClear(revoke: () => void, lifecycle?: { deleting?: () => void; reopened?: () => void }) {
  const listener = { revoke, ...lifecycle }
  clearListeners.add(listener)
  return () => { clearListeners.delete(listener) }
}

export function closeLocalWork(revokeNative: () => void) {
  open = false
  generation += 1
  revokeNative()
  for (const { revoke } of clearListeners) revoke()
}

/** The verified marker is in place and this turn is about to remove work. */
export function notifyLocalClearDeleting() {
  for (const { deleting } of clearListeners) deleting?.()
}

export function reopenLocalWork() {
  open = true
  for (const { reopened } of clearListeners) reopened?.()
}
