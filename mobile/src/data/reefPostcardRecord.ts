export type ReefPostcard = { id: string; checksum: string; kind?: 'cutout' }
export type PostcardSlots = readonly [ReefPostcard | null, ReefPostcard | null]
export type ReefPaper = { postcards: PostcardSlots; recovery: readonly ReefPostcard[] }
export const emptyReefPaper: ReefPaper = { postcards: [null, null], recovery: [] }
export const postcardSceneVersion = 5
// Version 6 is vector removal and the file pointer uses 7 for a removal fence.
export const cutoutSceneVersion = 8
export const isPaperSceneVersion = (version: unknown) => version === postcardSceneVersion || version === cutoutSceneVersion

export class PostcardSpaceError extends Error {
  constructor() { super('Reef postcard storage is full') }
}

// v1 postcard encoding: opaque, lossless PNG with only image chunks. See TraceBuddyPostcardPixels.swift.
export function readPostcard(value: unknown, allowCutout = true): ReefPostcard {
  if (typeof value !== 'object' || !value) throw new Error('Invalid reef postcard')
  const { id, checksum, kind } = value as Partial<ReefPostcard>
  const keys = Object.keys(value)
  if (keys.length !== ('kind' in value ? 3 : 2) || !keys.every((key) => key === 'id' || key === 'checksum' || key === 'kind')
    || ('kind' in value && (!allowCutout || kind !== 'cutout'))) throw new Error('Invalid reef paper artwork')
  if (typeof id !== 'string' || !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)
    || typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) {
    throw new Error('Invalid reef postcard')
  }
  return { id, checksum, ...(kind && { kind }) }
}

export function readReefPaper(value: unknown, allowCutout = false): ReefPaper {
  const { postcards, recovery } = value as Partial<ReefPaper>
  if (!Array.isArray(postcards) || postcards.length !== 2 || !Array.isArray(recovery)) throw new Error('Invalid reef paper')
  return {
    postcards: [postcards[0] === null ? null : readPostcard(postcards[0], allowCutout), postcards[1] === null ? null : readPostcard(postcards[1], allowCutout)],
    recovery: recovery.map((card) => readPostcard(card, allowCutout)),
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
