// Reference model of the native camera owner (ios/TraceBuddyCameraGrantLedger.swift), kept line for line in
// step with it so scripts/camera-grant-check.ts can fault-inject orderings the device can't easily produce.
// The app doesn't import this file: the native ledger is the authority.
//
// One client at a time holds the camera. A request gets a new generation. If someone holds the camera they
// are asked to release it, and nobody else is granted until that exact generation acknowledges that its
// session has stopped. A late, repeated or unrelated acknowledgement changes nothing. A failed stop blocks
// every grant until a retry succeeds: no timer can stand in for the acknowledgement. The newest waiting
// request is granted first; the client then rechecks permission and gives the grant back if it can't start.

export type GrantPhase = 'granted' | 'releasing' | 'stuck'

export type GrantEffect =
  | { type: 'grant'; generation: number; client: string }
  | { type: 'release'; generation: number; client: string }
  /** The holder couldn't stop. Waiting clients stay blocked and can offer Retry or a way back. */
  | { type: 'stuck'; generation: number; client: string }

type Holder = { generation: number; client: string; phase: GrantPhase }
type Request = { generation: number; client: string }

export function createCameraGrantLedger() {
  let nextGeneration = 0
  let holder: Holder | null = null
  // Oldest first. At most one request per client.
  let waiting: Request[] = []

  function grantNext(): GrantEffect[] {
    if (holder || waiting.length === 0) return []
    const next = waiting[waiting.length - 1]
    waiting = waiting.slice(0, -1)
    holder = { ...next, phase: 'granted' }
    return [{ type: 'grant', generation: next.generation, client: next.client }]
  }

  function beginRelease(): GrantEffect[] {
    if (!holder || holder.phase !== 'granted') return []
    holder = { ...holder, phase: 'releasing' }
    return [{ type: 'release', generation: holder.generation, client: holder.client }]
  }

  function retryRelease(): GrantEffect[] {
    if (!holder || holder.phase !== 'stuck') return []
    holder = { ...holder, phase: 'releasing' }
    return [{ type: 'release', generation: holder.generation, client: holder.client }]
  }

  return {
    /** The client wants the camera. Its older request, waiting or held, is superseded. A holder that failed to
     *  stop is asked to stop again: a fresh request is how the screen's Try again reaches the native owner. */
    request(client: string): { generation: number; effects: GrantEffect[] } {
      nextGeneration += 1
      const generation = nextGeneration
      waiting = waiting.filter((entry) => entry.client !== client)
      waiting.push({ generation, client })
      if (!holder) return { generation, effects: grantNext() }
      return { generation, effects: holder.phase === 'stuck' ? retryRelease() : beginRelease() }
    },

    /** The client no longer wants this generation: a waiting request is dropped, a held one is released. */
    relinquish(generation: number): GrantEffect[] {
      if (waiting.some((entry) => entry.generation === generation)) {
        waiting = waiting.filter((entry) => entry.generation !== generation)
        return []
      }
      if (holder?.generation !== generation) return []
      return beginRelease()
    },

    /** The holder's session has stopped (or failed to). Only the generation being released counts. */
    acknowledge(generation: number, stopped: boolean): GrantEffect[] {
      if (!holder || holder.generation !== generation || holder.phase !== 'releasing') return []
      if (!stopped) {
        holder = { ...holder, phase: 'stuck' }
        return [{ type: 'stuck', generation, client: holder.client }]
      }
      holder = null
      return grantNext()
    },

    /** Ask a holder that failed to stop to try again. */
    retry: () => retryRelease(),

    /** Whether a queued effect still describes the ledger when it is delivered: a grant only while that exact
     *  generation and client hold an unreleased grant, a release only while it is being released, stuck only
     *  while stuck. Anything else is stale and delivered to nobody. */
    isCurrent(effect: GrantEffect): boolean {
      const phase: GrantPhase = effect.type === 'grant' ? 'granted' : effect.type === 'release' ? 'releasing' : 'stuck'
      return holder !== null && holder.generation === effect.generation && holder.client === effect.client && holder.phase === phase
    },

    holder: () => holder,
    waiting: () => waiting.map((entry) => entry.generation),
  }
}
