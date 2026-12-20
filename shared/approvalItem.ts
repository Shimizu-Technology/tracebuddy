export type ApprovalItem = { itemId: string; revision: string; content?: string }

export function sameApprovalItem(a: ApprovalItem | null, b: ApprovalItem | null) {
  if (!a || !b || a.itemId !== b.itemId || a.revision !== b.revision) return false
  return a.content === undefined || b.content === undefined || a.content === b.content
}

export type GrownUpQuestion = { id: number; text: string; answer: number; choices: number[] }

/** FNV-1a over a string, as 8 hex digits. Too short on its own for identity; see contentFingerprint. */
export function contentHash(text: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** A 53-bit mix of a string (cyrb53), seeded. */
function mix53(text: string, seed: number) {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/**
 * A fingerprint for the revision string the native gate compares: the length plus two independently seeded 53-bit
 * mixes. Exact identity is still checked in JavaScript (PhotoItem.content); this only keeps the string short.
 */
export function contentFingerprint(text: string) {
  return `${text.length.toString(36)}-${mix53(text, 1)}-${mix53(text, 2)}`
}

/** Two-digit addition with four spaced choices. A child can't read or sum it at a glance; a grown-up can. */
export function createGrownUpQuestion(id: number, random: () => number = Math.random): GrownUpQuestion {
  const pick = (min: number, max: number) => min + Math.floor(random() * (max - min + 1))
  const a = pick(12, 29)
  const b = pick(6, 19)
  const answer = a + b
  const offsets = [-10, -2, 2, 10, 1, -1]
  const wrong: number[] = []
  while (wrong.length < 3) {
    const candidate = answer + offsets[pick(0, offsets.length - 1)]!
    if (!wrong.includes(candidate)) wrong.push(candidate)
  }
  const choices = [answer, ...wrong]
  for (let index = choices.length - 1; index > 0; index -= 1) {
    const other = pick(0, index)
    ;[choices[index], choices[other]] = [choices[other]!, choices[index]!]
  }
  return { id, text: `What is ${a} + ${b}?`, answer, choices }
}
