import { operationGuard } from '../../practiceOperations'

// Closed synchronously at the second confirmation, before the storage queue turns.
let generation = 0
let open = true
const revocations = new Set<() => void>()

export const localWorkAllowed = () => open
export const currentLocalWork = () => open ? operationGuard(generation, () => generation, localWorkAllowed) : () => false

export function onLocalClear(revoke: () => void) {
  revocations.add(revoke)
  return () => { revocations.delete(revoke) }
}

export function closeLocalWork(revokeNative: () => void) {
  open = false
  generation += 1
  revokeNative()
  for (const revoke of revocations) revoke()
}

export function reopenLocalWork() {
  open = true
}
