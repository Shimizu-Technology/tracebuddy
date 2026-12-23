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

/**
 * The only file names TraceBuddy treats as a postcard's (#248): `<id>.png`, or `<id>` followed by lowercase ASCII segments, as
 * in `<id>.cutout.png`, or a cutout kind marker (including the old checksum-bound name). `<id>` is an upper-case UUID.
 * TraceBuddyPostcardFile.owner(of:) is the same rule in Swift; both run against tests/postcard-file-names.json.
 */
const postcardFileName = /^([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})(?:(?:\.[a-z0-9-]+)*\.png|(?:\.[a-f0-9]{64})?\.cutout-kind)$/

/** The postcard a file in the reef folder belongs to, or undefined when the name isn't one TraceBuddy owns. */
export function postcardFileOwner(name: string): string | undefined {
  return postcardFileName.exec(name)?.[1]
}

/**
 * What the scene writer leaves when it stops part way (#248): its staging folder and its finished scene before publication.
 * This build names both after the write (`.staging-<UUID>`, `scene.<UUID>.ready`) and never touches another write's. Main's
 * writer used the bare names. TraceBuddyPostcardFile.kind(of:) is the same rule in Swift.
 */
const temporaryReefName = /^(?:\.staging|scene\.ready|\.staging-[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|scene\.[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\.ready)$/

/**
 * The only reef folder entries Remove leftover files may delete (#248): a postcard's picture or sidecar (`picture`), or what an
 * interrupted scene write left (`temporary`). Anything else is never deleted one by one; Clear all removes it.
 */
export function reefFileKind(name: string): 'picture' | 'temporary' | undefined {
  return postcardFileOwner(name) !== undefined ? 'picture' : temporaryReefName.test(name) ? 'temporary' : undefined
}

/** How Recently Deleted and Grown-ups count reef entries (#248): a PNG is a picture, and anything else is a file. */
export const isReefPicture = (name: string) => /\.png$/i.test(name)

/** The reef folder holds a scene this build won't replace: newer, or damaged (#248). Trying again can't change that. */
export class ReefSceneKeptError extends Error {
  readonly newer: boolean
  constructor(newer: boolean) {
    super(newer ? 'The reef is from a newer TraceBuddy' : 'The reef record can’t be read')
    this.name = 'ReefSceneKeptError'
    this.newer = newer
  }
}

/**
 * A record this build wouldn't read back strictly (#248, round 12), refused before anything is written: no setting, no file,
 * no staging. Trying again would build the same record, so the reef says the drawing can't join right now.
 */
export class ReefRecordRefusedError extends Error {
  constructor() {
    super('The reef record wouldn’t read back')
    this.name = 'ReefRecordRefusedError'
  }
}

/** By name, like `isRecordReadError`: the refusal crosses the native storage layer. */
export const isReefRecordRefused = (error: unknown) => error instanceof Error && error.name === 'ReefRecordRefusedError'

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
  if (typeof value !== 'object' || !value || Object.keys(value).some((key) => key !== 'postcards' && key !== 'recovery')) throw new Error('Invalid reef paper')
  const { postcards, recovery } = value as Partial<ReefPaper>
  if (!Array.isArray(postcards) || postcards.length !== 2 || !Array.isArray(recovery)) throw new Error('Invalid reef paper')
  return {
    postcards: [postcards[0] === null ? null : readPostcard(postcards[0], allowCutout), postcards[1] === null ? null : readPostcard(postcards[1], allowCutout)],
    recovery: recovery.map((card) => readPostcard(card, allowCutout)),
  }
}

/** Keep a postcard that leaves its reef place: it goes to the front of Recently Deleted's postcards (#248). */
export function releasePostcard(paper: ReefPaper, card: ReefPostcard): ReefPaper {
  return { postcards: paper.postcards, recovery: [card, ...paper.recovery.filter(({ id }) => id !== card.id)] }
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
