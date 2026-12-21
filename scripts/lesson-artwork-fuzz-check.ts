// Random sequences on two devices against the one rule for lesson artwork (lessonArtworkInvariant.ts): a mark a child made
// is never removed from every picture on a device unless the child removed it, by undo or erase, on that picture. Delete and
// Start over take a picture to Recently Deleted (#107): afterwards it is there or in My drawings, whole, and never in both.
// A lesson that has started again since isn't touched when the older work comes back, which makes one picture (#108).
// Each picture is checked whole: its strokes in order (also the ones under an eraser), their lesson steps, where its stickers
// are, what their photos show, and its stamp.
// The real storage, lesson, library and backup modules run over in-memory fakes. A relaunch is a fresh set of modules.
// Synthetic data only. No device render.
//
//   LESSON_FUZZ_SEEDS=5000 npx tsx scripts/lesson-artwork-fuzz-check.ts    more seeds
//   LESSON_FUZZ_FROM=1234 LESSON_FUZZ_SEEDS=1 …                            one seed
//   LESSON_FUZZ_REPLAY='[…]' …                                             the steps a failure printed
import assert from 'node:assert/strict'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import type { DrawingLesson } from '../shared/lessons/drawingLessons'
import { toggleStamp } from '../mobile/finishFindModel'
import type { PracticeSticker, PracticeStroke, SavedPracticeSession } from '../mobile/practiceStorageModel'
import { drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { hasDrawingContent, newDrawing, nextEditTime } from '../mobile/src/data/drawingSession'
import { lessonArchiveParts, parseLessonAttemptRecord, parseLessonProgress } from '../mobile/src/data/lessonAttempts'
import { recentlyDeletedPhotoPrefix, recentlyDeletedPrefix } from '../mobile/src/data/libraryReplay'
import { openDrawingLease, previousWorkSessionKey } from '../mobile/src/data/previousWork'
import { learningProgressKey } from '../mobile/src/data/storageKeys'
import { emptyLessonEditHistory, undoLessonStepEdit } from '../mobile/src/features/draw/drawingHistory'
import { lessonArchiveId, lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import { pngVariants } from './image-fixtures'
import { copyFiles, setFileTimeSource } from './file-times'
import { backupJson, docs, nativeEnv, recordRoot, replayRoot, withinTurns } from './native-storage-fakes'
import { olderApp } from './older-app'

// --- Time -------------------------------------------------------------------------------------------------------------------
const RealDate = Date
let clock = 0
/** Every date the app makes comes from here, so a seed always runs the same way and a device's clock can move back. */
globalThis.Date = class extends RealDate {
  constructor(...args: [] | [number | string | Date]) { super(...(args.length ? args : [clock]) as [number]) }
  static now() { return clock }
} as DateConstructor
/** Attempt IDs are random. These never repeat within a run, and each run has the same ones. */
let ids = 0
/** Set once a step's faulted restore is over, for the clean checks that follow it. */
let faultPassed = false
Math.random = () => ((ids += 1) * 0.6180339887498949) % 1

function randomNumbers(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// --- Pictures ---------------------------------------------------------------------------------------------------------------
const metadata = drawingLessonById('simple/fish')!
const fish = { ...metadata, strokeWidth: 9, steps: Array.from({ length: metadata.stepCount }, () => ({ say: 'Draw', strokes: [], dots: [] })) } as DrawingLesson
const last = fish.steps.length - 1
const slotId = lessonSessionId(fish)
const stroke = (mark: number, lessonStep: number, mode: 'draw' | 'erase' = 'draw'): PracticeStroke => ({
  path: `M ${mark} 0 L ${mark} 9`, color: '#18243A', width: 4, opacity: 1, mode, lessonStep,
})
const sticker = (mark: number): PracticeSticker => ({ stickerId: 'star', kind: 'shape', label: `${mark}`, x: 1, y: 1, width: 90, height: 90, rotation: 0, opacity: 1, svg: '<svg/>' })
/** A sticker with a photo is always the same one in the same place, so only the photo can tell two of them apart. */
const photoSticker = (uri: string): PracticeSticker => ({ stickerId: 'shell', kind: 'image', label: 'Shell', x: 5, y: 5, width: 90, height: 90, rotation: 0, opacity: 1, uri })
/** Whole little pictures with distinct valid PNG pixel data, in base64. */
const photoFiles = [...pngVariants]
/** What the photo at each address shows, on any device or in a backup. Addresses are never used twice. Null: the file is gone. */
const photoAt = new Map<string, string | null>()
const isPhotoFile = (uri: string) => uri.startsWith(`${docs}tracebuddy-uploads/`)
function seePhotos(files: ReadonlyMap<string, string>) {
  for (const [uri, bytes] of files) if (isPhotoFile(uri)) photoAt.set(uri, bytes)
}
/** A backup's drawings, with each photo's address naming what it shows. */
function drawingsIn(json: string): SavedPracticeSession[] {
  const { drawings, images } = JSON.parse(json) as { drawings: SavedPracticeSession[]; images: { base64: string | null }[] }
  return drawings.map((drawing) => ({ ...drawing, stickers: drawing.stickers.map((item) => {
    if (item.kind !== 'image') return item
    const bytes = images[Number(item.uri!.split(':')[1])].base64
    photoAt.set(`backup photo ${bytes}`, bytes)
    return { ...item, uri: `backup photo ${bytes}` }
  }) }))
}
const photoText = ({ kind, uri }: PracticeSticker) => {
  if (kind !== 'image') return ''
  const bytes = photoAt.get(uri!)
  return bytes ? ` photo ${photoFiles.indexOf(bytes) + 1}` : ' photo gone'
}
const stamps = ['star', 'heart', 'sun'] as const
const markOf = ({ path }: PracticeStroke) => Number(path.split(' ')[1])
const strokeText = (item: PracticeStroke) => `${item.mode === 'erase' ? 'E' : ''}${markOf(item)}${item.lessonStep ? `/${item.lessonStep}` : ''}`
/** Everything on a picture. The app draws strokes in this order, erasers included, and the rest on top (SvgPracticeInk.tsx). */
const strokesOf = ({ strokes }: SavedPracticeSession) => strokes.map((item) => `${strokeText(item)} ${item.color} ${item.width} ${item.opacity}`)
const onTopOf = ({ stickers, stamp }: SavedPracticeSession) =>
  [...stickers.map((item) => `sticker ${item.label} at ${item.x},${item.y} ${item.width}x${item.height} turned ${item.rotation}${photoText(item)}`), ...(stamp ? [`stamp ${stamp}`] : [])]
const hasMarks = (drawing: SavedPracticeSession) => strokesOf(drawing).length + onTopOf(drawing).length > 0
const sameMarks = (a: SavedPracticeSession, b: SavedPracticeSession) =>
  JSON.stringify([strokesOf(a), onTopOf(a).sort()]) === JSON.stringify([strokesOf(b), onTopOf(b).sort()])

/** A later drawing can have the same ID and look the same, like a lesson with only a stamp. It began at another time. */
const isItem = (item: SavedPracticeSession, drawing: SavedPracticeSession) =>
  item.sessionId === drawing.sessionId && item.createdAt === drawing.createdAt && sameMarks(item, drawing)

/**
 * Whether `goes` is whole in `stays`: every stroke in the same order, every sticker where it was, and the stamp. Nothing it
 * showed may be under a new eraser, unless `stays` is the same picture (the lesson's drawing, or the archive with that ID)
 * with only more on top and no older than it: undoing the eraser brings the ink back. An eraser in any other picture is no
 * excuse. A photo whose file is gone has nothing to lose. This says what the app has to do without using its code.
 */
function covers(stays: SavedPracticeSession, goes: SavedPracticeSession) {
  const onTop = onTopOf(stays)
  const gone = / photo gone$/
  const found = (item: string) => {
    const same = onTop.indexOf(item)
    return same >= 0 || !gone.test(item) ? same : onTop.findIndex((other) => other.replace(/ photo \d$/, '') === item.replace(gone, ''))
  }
  if (!onTopOf(goes).every((item) => found(item) >= 0 && onTop.splice(found(item), 1))) return false
  const [there, here] = [strokesOf(stays), strokesOf(goes)]
  let next = 0
  for (const item of there) if (item === here[next]) next += 1
  if (next < here.length) return false
  const shown = (list: string[]) => list.slice(list.findLastIndex((item) => item.startsWith('E')) + 1)
  const seen = shown(there)
  if (shown(here).every((item) => seen.includes(item))) return true
  return stays.sessionId === goes.sessionId && stays.createdAt === goes.createdAt
    && Date.parse(stays.updatedAt) >= Date.parse(goes.updatedAt) && here.every((item, i) => item === there[i])
}
const missingFrom = (pictures: readonly SavedPracticeSession[], needed: readonly SavedPracticeSession[]) =>
  needed.filter((drawing) => hasMarks(drawing) && !pictures.some((picture) => covers(picture, drawing)))
const show = (drawing: SavedPracticeSession) =>
  `${drawing.sessionId === slotId ? 'lesson' : drawing.sessionId.replace(`keepsake-${slotId}-`, 'archive ')} @${drawing.updatedAt}${drawing.lessonFinished ? ' finished' : ''}: ${[...drawing.strokes.map(strokeText), ...drawing.stickers.map((item) => `s${item.label}@${item.x},${item.y}${photoText(item)}`), ...(drawing.stamp ? [drawing.stamp] : [])].join(' ')}`

// --- A run -------------------------------------------------------------------------------------------------------------------
type Env = ReturnType<typeof nativeEnv>
const kinds = ['draw', 'draw on', 'sticker', 'move', 'stamp', 'undo', 'clear', 'erase', 'redraw', 'finish', 'again', 'delete', 'start over', 'recover', 'delete all', 'color', 'edit archive', 'rub archive', 'undo archive', 'photo', 'photo on archive', 'lose photo',
  'back up', 'older back up', 'damaged back up', 'restore', 'restore twice', 'older draw', 'older finish', 'older again', 'older color', 'older step', 'relaunch', 'clock', 'tear', 'mend', 'recover through'] as const
type Kind = typeof kinds[number]
const weights: Record<Kind, number> = {
  draw: 10, 'draw on': 4, sticker: 2, move: 2, stamp: 3, undo: 4, clear: 1, erase: 3, redraw: 2, finish: 6, again: 9, delete: 4, 'start over': 3, recover: 6, 'delete all': 1, color: 6, 'edit archive': 5, 'rub archive': 2, 'undo archive': 2, photo: 3, 'photo on archive': 2, 'lose photo': 1,
  'back up': 12, 'older back up': 3, 'damaged back up': 2, restore: 16, 'restore twice': 4,
  'older draw': 3, 'older finish': 1, 'older again': 2, 'older color': 2, 'older step': 2, relaunch: 3, clock: 5, tear: 1, mend: 2,
  'recover through': 0, // Only in the sequences that `makeSteps` adds at the end.
}
/** `read kept`: one drawing in Recently Deleted can't be compared with My drawings, so it stays unsettled (#107). */
type Unread = 'read slot' | 'read archive' | 'read photo' | 'decode photo' | 'look' | 'read kept'
/** `unread`: something can't be read either, all through the same step. */
type Fault = { kind: 'stop' | 'one' | 'full' | 'lost' | 'no marker' | Unread; at: number; unread?: Unread }
/** Everything a step needs, decided up front, so a failing run can leave steps out and still mean the same. */
type Step = { kind: Kind; device: 0 | 1; pick: number; fault?: Fault }
type Device = {
  kv: Map<string, string>; files: Map<string, string>; env: Env
  /** What a family found here after the last step. */
  pictures: SavedPracticeSession[]
  /** Pictures a probe moved out of Recently Deleted on its copy of the files. */
  replayed: Set<SavedPracticeSession>
  /** What was in Recently Deleted then. */
  kept: SavedPracticeSession[]
  /** The lesson's saved step then. */
  step?: number
  /** Files damaged here that nothing has replaced yet. */
  torn: Set<string>
  /** A Delete all stopped here: the creation times of every drawing there was when it started. Those go, and no others. */
  deleting?: Set<string>
}
/** What a step may do to the pictures. Every other one has to stay whole. */
type Outcome = {
  /** One picture the child changed (`to`) or took away (null). Until `saved`, it may also still be as it was. */
  edits: { from: SavedPracticeSession | null; to: SavedPracticeSession | null; saved: boolean }[]
  /** What a restore says it brought. */
  brought: SavedPracticeSession[]
  /** Pictures a grown-up deleted or started over. Each has to be in My drawings or in Recently Deleted. */
  moved?: SavedPracticeSession[]
  /** A successful Start over keeps this page in Recently Deleted. */
  cleared?: SavedPracticeSession
  deleteAll?: 'asked' | 'done'
  /** The drawings in the file a restore read. If it finished an earlier Delete all first, it can bring deleted ones back. */
  inBackup?: SavedPracticeSession[]
}
const totals = { steps: 0, restores: 0, deferred: 0, conflicts: 0, faults: 0, learnBlocked: 0, deletedAll: 0, deleteAllStopped: 0, deleteAllNotRecorded: 0, deleteAllUnread: 0, drawnBeforeDeleteAll: 0, keptThroughDeleteAll: 0, recentlyDeleted: 0, recovered: 0, copied: 0, recoveredThrough: 0, placeTaken: 0, leftOut: 0, keptUnread: 0 }

const at = <T>(list: readonly T[], pick: number) => list[Math.floor(pick * list.length)] as T | undefined
const copyOf = ({ kv, files }: { kv: Map<string, string>; files: Map<string, string> }) => nativeEnv({ kv: new Map(kv), files: copyFiles(files) })
const fileOf = (id: string) => recordRoot + drawingRecordFileName(id)
/** The creation time of every stored copy of a drawing, read without the app. */
const createdOn = ({ kv, files }: Device) => [...kv, ...files].flatMap(([key, raw]) => {
  const deleted = key.startsWith(`${replayRoot}repair/${recentlyDeletedPrefix}`)
  if (!key.startsWith(previousWorkSessionKey('')) && !key.startsWith(recordRoot) && !deleted) return []
  try { return [(deleted ? JSON.parse(raw).session : JSON.parse(raw) as SavedPracticeSession).createdAt] } catch { return [] }
})
const progressOf = (env: Env) => parseLessonProgress(env.kv.get(learningProgressKey) ?? null)
const legacySize = { width: 370, height: 564 }

function inject(env: Env, { kind, at: when, unread }: Fault, pick: number) {
  if (unread) inject(env, { kind: unread, at: when }, pick)
  let writes = 0
  const fails = () => (kind === 'stop' ? (writes += 1) >= when : (writes += 1) === when)
  if (kind === 'stop' || kind === 'one') Object.assign(env.faults, { writeFails: fails, copyFails: fails, setFails: fails, removeFails: fails })
  if (kind === 'full') {
    // Removing still works. A write that is already under way can still fit.
    const full = () => (writes += 1) >= when
    Object.assign(env.faults, { writeFails: full, copyFails: full, setFails: full })
    env.fileSystem.getFreeDiskStorageAsync = async () => 1000
  }
  if (kind === 'no marker') {
    // No Delete all marker can be saved, and later nothing can be removed either.
    env.faults.writeFails = (uri) => uri.startsWith(`${replayRoot}clear`)
    env.faults.removeFails = (uri) => !uri.startsWith(`${replayRoot}clear`) && (writes += 1) >= when
  }
  if (kind === 'lost') env.faults.moveLost = fails
  if (kind === 'read slot') env.faults.readFails = (uri) => uri.startsWith(fileOf(slotId))
  if (kind === 'read photo') env.faults.readFails = isPhotoFile
  if (kind === 'decode photo') env.faults.decodeFails = isPhotoFile
  if (kind === 'look') env.faults.infoFails = (uri) => uri.startsWith(recordRoot) && fails()
  if (kind === 'read kept') {
    const ids = [...env.files].filter(([uri]) => uri.startsWith(`${replayRoot}repair/${recentlyDeletedPrefix}`) && !uri.includes(recentlyDeletedPhotoPrefix))
      .map(([, raw]) => (JSON.parse(raw) as { session: SavedPracticeSession }).session.sessionId).sort()
    const id = at(ids, pick)
    if (id === undefined) return
    totals.keptUnread += 1
    env.faults.infoFails = (uri) => uri.startsWith(fileOf(id))
  }
  if (kind === 'read archive') {
    const file = at([...env.files.keys()].filter((uri) => uri.startsWith(`${recordRoot}keepsake`)).sort(), pick)
    env.faults.readFails = (uri) => uri === file
  }
}

const newFish = (): SavedPracticeSession => ({ ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: slotId, title: 'Fish' })

async function run(steps: readonly Step[], trace?: (line: string) => void) {
  // Exercise whole-second modification times and clock rollbacks in Delete all checks.
  setFileTimeSource(() => Math.floor(Date.now() / 1000))
  clock = RealDate.parse('2026-03-01T00:00:00.000Z')
  const clocks = [clock, clock]
  ids = 0
  photoAt.clear() // IDs start over too, so another run's photo can have the same address.
  let mark = 100
  const devices = [0, 1].map((): Device => {
    const env = nativeEnv()
    return { kv: env.kv, files: env.files, env, pictures: [], replayed: new Set(), kept: [], torn: new Set() }
  })
  const backups: string[] = []

  /** What a family finds on this device after a relaunch, without changing what is on it. */
  async function look(device: Device) {
    seePhotos(device.files)
    const env = copyOf(device)
    const gallery = await withinTurns(env.galleryDrawings(), 'My drawings')
    const learn = await withinTurns(nativeEnv(env).lessons.readLessonAttempt(fish), 'Learn').then(({ drawing }) => ({ drawing }), (error: Error) => ({ error }))
    const drawing = 'drawing' in learn ? learn.drawing : null
    const { items, unreadable } = await withinTurns(env.library.readRecentlyDeleted(), 'Recently Deleted')
    assert.equal(unreadable, 0, 'everything in Recently Deleted can be read')
    const pictures = [...gallery.filter(({ sessionId }) => sessionId !== drawing?.sessionId), ...(drawing ? [drawing] : [])]
    const replayed = new Set<SavedPracticeSession>()
    for (const [uri, raw] of device.files) {
      if (!uri.startsWith(`${replayRoot}repair/${recentlyDeletedPrefix}`)
        || uri.startsWith(`${replayRoot}repair/${recentlyDeletedPhotoPrefix}`) || env.files.has(uri)) continue
      const { session } = JSON.parse(raw) as { session: SavedPracticeSession }
      const file = fileOf(session.sessionId)
      if (env.files.get(file) === device.files.get(file)) continue
      const restored = pictures.find((picture) => isItem(session, picture))
      if (restored) replayed.add(restored)
    }
    return { kept: items.map(({ session }) => session), env: nativeEnv(env), gallery, learn, pictures, replayed }
  }

  async function check(device: Device, { edits, brought, moved = [], cleared, deleteAll, inBackup }: Outcome, label: string, older: boolean) {
    const { env, gallery, learn, pictures, kept, replayed } = await look(device)
    const list = (drawings: readonly SavedPracticeSession[]) => drawings.map((drawing) => `\n  ${show(drawing)}`).join('')
    // Once a Delete all has saved its marker, what existed then goes, whatever an older app did to it since. Everything
    // else stays. If this step finished it, what the step then drew or restored is new, also with the same creation time.
    const since = new Set(device.env.markers().length ? [] : [...edits.flatMap(({ to }) => to ?? []), ...brought, ...inBackup ?? []].map(({ createdAt }) => createdAt))
    const goes = ({ createdAt }: SavedPracticeSession) => (device.deleting?.has(createdAt) ?? false) && !since.has(createdAt)
    if (device.deleting) {
      assert.deepEqual([...pictures, ...kept].filter(goes).map(show), [], `${label}: Delete all left something that existed when it started`)
      assert.deepEqual(env.markers(), [], `${label}: Delete all finishes`)
      totals.keptThroughDeleteAll += pictures.length
    }
    const others = device.pictures.filter((drawing) => !goes(drawing))
    for (const { from, to, saved } of edits) {
      const same = from ? others.filter((drawing) => sameMarks(drawing, from)) : []
      const edited = same.find(({ sessionId }) => sessionId === from!.sessionId) ?? same[0]
      if (edited) others.splice(others.indexOf(edited), 1)
      if (to && goes(to)) continue
      const either = [...(to ? [to] : []), ...(from && !saved ? [from] : [])]
      assert.ok(!to || missingFrom(pictures, either).length < either.length, `${label}: no picture has the edited one:${list(either)}\nThere are:${list(pictures)}`)
    }
    // A probe replays on a copy of the files. Only the older app skips replay on the device itself.
    const stillKept = (drawing: SavedPracticeSession) => older && device.replayed.has(drawing)
    const lost = missingFrom(pictures, [...others.filter((drawing) => !stillKept(drawing)), ...brought])
    // Deleted work is in one place: never nowhere, and never in both.
    const safe = missingFrom([...pictures, ...kept], [...device.kept, ...moved, ...others.filter(stillKept)].filter((drawing) => !goes(drawing)))
    assert.ok(safe.length === 0, `${label}: neither My drawings nor Recently Deleted has all of:${list(safe)}\nMy drawings:${list(pictures)}\nRecently Deleted:${list(kept)}`)
    if (cleared && hasMarks(cleared)) assert.ok(kept.some((item) => isItem(cleared, item)), `${label}: the cleared page is missing from Recently Deleted:${list([cleared])}`)
    const twice = kept.filter((item) => pictures.some((drawing) => isItem(item, drawing)))
    assert.deepEqual(twice.map(show), [], `${label}: in My drawings and in Recently Deleted`)
    device.kept = kept
    device.replayed = replayed
    if (deleteAll === 'done') assert.deepEqual([pictures, kept, progressOf(env).stepByLessonId[fish.id] ?? 0], [[], [], 0], `${label}: something is left`)
    assert.ok(lost.length === 0, `${label}: no picture has all of:${list(lost)}\nThere are:${list(pictures)}`)
    const lessonStep = progressOf(env).stepByLessonId[fish.id]
    if (deleteAll && device.pictures.some((drawing) => drawing.sessionId === slotId && !goes(drawing))) {
      assert.equal(lessonStep, device.step, `${label}: the lesson stays, so its step does too`)
    }
    device.step = lessonStep
    if ('error' in learn) {
      totals.learnBlocked += 1
      assert.ok(device.torn.has(slotId), `${label}: Learn doesn't open: ${learn.error.stack}`)
      // Damaged for good. What shows can still be deleted, and then the lesson opens.
      if (gallery.some(({ sessionId }) => sessionId === slotId)) {
        assert.equal(await withinTurns(env.library.deleteDrawing(slotId), 'Delete'), true, `${label}: the damaged lesson drawing can be deleted`)
        await withinTurns(nativeEnv(env).lessons.readLessonAttempt(fish), 'Learn')
      }
      for (const { sessionId } of gallery) if (sessionId !== slotId) await withinTurns(env.lessons.readDrawingToOpen(sessionId), 'open an archive')
    } else if (!learn.drawing) assert.equal(progressOf(env).unfinishedLessons, undefined, `${label}: nothing is left unfinished`)
    assert.deepEqual([...env.files.keys()].filter((uri) => uri.startsWith(`${replayRoot}intents`)), [], `${label}: no restore is left unfinished`)
    const raw = JSON.parse(env.kv.get(learningProgressKey) ?? '{}').lessonAttempts?.byLessonId?.[fish.id]
    if (raw) assert.ok(parseLessonAttemptRecord(raw), `${label}: the attempt record can be read: ${JSON.stringify(raw)}`)
    device.pictures = pictures
    return pictures
  }

  /** Says in `outcome` what it is about to change, so that also holds if it then fails. */
  async function act(device: Device, step: Step, outcome: Outcome): Promise<string | undefined> {
    const { env } = device
    const { kind, pick } = step
    const { library, lessons } = env
    /** More choices from the one number. */
    const pickToo = (pick * 977) % 1
    const takes = (from: SavedPracticeSession | null) => { if (from) outcome.edits.push({ from, to: null, saved: false }) }
    const edited = (drawing: SavedPracticeSession, change: Partial<SavedPracticeSession>) => ({ ...drawing, ...change, updatedAt: nextEditTime(drawing.updatedAt) })
    /** One edit of a picture that is open. In the lesson, strokes belong to a step, and Undo and Clear only reach that one. */
    function edit(from: SavedPracticeSession, how: Kind) {
      const { strokes, stickers, stamp } = from
      const inLesson = from.sessionId === slotId
      const lessonStep = Math.floor(((pick * 613) % 1) * (last + 1))
      const drawn = at([...new Set(strokes.map((item) => item.lessonStep ?? 0))], pickToo) ?? 0
      const change = (): Partial<SavedPracticeSession> => {
        if (how === 'undo' && stickers.length) return { stickers: stickers.slice(0, -1) }
        if (how === 'undo') return { strokes: inLesson ? undoLessonStepEdit(strokes, drawn, emptyLessonEditHistory).strokes : strokes.slice(0, -1) }
        if (how === 'clear') return { strokes: strokes.filter((item) => item.lessonStep !== drawn) }
        if (how === 'erase') return { strokes: [...strokes, stroke(mark += 1, lessonStep, 'erase')] }
        if (how === 'redraw') return { strokes: [stroke(mark += 1, lessonStep)], stickers: [] }
        if (how === 'move' && stickers.length) return { stickers: [...stickers.slice(0, -1), { ...stickers.at(-1)!, x: mark += 1, y: lessonStep, rotation: lessonStep }] }
        if (how === 'photo') {
          // The same sticker with another photo in it, or the first one.
          const uri = `${docs}tracebuddy-uploads/photo-${mark += 1}.png`
          device.files.set(uri, at(photoFiles, (pick * 389) % 1)!)
          seePhotos(device.files)
          return { stickers: [...stickers.filter((item) => item.kind !== 'image'), photoSticker(uri)] }
        }
        if (how === 'sticker' || how === 'move') return { stickers: [...stickers, sticker(mark += 1)] }
        if (how === 'stamp') return { stamp: toggleStamp(stamp, at(stamps, pickToo)!) }
        return { strokes: [...strokes, stroke(mark += 1, lessonStep)] }
      }
      const to = edited(from, change())
      outcome.edits.push({ from, to, saved: false })
      return to
    }
    /** The last edit was saved. */
    const published = () => { outcome.edits.at(-1)!.saved = true }

    if (['draw', 'draw on', 'sticker', 'photo', 'move', 'stamp', 'undo', 'clear', 'erase', 'redraw', 'finish'].includes(kind)) {
      // `draw on`: the player was open all along, so nothing settled the lesson first.
      const drawing = kind === 'draw on' ? await library.readDrawing(slotId) : (await lessons.readLessonAttempt(fish)).drawing
      // A stamp or a sticker can be all there is.
      if (!drawing && !['draw', 'draw on', 'stamp', 'sticker', 'photo'].includes(kind)) return 'nothing to edit'
      const next = kind === 'finish' ? edited(drawing!, { lessonFinished: true, finishedAt: new Date().toISOString() }) : edit(drawing ?? newFish(), kind)
      if (kind === 'finish') outcome.edits.push({ from: drawing, to: next, saved: false })
      const lease = openDrawingLease(slotId, drawing)
      if (await library.saveDrawing(next, lease) !== 'saved') return 'not saved'
      published()
      // A step is only written on Next or Finish.
      if (pick > 0.3 || kind === 'finish') await lessons.saveLessonProgress(fish, kind === 'finish' ? last : 1 + Math.floor(pick * (last - 1)), kind === 'finish', lease, () => true)
      return show(next)
    }
    if (kind === 'again') {
      const drawing = await library.readDrawing(slotId)
      return drawing ? await lessons.restartSavedLesson(fish, openDrawingLease(slotId, drawing), () => true) : 'nothing to start over'
    }
    if (kind === 'start over') {
      // In the editor, sometimes with a stroke that was never saved. The lesson keeps its place, with an empty page in it.
      const drawing = at((await env.galleryDrawings()).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1), pick)
      if (!drawing) return 'no picture'
      const page = pickToo < 0.5 ? drawing : edited(drawing, { strokes: [...drawing.strokes, stroke(mark += 1, 0)] })
      takes(drawing)
      outcome.moved = [drawing]
      const blank = drawing.sessionId === slotId ? { ...newFish(), lessonFinished: true } : undefined
      if (await library.startOverDrawing(page, openDrawingLease(drawing.sessionId, drawing), () => true, blank) !== 'saved') return 'not started over'
      outcome.moved = [page]
      outcome.cleared = page
      totals.recentlyDeleted += 1
      return show(page)
    }
    if (kind === 'recover' || kind === 'recover through') {
      const { items } = await library.readRecentlyDeleted()
      // The second stays with the lesson's own drawing, which is what can meet a newer one.
      const item = at(kind === 'recover' ? items : items.filter(({ session }) => session.sessionId === slotId), pick)
      if (!item) return 'nothing to recover'
      const stepBefore = progressOf(env).stepByLessonId[fish.id]
      /** Every byte of the lesson: its drawing and all that is saved about its progress. */
      const lesson = ({ files, kv } = device) => JSON.stringify([files.get(fileOf(slotId)), kv.get(previousWorkSessionKey(slotId)), kv.get(learningProgressKey)])
      // As it is once a backup restore that stopped earlier is finished, which comes before anything else in the library.
      const settled = copyOf(device)
      await settled.library.readRecentlyDeleted()
      const lessonBefore = lesson({ ...device, files: settled.files, kv: settled.kv })
      let recovered: string
      if (kind === 'recover') recovered = await library.restoreDeletedDrawing(item.key)
      else {
        // It can stop anywhere. Then the same app, or a relaunched one, tries twice more with what the screen showed.
        const archives = async (each: Env) => (await each.native.previousWorkStorage.loadPreviousWorkSessions()).filter(({ sessionId }) => sessionId !== slotId)
        const before = await archives(settled)
        recovered = await library.restoreDeletedDrawing(item.key).catch(() => 'stopped')
        for (const name of Object.keys(env.faults)) delete env.faults[name as keyof Env['faults']]
        env.fileSystem.getFreeDiskStorageAsync = async () => 1e9
        faultPassed = true
        const next = pickToo < 0.5 ? env : nativeEnv(device)
        for (let again = 0; again < 2; again += 1) {
          const outcome = await withinTurns(next.library.restoreDeletedDrawing(item.key), 'Restore again')
          assert.notEqual(outcome, 'taken')
          if (recovered === 'stopped') recovered = outcome
        }
        const added = (await archives(next)).filter(({ sessionId }) => !before.some((known) => known.sessionId === sessionId))
        assert.ok(added.length <= 1, `recovering it three times made ${added.length} pictures`)
        if (recovered === 'missing') recovered = added.length || lesson() === lessonBefore ? 'copied' : 'restored'
        totals.recoveredThrough += 1
      }
      if (recovered === 'taken') {
        totals.placeTaken += 1
        assert.notEqual(item.session.sessionId, slotId, 'a lesson that started again never stops the older work from coming back')
      }
      if (recovered === 'copied') {
        totals.copied += 1
        outcome.brought.push(item.session)
        assert.equal(lesson(), lessonBefore, 'the lesson stays exactly as it was')
        return `as a picture: ${show(item.session)}`
      }
      if (recovered !== 'restored') return recovered
      totals.recovered += 1
      outcome.brought.push(item.session)
      if (item.session.sessionId === slotId) assert.equal(progressOf(env).stepByLessonId[fish.id] ?? 0, stepBefore || item.place?.step || 0, 'the lesson has its step back')
      return show(item.session)
    }
    if (kind === 'lose photo') {
      const uri = at([...device.files.keys()].filter(isPhotoFile).sort(), pick)
      if (!uri) return 'no photo'
      device.files.delete(uri)
      photoAt.set(uri, null)
      return uri
    }
    if (kind === 'delete' || kind === 'color' || kind.endsWith(' archive')) {
      const gallery = (await env.galleryDrawings()).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
      const picture = at(kind === 'delete' ? gallery : gallery.filter(({ sessionId }) => sessionId !== slotId), pick)
      if (!picture) return 'no picture'
      if (kind === 'delete') {
        takes(picture)
        outcome.moved = [picture]
        totals.recentlyDeleted += 1
        // The lesson's copy of this very picture goes with the one tile that stands for both.
        await library.deleteDrawing(picture.sessionId)
        return show(picture)
      }
      const open = await lessons.readDrawingToOpen(picture.sessionId)
      if (!open) return 'gone'
      const next = edit(open, kind === 'color' ? 'draw' : kind === 'rub archive' ? 'erase' : kind === 'undo archive' ? 'undo' : kind === 'photo on archive' ? 'photo' : at(['undo', 'erase', 'redraw', 'sticker', 'move', 'stamp'] as const, pickToo)!)
      if (await library.saveDrawing(next, openDrawingLease(open.sessionId, open)) === 'saved') published()
      return show(next)
    }
    if (kind === 'delete all') {
      outcome.deleteAll = 'asked'
      if (device.deleting && (step.fault?.unread ?? step.fault?.kind ?? '').startsWith('read')) totals.deleteAllUnread += 1
      // Also what only an unfinished restore holds so far. Delete all replaces that restore.
      const created = [...createdOn(device), ...device.kept.map(({ createdAt }) => createdAt), ...device.pictures.map(({ createdAt }) => createdAt)]
      const move = env.fileSystem.moveAsync
      let recorded = false
      // Only a marker that reached its place lets anything from before this Delete all go.
      env.fileSystem.moveAsync = (paths) => move(paths).finally(() => {
        if (!paths.to.startsWith(`${replayRoot}clear`) || !device.files.has(paths.to)) return
        recorded = true
        device.deleting = new Set([...device.deleting ?? [], ...created])
      })
      const storage = env.native.previousWorkStorage
      await withinTurns(storage.queuePreviousWorkWrite(storage.clearAllSessionsInQueue), 'Delete all').catch((error: unknown) => {
        if (env.markers().length > 0) totals.deleteAllStopped += 1
        if (!recorded && device.deleting) totals.deleteAllNotRecorded += 1
        throw error
      })
      outcome.deleteAll = 'done'
      totals.deletedAll += 1
      return undefined
    }
    if (kind === 'older back up') {
      // As an app without attempt records writes it: every drawing it finds, also one a stopped Draw again left.
      const app = olderApp(device)
      seePhotos(device.files)
      const { completedLessonIds, stepByLessonId } = progressOf(app)
      const older = JSON.parse(await backupJson({
        drawings: await app.native.previousWorkStorage.loadPreviousWorkSessions(), progress: { version: 1, completedLessonIds, stepByLessonId },
      }, async (uri) => ({ extension: 'png', base64: device.files.get(uri) ?? null })))
      assert.deepEqual(drawingsIn(JSON.stringify(older)).filter((drawing) => device.kept.some((item) => isItem(item, drawing))).map(show), [], 'an older app lists nothing from Recently Deleted')
      delete older.envelopeVersion
      delete older.lessonAttempts
      backups.push(JSON.stringify(older))
      return `backup ${backups.length - 1}, older: ${older.drawings.map(show).join(' | ')}`
    }
    if (kind === 'back up' || kind === 'damaged back up') {
      const { pictures: before, kept } = await look(device)
      await withinTurns(env.backupModule('').shareDrawingBackup(legacySize), 'backup')
      const backup = JSON.parse(env.shared.at(-1)!)
      const inFile = drawingsIn(env.shared.at(-1)!)
      const missing = missingFrom(inFile, before)
      assert.deepEqual(missing.map(show), [], `these are not in the backup:\n  ${inFile.map(show).join('\n  ')}`)
      assert.deepEqual(inFile.filter((drawing) => kept.some((item) => isItem(item, drawing))).map(show), [], 'a backup has nothing from Recently Deleted')
      if (kind === 'damaged back up') {
        const entry = backup.lessonAttempts?.[0]
        const how = entry ? Math.floor(pick * 6) : 0
        if (how === 5) delete backup.lessonAttempts
        if (how === 0) backup.lessonAttempts = 'lost'
        if (how === 1) delete entry.active
        if (how === 2) entry.step = 99
        if (how === 3) entry.drawing = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        if (how === 4) backup.drawings = backup.drawings.filter(({ sessionId }: SavedPracticeSession) => sessionId !== slotId)
      }
      backups.push(JSON.stringify(backup))
      return `backup ${backups.length - 1}: ${drawingsIn(backups.at(-1)!).map(show).join(' | ')} ${JSON.stringify(backup.lessonAttempts)}`
    }
    if (kind === 'restore' || kind === 'restore twice') {
      // Mostly a recent one.
      const index = backups.length - 1 - Math.floor(pick * pick * backups.length)
      const backup = backups[index]
      if (!backup) return 'no backup'
      // A lesson's picture is known by when its attempt began. Those that are in Recently Deleted here stay there.
      const { kept } = await look(device)
      const isDeleted = ({ createdAt }: SavedPracticeSession) => kept.some((item) => item.createdAt === createdAt)
      const pre = step.fault?.kind === 'read photo' || step.fault?.kind === 'decode photo' ? copyOf(device) : undefined
      const tornSlot = device.torn.has(slotId)
      const staleFallback = tornSlot ? device.pictures.find(({ sessionId }) => sessionId === slotId) : undefined
      outcome.inBackup = drawingsIn(backup)
      const result = (await withinTurns(env.backupModule(backup).pickAndRestoreDrawingBackup(), 'restore'))!
      if (staleFallback && device.files.get(fileOf(slotId)) !== '{torn' && kept.some((item) => covers(item, staleFallback))) {
        takes(staleFallback)
      }
      totals.restores += 1
      if (result.deferred) totals.deferred += 1
      assert.equal(result.recentlyDeleted ?? 0, outcome.inBackup.filter(isDeleted).length, 'the restore says what it left out')
      totals.leftOut += result.recentlyDeleted ?? 0
      if (result.conflicts) totals.conflicts += 1
      else if (!result.deferred) outcome.brought = drawingsIn(backup).filter((drawing) => hasDrawingContent(drawing) && !isDeleted(drawing))
      if (result.settingsFailed) return `backup ${index}, without its settings`
      // The fault was only in that restore. What follows runs without one, so any error in it is a failure.
      faultPassed = true
      const [one, two] = [copyOf(device), copyOf(device)]
      const again = await withinTurns(two.backupModule(backup).pickAndRestoreDrawingBackup(), 'the same backup again')
      const pictures = async (each: Env) => (seePhotos(each.files), await each.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).map(show).sort()
      const places = (each: Env) => {
        const { stepByLessonId, completedLessonIds, unfinishedLessons } = progressOf(each)
        return { stepByLessonId, completedLessonIds, unfinishedLessons }
      }
      if (result.deferred) {
        assert.ok(pre, 'only a photo read or decode fault defers a lesson')
        assert.equal(again?.deferred, undefined, `backup ${index} clean retry settles the deferred lesson`)
        await withinTurns(pre.backupModule(backup).pickAndRestoreDrawingBackup(), 'one clean restore')
        assert.deepEqual([await pictures(two), places(two)], [await pictures(pre), places(pre)], `backup ${index} deferred then retried matches one clean restore`)
        const progress = progressOf(two)
        const settled = await pictures(two)
        const third = await withinTurns(two.backupModule(backup).pickAndRestoreDrawingBackup(), 'the same backup a third time')
        assert.deepEqual([await pictures(two), progressOf(two)], [settled, progress], `backup ${index} restored a third time changes something`)
        assert.deepEqual([third?.added, third?.updated, third?.deferred], [0, 0, undefined], `backup ${index} restored a third time reports something new`)
        return `backup ${index}, ${JSON.stringify(result)}`
      }
      // The same file again changes nothing.
      const before = [await pictures(one), places(one)]
      assert.deepEqual([await pictures(two), places(two)], before, `backup ${index} restored again changes something`)
      // Photos that couldn't be compared the first time can be now: compare against one clean restore from `pre`
      // (so a conflict caused only by a photo read/decode fault must clear to 0, never comparing `again` with itself).
      const clean = (step.fault?.kind === 'read photo' || step.fault?.kind === 'decode photo') && result.conflicts && pre
        ? await withinTurns(pre.backupModule(backup).pickAndRestoreDrawingBackup(), 'one clean restore for conflict check')
        : undefined
      const conflicts = clean ? clean.conflicts : result.conflicts
      assert.deepEqual([again?.added, again?.updated, again?.conflicts], [0, 0, conflicts], `backup ${index} restored again reports something new`)
      // What the first restore brought can show what replaced what, so the second may still note that. After that, nothing.
      const progress = progressOf(two)
      await withinTurns(two.backupModule(backup).pickAndRestoreDrawingBackup(), 'the same backup a third time')
      assert.deepEqual([await pictures(two), progressOf(two)], [before[0], progress], `backup ${index} restored a third time changes something`)
      return `backup ${index}, ${JSON.stringify(result)}`
    }
    if (kind.startsWith('older')) {
      // A Delete all that a grown-up confirmed and that stopped part way finishes when this app is back. It takes what
      // existed when it started, and a drawing is the same one while it has the same creation time, as in every app.
      if (device.deleting) totals.drawnBeforeDeleteAll += 1
      while (device.deleting?.has(new Date().toISOString())) clock += 1
      const app = olderApp(device)
      const storage = app.native.previousWorkStorage
      const put = async (drawing: SavedPracticeSession) => {
        outcome.edits.at(-1)!.to = drawing
        if (await storage.savePreviousWorkSession(drawing, () => true)) published()
      }
      // That app dates an edit by its clock alone.
      const dated = (drawing: SavedPracticeSession) => ({ ...drawing, updatedAt: new Date().toISOString() })
      const drawing = await storage.readPreviousWorkSession(slotId).catch(() => null)
      if (kind === 'older step') await app.lessons.saveLessonProgress(fish, Math.floor(pick * last))
      if (kind === 'older draw') {
        const how = at(['draw', 'draw', 'undo', 'erase', 'redraw', 'stamp'] as const, pickToo)!
        await put(dated(edit(drawing ?? newFish(), drawing ? how : 'draw')))
        await app.lessons.saveLessonProgress(fish, 1 + Math.floor(pick * (last - 1)))
      }
      if (kind === 'older finish' && drawing) {
        outcome.edits.push({ from: drawing, to: drawing, saved: false })
        await put(dated({ ...drawing, lessonFinished: true, finishedAt: new Date().toISOString() }))
        await app.lessons.saveLessonProgress(fish, last, true)
      }
      if (kind === 'older again' && drawing) {
        // That app takes any archive with this ID for this drawing. What it loses there is not this app's to keep.
        const archive = await storage.readPreviousWorkSession(lessonArchiveId(drawing)).catch(() => null)
        const tornSlot = device.torn.has(slotId)
        if (archive) takes(drawing)
        await app.lessons.restartSavedLesson(fish, drawing, () => true)
        if (!archive && tornSlot && device.files.get(fileOf(slotId)) !== '{torn' && device.kept.some((item) => covers(item, drawing))) {
          takes(drawing)
        }
      }
      if (kind === 'older color') {
        const archives = (await storage.loadPreviousWorkSessions().catch(() => []))
          .filter(({ sessionId }) => lessonArchiveParts(sessionId)).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
        const archive = at(archives, pick)
        if (archive) await put(dated(edit(archive, at(['draw', 'draw', 'undo', 'erase'] as const, pickToo)!)))
      }
      return undefined
    }
    if (kind === 'tear') {
      const records = (await env.native.previousWorkStorage.loadPreviousWorkSessions(() => true, () => undefined)).sort((a, b) => a.sessionId < b.sessionId ? -1 : 1)
      const torn = at(records, pick)
      if (!torn) return 'nothing to damage'
      takes(torn)
      device.files.set(fileOf(torn.sessionId), '{torn')
      device.files.delete(`${fileOf(torn.sessionId)}.previous`)
      device.torn.add(torn.sessionId)
      // An older app's copy of an earlier attempt can be underneath.
      const ended = records.find(({ sessionId, createdAt }) => sessionId !== slotId && createdAt !== torn.createdAt)
      if (torn.sessionId === slotId && ended && pickToo > 0.4) {
        const stale = { ...ended, sessionId: slotId, updatedAt: lessonArchiveParts(ended.sessionId)!.endedAt }
        device.kv.set(previousWorkSessionKey(slotId), JSON.stringify(stale))
      }
      return `${show(torn)} is damaged`
    }
    if (kind === 'mend') {
      for (const id of device.torn) device.files.delete(fileOf(id))
      if (device.torn.has(slotId)) { takes(await library.readDrawing(slotId)); device.kv.delete(previousWorkSessionKey(slotId)) }
    }
    if (kind === 'relaunch') await lessons.readLessonAttempt(fish)
    return undefined
  }

  for (const [index, step] of steps.entries()) {
    totals.steps += 1
    const device = devices[step.device]
    if (step.kind === 'clock') {
      clocks[step.device] += at([0, 1, 1000, 86_400_000, -1, -1000, -3_600_000, -5 * 86_400_000], step.pick)!
      trace?.(`${index}. ${step.device ? 'iPad' : 'iPhone'} clock ${new RealDate(clocks[step.device]).toISOString()}`)
      continue
    }
    // Time only passes between steps on this device, and sometimes not at all.
    clocks[step.device] += step.pick < 0.15 ? 0 : 60_000
    clock = clocks[step.device]
    device.env = nativeEnv(device)
    if (step.fault) { totals.faults += 1; inject(device.env, step.fault, step.pick) }
    const label = `step ${index}, ${step.kind} on ${step.device ? 'the iPad' : 'the iPhone'}${step.fault ? ` with ${step.fault.kind} at ${step.fault.at}` : ''}`
    const outcome: Outcome = { edits: [], brought: [] }
    let detail: string | undefined
    faultPassed = false
    try {
      detail = await act(device, step, outcome)
    } catch (error) {
      if (error instanceof assert.AssertionError) { error.message = `${label}: ${error.message}`; throw error }
      // Only a fault or a damaged file may make a step fail. What the child meant to take away may be gone, or not.
      if (/queue deadlock/.test(String(error)) || ((!step.fault || faultPassed) && !device.torn.size)) {
        throw new Error(`${label} failed: ${error instanceof Error ? error.stack : error}`, { cause: error })
      }
      detail = `failed: ${error instanceof Error ? error.message : error}`
    }
    trace?.(`${label}: ${detail ?? 'done'}`)
    for (const id of device.torn) if (device.files.get(fileOf(id)) !== '{torn') device.torn.delete(id)
    const pictures = await check(device, outcome, label, step.kind.startsWith('older'))
    if (device.env.markers().length === 0) device.deleting = undefined
    trace?.(pictures.map((drawing) => `     ${show(drawing)}`).join('\n'))
  }
}

// --- Seeds --------------------------------------------------------------------------------------------------------------------
const bag = kinds.flatMap((kind) => Array.from({ length: weights[kind] }, () => kind))
function makeSteps(seed: number): Step[] {
  const random = randomNumbers(seed)
  const step = (kind: Kind, device: 0 | 1, fault?: Fault): Step => ({ kind, device, pick: random(), ...(fault ? { fault } : {}) })
  // Most runs start as a family would: one lesson, on both devices.
  const steps = random() < 0.75 ? [step('draw', 0), step('draw', 0), ...(random() < 0.4 ? [step('sticker', 0)] : []), ...(random() < 0.7 ? [step('finish', 0)] : []), step('back up', 0), step('restore', 1)] : []
  // Then, often, one of the ways two devices come to disagree that chance alone rarely makes.
  const opening = random()
  const latest = (device: 0 | 1): Step => ({ ...step('restore', device), pick: 0 })
  if (steps.length && opening < 0.3) {
    // The lesson, or its picture after Draw again, goes on apart on both.
    const changes = ['draw', 'sticker', 'move', 'move', 'move', 'stamp', 'stamp', 'undo', 'clear', 'erase', 'redraw'] as const
    steps.push(latest(1), step(at(changes, random())!, 0), step(at(changes, random())!, 1))
    if (random() < 0.4) steps.push(step('again', 0))
    steps.push(step('back up', 0), latest(1), step('back up', 1), latest(0))
  } else if (steps.length && opening < 0.4) {
    steps.push(step('again', 0), step(at(['damaged back up', 'older back up'] as const, random())!, 0), step('delete all', 1), latest(1))
  }
  else if (steps.length && opening < 0.5) {
    // The picture after Draw again: rubbed out on one, and the eraser undone on the other. Or another photo in its sticker.
    const photo = random() < 0.4
    const archiveStep = (kind: Kind, device: 0 | 1): Step => ({ ...step(kind, device), pick: 0.2 + random() * 0.1 })
    steps.push(step('finish', 0), step('again', 0), ...(photo ? [archiveStep('photo on archive', 0)] : [archiveStep('rub archive', 0)]), step('back up', 0), latest(1),
      archiveStep(photo ? 'photo on archive' : 'undo archive', 1), step('back up', 1), latest(0))
    if (random() < 0.5) steps.push(step('back up', 0), latest(1))
  }
  // A Delete all that stops after its marker is saved, and then an older app, which doesn't know that marker (#166).
  if (random() < 0.2) {
    const stopped = (): Step => step('delete all', 0, { kind: at(['stop', 'stop', 'one'] as const, random())!, at: 3 + Math.floor(random() * 10) })
    steps.push(...(random() < 0.3 ? [step('again', 0), step('draw', 0)] : []), ...(random() < 0.15 ? [step('tear', 0)] : []), stopped())
    // A later Delete all, or the next launch, can also find drawings it can't read: the recorded one, or one made since at the same ID.
    const unread = () => at(['read slot', 'read slot', 'read archive', 'look'] as const, random())!
    const again = (): Step[] => {
      const how = random()
      if (how < 0.25) return [stopped()]
      if (how < 0.5) return [step('delete all', 0, { kind: 'no marker', at: 1 + Math.floor(random() * 30) })]
      if (how < 0.65) return [step('delete all', 0, { kind: unread(), at: 1 + Math.floor(random() * 6) })]
      if (how < 0.75) return [step('relaunch', 0, { kind: unread(), at: 1 + Math.floor(random() * 6) })]
      // It stops as well. A drawing that nobody could read then is only known by its file, so nothing may edit it before the
      // next launch or Delete all settles it: nothing on the device says that the edited one is the same drawing.
      const both: Step = step('delete all', 0, { kind: at(['stop', 'one', 'no marker'] as const, random())!, at: 1 + Math.floor(random() * 12), unread: unread() })
      return [both, random() < 0.5 ? step('relaunch', 0) : step('delete all', 0, random() < 0.5 ? { kind: unread(), at: 1 } : undefined)]
    }
    while (random() < 0.8) steps.push(...random() < 0.3 ? again() : [step(at(['older draw', 'older draw', 'older again', 'older finish', 'older color', 'older step'] as const, random())!, 0)])
    if (random() < 0.5) steps.push(step(at(['draw', 'draw on', 'again', 'color', 'relaunch', 'back up'] as const, random())!, 0))
  }
  const length = steps.length + 4 + Math.floor(random() * 22)
  while (steps.length < length) {
    const kind = at(bag, random())!
    const faulty = random() < 0.22 && kind !== 'tear' && kind !== 'mend' && kind !== 'clock' && !kind.startsWith('older')
    const faultKinds = kind.startsWith('restore')
      ? ['stop', 'stop', 'stop', 'one', 'full', 'lost', 'read slot', 'read archive', 'read photo', 'read photo', 'read photo', 'decode photo', 'decode photo', 'decode photo', 'look'] as const
      : ['stop', 'stop', 'one', 'full', 'lost', 'read slot', 'read archive', 'read photo', 'decode photo', 'look'] as const
    const fault = faulty ? { kind: at(faultKinds, random())!, at: 1 + Math.floor(random() * random() * 24) } : undefined
    const device = random() < 0.5 ? 0 : 1
    steps.push(step(kind, device, fault))
    // An older app that finds a restore unfinished is rare, and the hardest to get right.
    if (fault && kind.startsWith('restore') && random() < 0.5) steps.push(step(at(['older draw', 'older draw', 'older again', 'older color', 'older step', 'delete all'] as const, random())!, device))
  }
  // From its own numbers, so the steps above stay what they always were for each seed: one drawing in Recently Deleted can't
  // be settled, and stays like that while another one is deleted or started over.
  const also = randomNumbers(seed ^ 0x5bd1e995)
  if (also() < 0.3) {
    const extra = (kind: Kind, fault?: Fault): Step => ({ kind, device: 0, pick: also(), ...(fault ? { fault } : {}) })
    steps.push(extra('draw'), extra('finish'), extra('again'), extra('draw'), extra('delete'), extra('draw'))
    for (let left = 2; left > 0; left -= 1) steps.push(extra(at(['delete', 'start over'] as const, also())!, { kind: 'read kept', at: 1 }), ...(also() < 0.5 ? [extra('recover')] : []))
  }
  // From numbers of its own again: the lesson is deleted and starts again, and recovering the older work is interrupted, with
  // backups from before and after that read in between, on this device or the other one (#108).
  const recovery = randomNumbers(seed ^ 0x2f6b1c3d)
  if (recovery() < 0.4) {
    const on = recovery() < 0.5 ? 0 : 1
    const extra = (kind: Kind, fault?: Fault, device: 0 | 1 = on): Step => ({ kind, device, pick: recovery(), ...(fault ? { fault } : {}) })
    const stops = (): Fault | undefined => recovery() < 0.7 ? { kind: at(['stop', 'stop', 'one', 'lost', 'full'] as const, recovery())!, at: 1 + Math.floor(recovery() * 10) } : undefined
    const other = on ? 0 : 1
    const backUp = () => extra(at(['back up', 'back up', 'older back up'] as const, recovery())!)
    steps.push(extra('draw'), extra('draw'), backUp())
    // The older work is also a picture on the other device, where the lesson went on.
    if (recovery() < 0.5) steps.push({ ...extra('restore', undefined, other), pick: 0 }, extra('finish', undefined, other), extra('again', undefined, other), extra('draw', undefined, other), extra('back up', undefined, other))
    steps.push(extra('delete'), extra('draw'))
    if (recovery() < 0.3) steps.push(extra('finish'), extra('again', stops()), ...(recovery() < 0.7 ? [extra('draw')] : []))
    if (recovery() < 0.3) steps.push(backUp())
    for (let left = 1 + Math.floor(recovery() * 3); left > 0; left -= 1) {
      steps.push(extra(at(['recover', 'recover through', 'restore', 'restore twice', 'again', 'delete', 'draw'] as const, recovery())!, stops()))
    }
    steps.push(extra('recover through', stops()), extra('restore'))
  }
  // From numbers of its own again: photo stickers on both devices, then restores under read and decode faults (#200).
  const photoFault = randomNumbers(seed ^ 0x7a3c9e11)
  if (photoFault() < 0.4) {
    const on = photoFault() < 0.5 ? 0 : 1
    const other = on ? 0 : 1
    const extra = (kind: Kind, device: 0 | 1 = on, fault?: Fault): Step => ({ kind, device, pick: photoFault(), ...(fault ? { fault } : {}) })
    const fault = (): Fault => ({ kind: at(['read photo', 'decode photo'] as const, photoFault())!, at: 1 + Math.floor(photoFault() * 6) })
    const latestOn = (device: 0 | 1, injected?: Fault): Step => ({ ...extra('restore', device, injected), pick: 0 })
    steps.push(extra('draw', on), extra('photo', on), extra(photoFault() < 0.25 ? 'older back up' : 'back up', on), latestOn(other))
    const branch = photoFault()
    if (branch < 0.4) {
      // Same attempt edited on both devices with a photo sticker, then restored under a read/decode fault.
      steps.push(extra(photoFault() < 0.5 ? 'draw' : 'photo', on), extra(photoFault() < 0.5 ? 'photo' : 'draw', other),
        extra('back up', on), latestOn(other, fault()))
    } else if (branch < 0.75) {
      // Unrelated newer attempt with a photo sticker taking over a local photo lesson under a read/decode fault.
      steps.push(extra('finish', on), extra('again', on), extra('draw', on), extra('photo', on),
        extra(photoFault() < 0.35 ? 'older back up' : 'back up', on), latestOn(other, fault()))
    } else {
      // Archive with a photo sticker updated on one device and restored under a read/decode fault.
      steps.push(extra('finish', on), extra('again', on), extra('photo on archive', on),
        extra('back up', on), latestOn(other), extra('photo on archive', other), extra('back up', other), latestOn(on, fault()))
    }
    if (photoFault() < 0.5) steps.push(latestOn(other))
  }
  return steps
}
/** Sequences that failed once, and that the seeds missed then. */
const fixed: Step[][] = [
  // A restored stamped drawing, two Start overs, and a finish in the older app (#199).
  [{ kind: 'stamp', device: 0, pick: 0.8329448204021901 }, { kind: 'back up', device: 0, pick: 0.6422657689545304 },
    { kind: 'restore', device: 1, pick: 0 }, { kind: 'start over', device: 1, pick: 0.7901524459011853 },
    { kind: 'start over', device: 1, pick: 0.12137266458012164 }, { kind: 'older finish', device: 1, pick: 0.257132449420169 }],
  // Older Finish uses the actual slot after an interrupted Start over, even if the probe replayed it (seed 2500887).
  [{ kind: 'stamp', device: 0, pick: 0.4698464716784656 }, { kind: 'start over', device: 0, pick: 0.4366887437645346, fault: { kind: 'stop', at: 4 } },
    { kind: 'older finish', device: 0, pick: 0.5890678623691201 }],
  // A recovered copy whose file couldn't leave Recently Deleted, and a backup restore that went ahead meanwhile (#108).
  makeSteps(600771),
  [{ kind: 'draw', device: 1, pick: 0.8482553428038955 }, { kind: 'older back up', device: 1, pick: 0.2907012680079788 }, { kind: 'delete', device: 1, pick: 0.5802898476831615 },
    { kind: 'draw', device: 1, pick: 0.354408782441169 }, { kind: 'recover', device: 1, pick: 0.30438933172263205, fault: { kind: 'stop', at: 7 } },
    { kind: 'restore twice', device: 1, pick: 0.0975422493647784, fault: { kind: 'stop', at: 3 } }],
  // After Start over, the lesson's new page has only an eraser and a photo on it, and Restore went over it (#107).
  [{ kind: 'photo', device: 0, pick: 0.18205421091988683 }, { kind: 'clear', device: 0, pick: 0.33705593668855727 }, { kind: 'start over', device: 0, pick: 0.151399168651551 },
    { kind: 'erase', device: 0, pick: 0.43419800978153944 }, { kind: 'recover', device: 0, pick: 0.39552523801103234 }],
  // Not a loss: a new drawing with the same stamp as the deleted one isn't that one.
  [{ kind: 'stamp', device: 0, pick: 0.7240108351688832 }, { kind: 'delete', device: 0, pick: 0.716109310509637 }, { kind: 'stamp', device: 0, pick: 0.15201716357842088 }],
  // Delete all stops, an older app draws the lesson again at the same ID, and the next Delete all can't read that drawing (#172).
  [{ kind: 'draw', device: 0, pick: 0.1 }, { kind: 'delete all', device: 0, pick: 0.1, fault: { kind: 'stop', at: 10 } },
    { kind: 'older draw', device: 0, pick: 0.5 }, { kind: 'delete all', device: 0, pick: 0.5, fault: { kind: 'read slot', at: 1 } }],
  // The same, stopped again at any point.
  ...Array.from({ length: 24 }, (_, i): Step[] => [{ kind: 'draw', device: 0, pick: 0.1 }, { kind: 'delete all', device: 0, pick: 0.1, fault: { kind: 'stop', at: 10 } },
    { kind: 'older draw', device: 0, pick: 0.5 }, { kind: 'delete all', device: 0, pick: 0.5, fault: { kind: 'stop', at: i + 1, unread: 'read slot' } }, { kind: 'relaunch', device: 0, pick: 0.5 }]),
  // A newer lesson drawing with another photo restored during a photo read fault must not keep the local photo (#188).
  [{ kind: 'draw', device: 0, pick: 0.18446229537948966 }, { kind: 'back up', device: 0, pick: 0.1541091362014413 },
    { kind: 'restore', device: 1, pick: 0.23864191584289074 }, { kind: 'photo', device: 1, pick: 0.10957770119421184 },
    { kind: 'photo', device: 0, pick: 0.9156630733050406 }, { kind: 'back up', device: 0, pick: 0.9543128891382366 },
    { kind: 'restore', device: 1, pick: 0.06146583310328424, fault: { kind: 'read photo', at: 14 } }],
  // A damaged lesson file exposing a stale copy of an earlier attempt must not let Draw again re-archive a deleted picture (#195, seed 4527).
  [{ kind: 'draw', device: 0, pick: 0.594428526237607 }, { kind: 'back up', device: 0, pick: 0.5521747765596956 },
    { kind: 'restore', device: 1, pick: 0 }, { kind: 'draw', device: 0, pick: 0.1513897837139666 },
    { kind: 'move', device: 1, pick: 0.4551027351990342 }, { kind: 'again', device: 0, pick: 0.8913227517623454 },
    { kind: 'back up', device: 1, pick: 0.19797242735512555 }, { kind: 'restore', device: 0, pick: 0 },
    { kind: 'older color', device: 0, pick: 0.11670204112306237 }, { kind: 'draw', device: 0, pick: 0.9674814727623016 },
    { kind: 'tear', device: 0, pick: 0.9709243138786405 }, { kind: 'delete', device: 0, pick: 0.041332532884553075 },
    { kind: 'again', device: 0, pick: 0.8460954143665731 }],
  // Deleting a damaged lesson tile and restoring it from Recently Deleted leaves a healthy lesson that opens in Learn (#202 review).
  [{ kind: 'draw', device: 0, pick: 0.1513897837139666 }, { kind: 'again', device: 0, pick: 0.8913227517623454 },
    { kind: 'draw', device: 0, pick: 0.9674814727623016 }, { kind: 'tear', device: 0, pick: 0.9709243138786405 },
    { kind: 'delete', device: 0, pick: 0.041332532884553075 }, { kind: 'delete', device: 0, pick: 0.22155645489692688 },
    { kind: 'recover through', device: 0, pick: 0.8174662590026855 }],
  // An older app's Draw again on a damaged slot re-archiving onto a Recently Deleted archive ID settles to one place (#202 review).
  [{ kind: 'draw', device: 0, pick: 0.1513897837139666 }, { kind: 'again', device: 0, pick: 0.8913227517623454 },
    { kind: 'older color', device: 0, pick: 0.11670204112306237 }, { kind: 'draw', device: 0, pick: 0.9674814727623016 },
    { kind: 'tear', device: 0, pick: 0.9709243138786405 }, { kind: 'delete', device: 0, pick: 0.041332532884553075 },
    { kind: 'older again', device: 0, pick: 0.47572529315948486 }],
]
const failureOf = (steps: readonly Step[]) => run(steps).then(() => undefined, (error: Error) => error)

/** The fewest steps that still fail, without faults that don't matter. */
async function shrink(steps: Step[]) {
  let best = steps
  for (let size = Math.ceil(best.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < best.length;) {
      const fewer = [...best.slice(0, from), ...best.slice(from + size)]
      if (await failureOf(fewer)) best = fewer
      else from += size
    }
  }
  for (const [index, { fault }] of best.entries()) {
    const without = best.map((step, i) => i === index ? { kind: step.kind, device: step.device, pick: step.pick } : step)
    if (fault && await failureOf(without)) best = without
  }
  return best
}

async function report(steps: Step[], title: string) {
  const fewest = await shrink(steps)
  const lines: string[] = []
  const error = await run(fewest, (line) => lines.push(line)).then(() => undefined, (cause: Error) => cause)
  console.error(`${title} (${fewest.length} steps)\n${lines.join('\n')}\n${error?.stack}\nReplay: LESSON_FUZZ_REPLAY='${JSON.stringify(fewest)}' npx tsx scripts/lesson-artwork-fuzz-check.ts\n`)
}

const started = RealDate.now()
const { LESSON_FUZZ_REPLAY: replay, LESSON_FUZZ_FROM: first = '1', LESSON_FUZZ_SEEDS: count = '250' } = process.env
let failures = 0
if (replay) {
  const steps = JSON.parse(replay) as Step[]
  await run(steps, console.log)
} else {
  for (const steps of fixed) {
    if (!await failureOf(steps)) continue
    failures += 1
    await report(steps, 'A fixed sequence loses a mark or gets stuck')
  }
  // Seed 951467 has a sticker whose photo's file is gone, at an address where an earlier seed had a photo.
  const neverThere = new Set<string>()
  const lookUp = photoAt.get.bind(photoAt)
  photoAt.get = (uri) => { if (!photoAt.has(uri)) neverThere.add(uri); return lookUp(uri) }
  await run(makeSteps(951467))
  photoAt.get = lookUp
  assert.ok(neverThere.size > 0)
  for (const uri of neverThere) photoAt.set(uri, photoFiles[0])
  const after = await failureOf(makeSteps(951467))
  if (after) {
    failures += 1
    console.error(`A seed depends on the photos of the one before it\n${after.stack}`)
  }
  for (let seed = Number(first); seed < Number(first) + Number(count) && failures < 3; seed += 1) {
    const steps = makeSteps(seed)
    if (!await failureOf(steps)) continue
    failures += 1
    await report(steps, `Seed ${seed} loses a mark or gets stuck`)
  }
}
if (failures) process.exit(1)
console.log(`Lesson artwork: ${replay ? 'the replay' : `seeds ${first} to ${Number(first) + Number(count) - 1}`} passed in ${((RealDate.now() - started) / 1000).toFixed(1)} s: ${JSON.stringify(totals)}`)
