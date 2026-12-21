export type ReefPostcard = { id: string; png: string }
export type PostcardSlots = readonly [ReefPostcard | null, ReefPostcard | null]
export type ReefPaper = { postcards: PostcardSlots; recovery: readonly ReefPostcard[] }
export const emptyReefPaper: ReefPaper = { postcards: [null, null], recovery: [] }
export const maxPostcardSceneLength = 14 * 1024 * 1024

// v1 postcard encoding: opaque, lossless PNG with only image chunks. See TraceBuddyPostcardPixels.swift.
export function readPostcard(value: unknown): ReefPostcard {
  const { id, png } = value as Partial<ReefPostcard>
  if (typeof id !== 'string' || !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)
    || typeof png !== 'string' || png.length > 5 * 1024 * 1024 || !/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(png)) {
    throw new Error('Invalid reef postcard')
  }
  return { id, png }
}

export function readReefPaper(value: unknown): ReefPaper {
  const { postcards, recovery } = value as Partial<ReefPaper>
  if (!Array.isArray(postcards) || postcards.length !== 2 || !Array.isArray(recovery)) throw new Error('Invalid reef paper')
  return {
    postcards: [postcards[0] === null ? null : readPostcard(postcards[0]), postcards[1] === null ? null : readPostcard(postcards[1])],
    recovery: recovery.map(readPostcard),
  }
}

/** Move the same value between its only two allowed homes. No separate image file to copy or unlink. */
export function replacePostcard(paper: ReefPaper, slot: 0 | 1, incoming: ReefPostcard | null) {
  const postcards: [ReefPostcard | null, ReefPostcard | null] = [...paper.postcards]
  const displaced = postcards[slot]
  postcards[slot] = incoming
  const recovery = paper.recovery.filter(({ id }) => id !== incoming?.id)
  if (displaced) recovery.unshift(displaced)
  return { postcards, recovery }
}
