export type ReefPostcard = { id: string; checksum: string }
export type PostcardSlots = readonly [ReefPostcard | null, ReefPostcard | null]
export type ReefPaper = { postcards: PostcardSlots; recovery: readonly ReefPostcard[] }
export const emptyReefPaper: ReefPaper = { postcards: [null, null], recovery: [] }
export const postcardSceneVersion = 5
export const postcardRemovalVersion = 7

export function isPostcardSceneVersion(version: unknown) {
  return version === postcardSceneVersion || version === postcardRemovalVersion
}

export class PostcardSpaceError extends Error {
  constructor() { super('Reef postcard storage is full') }
}

// v1 postcard encoding: opaque, lossless PNG with only image chunks. See TraceBuddyPostcardPixels.swift.
export function readPostcard(value: unknown): ReefPostcard {
  if (typeof value !== 'object' || !value || Object.keys(value).length !== 2) throw new Error('Invalid reef postcard')
  const { id, checksum } = value as Partial<ReefPostcard>
  if (typeof id !== 'string' || !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)
    || typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) {
    throw new Error('Invalid reef postcard')
  }
  return { id, checksum }
}

export function readReefPaper(value: unknown): ReefPaper {
  const { postcards, recovery } = value as Partial<ReefPaper>
  if (!Array.isArray(postcards) || postcards.length !== 2 || !Array.isArray(recovery)) throw new Error('Invalid reef paper')
  return {
    postcards: [postcards[0] === null ? null : readPostcard(postcards[0]), postcards[1] === null ? null : readPostcard(postcards[1])],
    recovery: recovery.map(readPostcard),
  }
}

/** Move the same value between its only two allowed homes. Its image file stays in place. */
export function replacePostcard(paper: ReefPaper, slot: 0 | 1, incoming: ReefPostcard | null) {
  const postcards: [ReefPostcard | null, ReefPostcard | null] = [...paper.postcards]
  const displaced = postcards[slot]
  postcards[slot] = incoming
  const recovery = paper.recovery.filter(({ id }) => id !== incoming?.id)
  if (displaced) recovery.unshift(displaced)
  return { postcards, recovery }
}
