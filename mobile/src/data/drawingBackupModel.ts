import { drawingById, normalizeLearningProgress } from '../../../shared'
import type { LearningProgress } from '../../../shared'
import { drawingLessonById } from '../../../shared/lessons/drawingLessons'
import { lessonForSession } from '../features/learn/lessonPractice'
import { undatedDrawingTime, type SavedPracticeSession } from '../../practiceStorageModel'
import { isPaperCopy, isUntouchedDraft } from './paperCopyIdentity'
import { canUseDrawingRecordFile } from './drawingRecords'
import { legacyFavoriteSubjects, mergeLegacyFavoriteSubjects } from './legacyFavoriteSubjects'
import { isHistoricalLegacyPracticeSessionId } from './legacyPractice'
import { createDrawingRestorePlaces, DrawingPhotoReadError, isDeletedDrawing } from './drawingRestoreIdentity'
import type { DrawingRestorePlace, PhotoMatch } from './drawingRestoreIdentity'
import { lessonArchiveParts, lessonDrawingRole, parseBackupLessonAttempts } from './lessonAttempts'
import type { BackupLessonAttempt } from './lessonAttempts'
import { photoAllowsTakeover, restoreLesson } from './lessonRestore'
import type { IdentifiedPhotos, IncomingLesson, LessonRestoreIO, ReconciledDrawing } from './lessonRestore'
import type { StickerPhotos } from './lessonRestoreReplay'
import { mapDrawingImageUris, drawingImageUris } from './practiceImageCleanup'
import type { DrawingImageKind } from './practiceImageCleanup'
import { base64ToBytes, bytesToBase64, inspectImageBytes, stripJpegOrPngMetadata } from './photoMetadata'
import { drawingImageFolders } from './practiceSource'
import { normalizePreviousWorkSession } from './previousWork'

export const maxDrawingBackupMiB = 32
export const maxDrawingBackupBytes = maxDrawingBackupMiB * 1024 * 1024
const maxDrawingImageBytes = 24 * 1024 * 1024
const maxImageCharacters = maxDrawingImageBytes / 3 * 4
const backupFormat = 'TraceBuddy drawings'
/**
 * Version 2 of the envelope adds which lesson attempt is active and what it replaced. `version` stays 1: that is the
 * oldest format that can read the file, and an app that only knows version 1 still opens every drawing in it.
 */
const backupEnvelopeVersion = 2
const maxVectorCharacters = 1024 * 1024
const drawingSvgElements = new Set([
  'svg', 'g', 'path', 'rect', 'line', 'circle', 'ellipse', 'polygon', 'polyline', 'text', 'tspan',
  'defs', 'linearGradient', 'radialGradient', 'stop', 'title', 'desc', 'metadata',
])

type BackupImage = { extension: string; base64: string | null }
export type DrawingBackupSettings = {
  progress: LearningProgress
  artFavorites: string[]
  legacyFavorites: string[]
}
type DrawingBackupContents = DrawingBackupSettings & { drawings: SavedPracticeSession[]; lessonAttempts?: BackupLessonAttempt[] }
export type DrawingBackup = DrawingBackupContents & {
  format: typeof backupFormat
  version: 1
  envelopeVersion?: number
  artFavoritesMigrated: true
  images: BackupImage[]
  /** Lessons whose attempt record in the file is damaged or disagrees with its drawings. Only set when there are some. */
  damagedLessons?: string[]
}

export class DrawingBackupError extends Error {
  constructor(
    readonly reason: 'invalid' | 'too-large' | 'unreadable-deleted',
    /** Recovery records the restore could not read. A temporary photo failure does not count as an unreadable record. */
    readonly unreadableRecoveryRecords = 0,
  ) {
    super({ invalid: 'Invalid drawing backup', 'too-large': 'Drawing backup is too large', 'unreadable-deleted': 'A deleted drawing could not be read' }[reason])
  }
}

function invalid(): never {
  throw new DrawingBackupError('invalid')
}

function checkSize(size: number, limit = maxDrawingBackupBytes) {
  if (size > limit) throw new DrawingBackupError('too-large')
}

function utf8ByteLength(value: string) {
  // Count directly to avoid allocating another copy of the backup's bytes.
  let bytes = value.length
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x80) continue
    const next = value.charCodeAt(i + 1)
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      bytes += 2
      i += 1
    } else bytes += code < 0x800 ? 1 : 2
  }
  return bytes
}

type BackupImageFileIO = {
  getInfo: (uri: string) => Promise<{ exists: false } | { exists: true; isDirectory: boolean; size: number }>
  readBase64: (uri: string) => Promise<string>
  readCleanImage?: (uri: string, maxBytes: number) => Promise<BackupImage>
}

