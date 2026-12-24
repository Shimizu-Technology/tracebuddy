/** A drawing's cutout, and what it was made from. `look` tells a drawing that changed since. Null for one that can't be cut out. */
export type CutOut<Sprite> = { look: string; sprite: Sprite | null }

/** Forgets the drawings that have left. Whoever still swims keeps its cutout: forgetting that one saves no memory, and it would vanish. */
export function forgetGone(cutOuts: Map<string, CutOut<unknown>>, here: Iterable<string>) {
  const kept = new Set(here)
  for (const who of cutOuts.keys()) if (!kept.has(who)) cutOuts.delete(who)
}

/** Who can swim now. One that swims already stays, even when another reef has forgotten its cutout. */
export function readyToSwim<Sprite>(here: readonly string[], cutOuts: ReadonlyMap<string, CutOut<Sprite>>, before: ReadonlyMap<string, Sprite>) {
  const ready = new Map<string, Sprite>()
  for (const who of here) {
    const known = cutOuts.get(who)
    const sprite = known ? known.sprite : before.get(who)
    if (sprite) ready.set(who, sprite)
  }
  return ready
}