/** Uploads and paper photos (tracebuddy-keepsakes) are the drawing image folders. */
export function isDrawingImageFile(uri: string, documentDirectory: string | null) {
  const root = documentDirectory ? drawingImageFolders.map((folder) => `${documentDirectory}${folder}/`).find((folder) => uri.startsWith(folder)) : undefined
  return root !== undefined && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(uri.slice(root.length))
}

export async function readDrawingBackupImage(uri: string, documentDirectory: string | null, maxBytes: number, io: BackupImageFileIO): Promise<BackupImage> {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(uri)?.[1].toLowerCase() ?? 'jpg'
  if (!isDrawingImageFile(uri, documentDirectory)) return { extension, base64: null }
  if (io.readCleanImage) return io.readCleanImage(uri, maxBytes)
  const info = await io.getInfo(uri)
  if (!info.exists || info.isDirectory || info.size === 0) return { extension, base64: null }
  checkSize(info.size, maxBytes)
  const rawBase64 = await io.readBase64(uri)
  if (!rawBase64) return { extension, base64: null }
  const rawBytes = base64ToBytes(rawBase64)
  const report = inspectImageBytes(rawBytes)
  if (!report.hasMetadata) return { extension, base64: rawBase64 }
  const stripped = stripJpegOrPngMetadata(rawBytes)
  if (!stripped) return { extension, base64: null }
  checkSize(stripped.bytes.length, maxBytes)
  return { extension: stripped.extension, base64: bytesToBase64(stripped.bytes) }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

function stringList(value: unknown) {
  if (!Array.isArray(value) || value.length > 5000 || !value.every((id) => typeof id === 'string' && id.length <= 512)) return invalid()
  return value as string[]
}

function imageReference(index: number) {
  return `tracebuddy-image:${index}`
}

function referenceIndex(uri: string, count: number) {
  const match = /^tracebuddy-image:(0|[1-9][0-9]{0,5})$/.exec(uri)
  if (!match || Number(match[1]) >= count) return invalid()
  return Number(match[1])
}

function validImage(image: unknown): BackupImage {
  const { extension, base64 } = object(image)
  if (typeof extension !== 'string' || !/^[a-z0-9]{1,8}$/.test(extension)) return invalid()
  if (base64 === null) return { extension, base64 }
  if (typeof base64 !== 'string') return invalid()
  checkSize(base64.length, maxImageCharacters)
  const paddingAt = base64.indexOf('=')
  // Damaged bytes cost one photo, not the rest of the backup.
  if (base64.length === 0 || base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(base64)
    || (paddingAt !== -1 && !/^={1,2}$/.test(base64.slice(paddingAt)))) return { extension, base64: null }
  return { extension, base64 }
}

function checkSvg(svg: string | undefined) {
  if (svg === undefined || svg === '') return
  checkSize(svg.length, maxVectorCharacters)
  // Saved guides are embedded line art. Reject external references and
  // elements such as <use> that can recursively expand into native views.
  const markup = svg.replace(/^\s*<\?xml\s[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '')
  if (!/^\s*<svg[\s/>]/.test(markup)) return invalid()

  const tags = []
  let rootEnded = false
  for (const [tag, close, name, attributes] of markup.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?=[\s/>])((?:"[^"<>]*"|'[^'<>]*'|[^"'<>])*)>|</g)) {
    if (rootEnded || !drawingSvgElements.has(name) || tags.length > 48) return invalid()
    // Scan markup attributes only. Words such as "one =" and "url(x)" are
    // normal drawing text, while the same syntax in an attribute can load a resource.
    if (/\b(?:href|src|on[a-z]+)\s*=/i.test(attributes)
      || /url\s*\(/i.test(attributes.replace(/url\s*\(\s*#[\w:.-]+\s*\)/gi, ''))) return invalid()
    if (close) {
      if (tags.pop() !== name) return invalid()
    } else if (!tag.endsWith('/>')) tags.push(name)
    rootEnded = tags.length === 0
  }
  if (!rootEnded) return invalid()
}

function decodeDrawing(value: unknown, imageCount: number) {
  const candidate = object(value)
  if (candidate.version !== 2 || typeof candidate.sessionId !== 'string' || candidate.sessionId.length > 230
    || typeof candidate.createdAt !== 'string' || !Number.isFinite(Date.parse(candidate.createdAt))
    || typeof candidate.updatedAt !== 'string' || !Number.isFinite(Date.parse(candidate.updatedAt))
    || !Array.isArray(candidate.strokes) || !Array.isArray(candidate.stickers)) return invalid()
  if (!canUseDrawingRecordFile(candidate.sessionId) && !isHistoricalLegacyPracticeSessionId(candidate.sessionId)) return invalid()
  let drawing: SavedPracticeSession | null
  try {
    drawing = normalizePreviousWorkSession(candidate)
  } catch { return invalid() }
  if (!drawing) return invalid()
  for (const stroke of drawing.strokes) {
    checkSize(stroke.path.length, maxVectorCharacters)
    if (/[^MZLHVCSQTAEmzlhvcsqtae\d+.\-,\s]/.test(stroke.path)) return invalid()
  }
  checkSvg(drawing.source.drawingSvg)
  for (const sticker of drawing.stickers) checkSvg(sticker.svg)
  const source = object(candidate.source)
  // In particular, do not accept an upload that the normalizer removed.
  if (source.uploadedImage !== undefined && !drawing.source.uploadedImage) return invalid()
  if (candidate.paperPhoto !== undefined && !drawing.paperPhoto) return invalid()
  for (const uri of drawingImageUris(drawing)) referenceIndex(uri, imageCount)
  return drawing
}

export function parseDrawingBackup(raw: string): DrawingBackup {
  checkSize(utf8ByteLength(raw))
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return invalid() }
  const data = object(parsed)
  if (data.format !== backupFormat || data.version !== 1 || !Array.isArray(data.images)
    || !Array.isArray(data.drawings) || data.drawings.length > 20_000 || data.images.length > 20_000) return invalid()
  const images = data.images.map(validImage)
  const ids = new Set<string>()
  const drawings = data.drawings.map((candidate) => {
    const drawing = decodeDrawing(candidate, images.length)
    if (ids.has(drawing.sessionId)) return invalid()
    ids.add(drawing.sessionId)
    return drawing
  })
  const lessons = parseBackupLessonAttempts(data.lessonAttempts, drawings, typeof data.envelopeVersion === 'number' && data.envelopeVersion >= backupEnvelopeVersion)
  const progress = object(data.progress)
  const steps = object(progress.stepByLessonId)
  stringList(progress.completedLessonIds)
  if (progress.version !== 1 || Object.keys(steps).length > 5000
    || !Object.values(steps).every((step) => typeof step === 'number' && Number.isFinite(step))) return invalid()
  const artFavorites = stringList(data.artFavorites)
  const legacyFavorites = stringList(data.legacyFavorites)
  return {
    format: backupFormat,
    version: 1,
    ...(typeof data.envelopeVersion === 'number' ? { envelopeVersion: data.envelopeVersion } : {}),
    ...(data.lessonAttempts === undefined ? {} : { lessonAttempts: lessons.attempts }),
    ...(lessons.damaged.length ? { damagedLessons: lessons.damaged } : {}),
    artFavoritesMigrated: true,
    drawings,
    images,
    progress: normalizeLearningProgress(progress),
    // Older backups can have subjects in the legacy list. New backups carry
    // the current art list, including removals made since the one-time import.
    artFavorites: data.artFavoritesMigrated === true ? artFavorites : mergeLegacyFavoriteSubjects(artFavorites, legacyFavorites),
    legacyFavorites: [...new Set(legacyFavorites.filter((id) => drawingById(id) || legacyFavoriteSubjects.has(id)))],
  }
}

export async function buildDrawingBackup(
  contents: DrawingBackupContents,
  resolveUri: (uri: string) => string,
  readImage: (uri: string, maxBytes: number) => Promise<BackupImage>,
) {
  const refs = new Map<string, number>()
  const drawings = contents.drawings
    // A lesson's attempt record names its drawing, so the two go into the backup together.
    .filter((drawing) => !isUntouchedDraft(drawing) || lessonDrawingRole(drawing) !== undefined)
    .map((drawing) => mapDrawingImageUris(drawing, (uri) => {
      const resolved = resolveUri(uri)
      if (!refs.has(resolved)) refs.set(resolved, refs.size)
      return imageReference(refs.get(resolved)!)
    }))
  const backup: DrawingBackup = {
    ...contents, format: backupFormat, version: 1, envelopeVersion: backupEnvelopeVersion, lessonAttempts: contents.lessonAttempts ?? [],
    artFavoritesMigrated: true, drawings, images: [],
  }
  let bytes = utf8ByteLength(JSON.stringify({ ...backup, drawings: [] }))
  for (const [index, drawing] of drawings.entries()) {
    decodeDrawing(drawing, refs.size)
    bytes += utf8ByteLength(JSON.stringify(drawing)) + (index === 0 ? 0 : 1)
    checkSize(bytes)
  }
  checkSize(bytes)
  for (const uri of refs.keys()) {
    const remainingBytes = maxDrawingBackupBytes - bytes
    const image = validImage(await readImage(uri, Math.min(maxDrawingImageBytes, Math.floor(remainingBytes / 4) * 3)))
    const metadata = { extension: image.extension, base64: image.base64 === null ? null : '' }
    bytes += utf8ByteLength(JSON.stringify(metadata)) + (image.base64?.length ?? 0) + (backup.images.length === 0 ? 0 : 1)
    checkSize(bytes)
    backup.images.push(image)
  }
  return backup
}

/** Lessons with a drawing or an attempt here or in the backup aren't in `incoming`: restoring those set their own step. */
export function mergeDrawingBackupSettings(local: DrawingBackupSettings, incoming: DrawingBackupSettings): DrawingBackupSettings {
  const stepByLessonId = { ...local.progress.stepByLessonId }
  for (const [lesson, step] of Object.entries(incoming.progress.stepByLessonId)) {
    stepByLessonId[lesson] = Math.max(stepByLessonId[lesson] ?? 0, step)
  }
  return {
    progress: normalizeLearningProgress({
      version: 1,
      completedLessonIds: [...new Set([...local.progress.completedLessonIds, ...incoming.progress.completedLessonIds])],
      stepByLessonId,
    }),
    artFavorites: [...new Set([...local.artFavorites, ...incoming.artFavorites])],
    legacyFavorites: [...new Set([...local.legacyFavorites, ...incoming.legacyFavorites])],
  }
}

export type DrawingRestoreResult = {
  added: number
  /** Replaced by a newer version, or given back a photo that was missing here. */
  updated: number
  /** Already here, the same or newer. */
  unchanged: number
  /** Newer in the backup, but without a photo the drawing here still has. The drawing here was kept. */
  skipped: number
  /** Lesson drawings (or restarts) left out because nothing proves how they relate to the lesson here, which was kept as it is. */
  conflicts: number
  /** Of those, lessons the backup has no drawing to leave out for: it only says the lesson was started over. */
  restartConflicts: number
  /** The same, but the lesson's record in the backup is damaged, so it doesn't say that either. Only set when there are some. */
  recordConflicts?: number
  /** Drawings that are in Recently Deleted here, so the backup's copies stayed out. Only set when there are some. */
  recentlyDeleted?: number
  /** Of the drawings here that the backup covers, those still without a photo. */
  incomplete: number
  /** Photos the backup couldn't supply for skipped and incomplete drawings. */
  missingPhotos: number
  /** Drawings still waiting because a photo couldn't be opened or verified. Only set when non-zero. */
  deferred?: number
  /** Skipped or incomplete drawings whose only photo issue is a temporary read or decode failure. Only set when non-zero. */
  retryablePhotos?: number
  /** True when at least one skipped or incomplete drawing hit a temporary photo read or decode failure. */
  photoReadFailed?: boolean
  /** Not reached before the restore stopped. */
  unfinished: number
  /** The drawings were restored, but favorites or lesson progress couldn't be saved. */
  settingsFailed: boolean
}

export class DrawingRestoreWriteError extends Error {
  constructor(readonly result: DrawingRestoreResult, options: { cause: unknown }) {
    super('Could not finish restoring drawings', options)
  }
}

type DrawingRestoreIO = LessonRestoreIO & {
  writeDrawing: (drawing: SavedPracticeSession) => Promise<unknown>
  /** `keepsake` is a photo of a paper drawing, which has its own folder. */
  writeImage: (image: BackupImage, kind: DrawingImageKind) => Promise<string>
  /** Whether the file is there and holds a whole picture. `written` is what this restore just wrote to it. */
  isImageReadable: (uri: string, written?: string) => Promise<boolean>
  /** Whether there is no whole picture any more. False when that can't be told: then nothing may be dropped because of it. */
  isImageLost: (uri: string, written?: string) => Promise<boolean>
  /** Whether the file holds exactly these bytes. Null asks whether there is no file. 'unknown' when a read fails. */
  hasImage: (uri: string, base64: string | null) => Promise<PhotoMatch>
  writeSettings: (contents: DrawingBackupSettings) => Promise<void>
  /** The drawings in Recently Deleted, and how many more can't be read. A backup never brings one of these back. */
  readRecentlyDeleted?: () => Promise<{ drawings: readonly SavedPracticeSession[]; unreadable: number }>
}

/**
 * The backup without the drawings that are in Recently Deleted here. A lesson whose current drawing is left out also loses
 * its step and attempt, which belong to that drawing. Pictures from its other attempts stay. While something in Recently
 * Deleted can't be read, nothing shows which drawings and steps have to stay out, so the whole restore stops here, before
 * anything is written.
 */
async function withoutRecentlyDeleted(backup: DrawingBackup, io: DrawingRestoreIO) {
  const { drawings: deleted, unreadable } = await io.readRecentlyDeleted?.() ?? { drawings: [], unreadable: 0 }
  if (unreadable > 0) throw new DrawingBackupError('unreadable-deleted', unreadable)
  if (deleted.length === 0) return { backup, left: 0, deleted }
  const isSamePhoto = (uri: string, ref: string) => io.hasImage(uri, backup.images[referenceIndex(ref, backup.images.length)].base64)
  const drawings: SavedPracticeSession[] = []
  const lessons = new Set<string>()
  for (const drawing of backup.drawings) {
    let isDeleted: PhotoMatch = false
    for (const item of deleted) {
      const match = await isDeletedDrawing(item, drawing, isSamePhoto)
      if (match === true) { isDeleted = true; break }
      if (match === 'unknown') isDeleted = 'unknown'
    }
    if (isDeleted === 'unknown') throw new DrawingBackupError('unreadable-deleted')
    const role = lessonDrawingRole(drawing)
    if (!isDeleted) drawings.push(drawing)
    else if (role && !role.archived) lessons.add(role.lesson.id)
  }
  const stepByLessonId = Object.fromEntries(Object.entries(backup.progress.stepByLessonId).filter(([id]) => !lessons.has(id)))
  return {
    backup: {
      ...backup, drawings, progress: { ...backup.progress, stepByLessonId },
      ...(backup.lessonAttempts ? { lessonAttempts: backup.lessonAttempts.filter(({ lessonId }) => !lessons.has(lessonId)) } : {}),
      ...(backup.damagedLessons ? { damagedLessons: backup.damagedLessons.filter((id) => !lessons.has(id)) } : {}),
    },
    left: backup.drawings.length - drawings.length,
    deleted,
  }
}

/** A name for each sticker that is the same in every version of its drawing. */
function stickerSlots({ stickers }: SavedPracticeSession) {
  return stickers.map(({ stickerId }, i) => `sticker:${stickerId}:${stickers.slice(0, i).filter((other) => other.stickerId === stickerId).length}`)
}

/** Each image a drawing uses, by the place it has in the drawing. */
function imageSlots(session: SavedPracticeSession) {
  const slots = new Map<string, { uri: string; kind: DrawingImageKind }>()
  // A decorated paper copy shares its photo with the paper keepsake in tracebuddy-keepsakes/ (which 2.0 rebases,
  // backs up and sweeps alongside uploads/, and 1.x never deletes).
  if (session.source.uploadedImage) {
    slots.set('source', { uri: session.source.uploadedImage.uri, kind: isPaperCopy(session) ? 'keepsake' : 'drawing' })
  }
  if (session.paperPhoto) slots.set('paper', { uri: session.paperPhoto.uri, kind: 'keepsake' })
  const names = stickerSlots(session)
  session.stickers.forEach((sticker, i) => {
    if (sticker.kind === 'image' && sticker.uri) slots.set(names[i], { uri: sticker.uri, kind: 'drawing' })
  })
  return slots
}

function withImages(session: SavedPracticeSession, uris: ReadonlyMap<string, string>): SavedPracticeSession {
  const { source, paperPhoto } = session
  const names = stickerSlots(session)
  return {
    ...session,
    source: source.uploadedImage ? { ...source, uploadedImage: { ...source.uploadedImage, uri: uris.get('source') ?? source.uploadedImage.uri } } : source,
    stickers: session.stickers.map((sticker, i) => uris.has(names[i]) ? { ...sticker, uri: uris.get(names[i]) } : sticker),
    ...(paperPhoto ? { paperPhoto: { ...paperPhoto, uri: uris.get('paper') ?? paperPhoto.uri } } : {}),
  }
}

/** Only a real edit date can prove which version is newer. */
function isNewer(incoming: SavedPracticeSession, local: SavedPracticeSession) {
  return local.updatedAt !== undatedDrawingTime && Date.parse(incoming.updatedAt) > Date.parse(local.updatedAt)
}

/**
 * The caller holds the drawing and preference queues. Each committed drawing survives a retry. A drawing here changes
 * only when the backup has a newer version that loses no photo, or has a photo that is missing here.
 */
export async function mergeDrawingBackup(whole: DrawingBackup, io: DrawingRestoreIO): Promise<DrawingRestoreResult> {
  const { backup, left, deleted } = await withoutRecentlyDeleted(whole, io)
  const result: DrawingRestoreResult = {
    ...(left ? { recentlyDeleted: left } : {}),
    added: 0, updated: 0, unchanged: 0, skipped: 0, conflicts: 0, restartConflicts: 0, incomplete: 0, missingPhotos: 0, unfinished: backup.drawings.length, settingsFailed: false,
  }
  const backupImage = (ref: string) => backup.images[referenceIndex(ref, backup.images.length)]
  const findPlace = createDrawingRestorePlaces({ ...io, isSamePhoto: (uri, ref) => io.hasImage(uri, backupImage(ref).base64) })
  const restoredImages = new Map<string, { uri: string; readable: boolean; lost: boolean }>()
  const missing = new Set<string>()
  // Nothing else writes photos during a restore, so each file is checked once.
  const readable = new Map<string, Promise<boolean>>()
  function isReadable(uri: string, written?: string) {
    const known = readable.get(uri) ?? io.isImageReadable(uri, written)
    readable.set(uri, known)
    return known
  }
  const lost = new Map<string, Promise<boolean>>()
  function isLost(uri: string, written?: string) {
    const known = lost.get(uri) ?? io.isImageLost(uri, written)
    lost.set(uri, known)
    return known
  }

  /** Writes the image once for each folder that needs it. Damaged bytes are kept for a drawing that has nothing better. */
  async function restoreImage(ref: string, kind: DrawingImageKind) {
    const key = `${kind}:${ref}`
    let restored = restoredImages.get(key)
    if (!restored) {
      const image = backupImage(ref)
      const uri = await io.writeImage(image, kind)
      const ok = image.base64 !== null && await isReadable(uri, image.base64)
      restored = { uri, readable: ok, lost: !ok && (image.base64 === null || await isLost(uri, image.base64)) }
      restoredImages.set(key, restored)
    }
    return restored
  }

  /**
   * Which of a lesson's sticker photos are the same, by what is in them. The backup can have one photo twice, and a photo
   * restored here before has a new file name. One that is here already isn't written again.
   */
  async function identifyPhotos(here: readonly SavedPracticeSession[], incoming: readonly SavedPracticeSession[]): Promise<IdentifiedPhotos> {
    const photos: StickerPhotos = {}
    const unknown = new Set<string>()
    const addresses = (drawings: readonly SavedPracticeSession[]) =>
      [...new Set(drawings.flatMap(({ stickers }) => stickers.flatMap(({ kind, uri }) => kind === 'image' && uri !== undefined ? [uri] : [])))]
    const refs = addresses(incoming)
    if (refs.length === 0) return { photos, unknown }
    for (const uri of addresses(here)) {
      photos[uri] = uri
      if (!await isReadable(uri)) {
        if (await isLost(uri)) photos[uri] = null
        else unknown.add(uri)
        continue
      }
      for (const ref of refs) {
        const { base64 } = backupImage(ref)
        if (base64 === null) continue
        const match = await io.hasImage(uri, base64)
        if (match === 'unknown') { unknown.add(uri); break }
        if (!match) continue
        // Two files here can hold one photo. Either will do for the backup's.
        photos[uri] = photos[ref] ??= uri
        if (!restoredImages.has(`drawing:${ref}`)) restoredImages.set(`drawing:${ref}`, { uri, readable: true, lost: false })
        break
      }
    }
    for (const ref of refs) {
      const { base64 } = backupImage(ref)
      // Two photos the backup doesn't have aren't known to be one.
      const twin = base64 === null ? undefined : refs.find((other) => photos[other] && backupImage(other).base64 === base64)
      const twinRestored = twin ? restoredImages.get(`drawing:${twin}`) : undefined
      if (twinRestored?.readable && !restoredImages.has(`drawing:${ref}`)) restoredImages.set(`drawing:${ref}`, twinRestored)
      const { uri, readable: imageReadable, lost: imageLost } = await restoreImage(ref, 'drawing')
      photos[ref] = imageLost ? null : twin ? photos[twin] : ref
      photos[uri] = photos[ref]
      if (!imageReadable && !imageLost) {
        unknown.add(ref)
        unknown.add(uri)
      }
    }
    return { photos, unknown }
  }

  /** The backup's version of a drawing against the one here, with its photos written but not the drawing itself. */
  async function reconcile(drawing: SavedPracticeSession, local: SavedPracticeSession | null): Promise<ReconciledDrawing> {
    const incoming = imageSlots(drawing)
    const here = local ? imageSlots(local) : new Map<string, { uri: string; kind: DrawingImageKind }>()
    const missingHere = new Set<string>()
    const lostHere = new Set<string>()
    const unknownHere = new Set<string>()
    for (const [slot, { uri }] of here) {
      if (await isReadable(uri)) continue
      missingHere.add(slot)
      if (await isLost(uri)) lostHere.add(slot)
      else unknownHere.add(slot)
    }
    const newer = !local || isNewer(drawing, local)

    const uris = new Map<string, string>()
    const unreadable = new Set<string>()
    const unknownIncoming = new Set<string>()
    for (const [slot, { uri: ref, kind }] of incoming) {
      if (!newer && !missingHere.has(slot)) continue
      const image = await restoreImage(ref, kind)
      if (!photoAllowsTakeover(image)) {
        unreadable.add(slot)
        if (!image.lost) unknownIncoming.add(slot)
      }
      // Keep the backup's written file when it isn't known lost; only fall back to the local URI when the backup lost it.
      uris.set(slot, image.lost ? here.get(slot)?.uri ?? image.uri : image.uri)
    }
    if (newer) {
      // Unverified photo data never authorizes replacing a local photo that isn't known to be lost.
      const droppedPaperPhoto = Boolean(local?.paperPhoto && !drawing.paperPhoto)
      // Only a known-readable local photo (!missingHere) is a permanent blocker; a slot in unknownHere may turn out
      // lost on a clean retry, which would let the newer drawing restore.
      const permanentlyBlocked = droppedPaperPhoto
        || [...unreadable].some((slot) => !unknownIncoming.has(slot) && here.has(slot) && !missingHere.has(slot))
      const blockedByUnknownLocal = [...unreadable].some((slot) => unknownHere.has(slot))
      const losesPhoto = Boolean(local && (droppedPaperPhoto
        || [...unreadable].some((slot) => here.has(slot) && !lostHere.has(slot))))
      if (losesPhoto) {
        return {
          outcome: 'skipped', session: null, newer: false, withoutPhoto: unreadable, unknownPhoto: unknownIncoming,
          ...(permanentlyBlocked ? { permanentSkip: true } : {}),
          ...(blockedByUnknownLocal ? { blockedByUnknownLocal: true } : {}),
        }
      }
      return { outcome: local ? 'updated' : 'added', session: withImages(drawing, uris), newer: true, withoutPhoto: unreadable, unknownPhoto: unknownIncoming }
    }
    // Only a structurally lost local photo may be replaced by an older/equal backup, and only with a verified readable photo.
    const repaired = [...lostHere].filter((slot) => uris.has(slot) && !unreadable.has(slot))
    if (repaired.length === 0) {
      const retryable = new Set([...unknownHere, ...[...lostHere].filter((slot) => unknownIncoming.has(slot))])
      return { outcome: 'unchanged', session: null, newer: false, withoutPhoto: missingHere, unknownPhoto: retryable }
    }
    const repairedUris = new Map(repaired.map((slot) => [slot, uris.get(slot)!]))
    repaired.forEach((slot) => {
      missingHere.delete(slot)
      lostHere.delete(slot)
    })
    const retryable = new Set([...unknownHere, ...[...lostHere].filter((slot) => unknownIncoming.has(slot))])
    return { outcome: 'updated', session: withImages(local, repairedUris), newer: false, withoutPhoto: missingHere, unknownPhoto: retryable }
  }

  function report(drawing: SavedPracticeSession, id: string, { outcome, withoutPhoto, unknownPhoto, permanentSkip, blockedByUnknownLocal }: ReconciledDrawing) {
    const incoming = imageSlots(drawing)
    result[outcome] += 1
    if (outcome !== 'skipped' && withoutPhoto.size > 0) result.incomplete += 1
    if (!permanentSkip && (outcome === 'skipped' || withoutPhoto.size > 0) && (unknownPhoto.size > 0 || blockedByUnknownLocal)) {
      result.photoReadFailed = true
      if (unknownPhoto.size > 0 && [...withoutPhoto].every((slot) => unknownPhoto.has(slot))) {
        result.retryablePhotos = (result.retryablePhotos ?? 0) + 1
      }
    }
    for (const slot of withoutPhoto) missing.add(incoming.get(slot)?.uri ?? `${id}:${slot}`)
    result.missingPhotos = missing.size
  }

  async function restoreDrawing(drawing: SavedPracticeSession) {
    let place: DrawingRestorePlace
    try { place = await findPlace(drawing) } catch (error) {
      if (error instanceof DrawingPhotoReadError) {
        result.deferred = (result.deferred ?? 0) + 1
        result.unfinished -= 1
        return
      }
      throw error
    }
    const reconciled = await reconcile(drawing, place.local)
    if (reconciled.session) await io.writeDrawing({ ...reconciled.session, sessionId: place.id })
    report(drawing, place.id, reconciled)
    result.unfinished -= 1
  }

  // A lesson is restored as a whole, at the place of its first drawing in the file: its active drawing, its step and
  // the pictures from earlier attempts have to agree.
  const { stepByLessonId } = backup.progress
  const lessons = new Map<string, IncomingLesson>()
  for (const drawing of backup.drawings) {
    const lesson = lessonDrawingRole(drawing)?.lesson
    if (!lesson) continue
    const group = lessons.get(lesson.id)
    if (group) group.drawings.push(drawing)
    else lessons.set(lesson.id, {
      lesson, drawings: [drawing], attempt: backup.lessonAttempts?.find(({ lessonId }) => lessonId === lesson.id),
      damaged: backup.damagedLessons?.includes(lesson.id) ?? false, step: stepByLessonId[lesson.id],
    })
  }
  // A new attempt still has a place to keep when every picture from before it was deleted.
  const withoutDrawings: IncomingLesson[] = (backup.lessonAttempts ?? []).filter(({ lessonId }) => !lessons.has(lessonId))
    .flatMap((attempt) => {
      const lesson = drawingLessonById(attempt.lessonId)
      return lesson ? [{ lesson, drawings: [], attempt, damaged: false, step: attempt.step }] : []
    })
  for (const id of backup.damagedLessons ?? []) {
    const lesson = lessons.has(id) ? undefined : drawingLessonById(id)
    if (lesson) withoutDrawings.push({ lesson, drawings: [], damaged: true, step: undefined })
  }
  const handled = new Set<string>()
  const restored = new Set<string>()
  const deferredLessons = new Set<string>()
  async function restoreWholeLesson(incoming: IncomingLesson) {
    if (handled.has(incoming.lesson.id)) return
    handled.add(incoming.lesson.id)
    try {
      await restoreLesson(incoming, io, reconcile, (drawing, outcome) => {
        if (outcome === 'conflict') result.conflicts += 1
        else report(drawing, drawing.sessionId, outcome)
        result.unfinished -= 1
      }, (restarted) => {
        result.conflicts += 1
        if (restarted) result.restartConflicts += 1
        else result.recordConflicts = (result.recordConflicts ?? 0) + 1
      }, identifyPhotos, deleted)
      restored.add(incoming.lesson.id)
    } catch (error) {
      if (!(error instanceof DrawingPhotoReadError)) throw error
      result.deferred = (result.deferred ?? 0) + Math.max(1, incoming.drawings.length)
      result.unfinished -= incoming.drawings.length
      deferredLessons.add(incoming.lesson.id)
    }
  }

  /** Steps of lessons nothing was drawn in. Any other step belongs to one attempt and isn't merged on its own. */
  async function settingsWithoutLessonSteps(): Promise<DrawingBackupSettings> {
    // A restored lesson can have gone on with a drawing whose Draw again never finished, so that is over too.
    for (const id of restored) await io.readLessonProgress(id)
    const attempts = (await io.readLessonProgress()).lessonAttempts?.byLessonId ?? {}
    const drawn = new Set([...restored, ...deferredLessons, ...Object.keys(attempts), ...(backup.damagedLessons ?? [])])
    for (const id of await io.listDrawingIds()) {
      const lesson = lessonForSession(id) ?? lessonArchiveParts(id)?.lesson
      if (lesson) drawn.add(lesson.id)
    }
    const steps = Object.fromEntries(Object.entries(stepByLessonId).filter(([lessonId]) => !drawn.has(lessonId)))
    return { ...backup, progress: { ...backup.progress, stepByLessonId: steps } }
  }

  try {
    for (const drawing of backup.drawings) {
      const lesson = lessonDrawingRole(drawing)?.lesson
      if (lesson) await restoreWholeLesson(lessons.get(lesson.id)!)
      else await restoreDrawing(drawing)
    }
    for (const lesson of withoutDrawings) await restoreWholeLesson(lesson)
  } catch (cause) {
    throw new DrawingRestoreWriteError(result, { cause })
  }
  try { await io.writeSettings(await settingsWithoutLessonSteps()) } catch { result.settingsFailed = true }
  return result
}
