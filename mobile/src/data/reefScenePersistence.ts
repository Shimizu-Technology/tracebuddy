import type { OperationGuard } from '../../practiceOperations'
import { emptyReefPaper, isPaperSceneVersion, postcardSceneVersion, ReefRecordRefusedError, ReefSceneKeptError, releasePostcard } from './reefPostcardRecord'
import type { ReefPostcard } from './reefPostcardRecord'
import { parseScene, referencedPostcards, serializeReefScene } from './reefSceneRecord'
import type { Scene } from './reefSceneRecord'

type Setting = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

type PostcardFile = {
  /** The scene file as it is on disk, whatever its version, or null when there is none. */
  existing?(): Promise<string | null>
  read(): Promise<string>
  /**
   * `carried` is the setting a migration moves into the file (#248, round 10): native, which can't read the setting, lets the
   * first record name a postcard whose picture is missing only when the scene file or this setting already names it.
   */
  write(record: string, request: string | null, carried?: string | null): Promise<boolean>
}

export const postcardScenePointer = JSON.stringify({ version: postcardSceneVersion, paperFile: true })
export const postcardRemovalPointer = JSON.stringify({ version: 7, paperFile: true })
/**
 * What a pointer reads as when its scene file is there but this build can't read it (#248): a damaged postcard scene. It is
 * never written. Every save refuses it, and only Clear all removes the folder.
 */
export const damagedPostcardScene = JSON.stringify({ version: postcardSceneVersion })
/**
 * `dormant` is set when a scene file is there without a pointer and this build can't read it (#248): newer or damaged. The
 * setting still shows, but every postcard write is refused, so no postcard control is offered.
 */
export type ReefSceneSnapshot = { record: string | null; setting: string | null; dormant?: 'newer' | 'damaged' }

/** Every postcard a readable scene names: its places, beside drawings, and in Recently Deleted (#248). */
const namedIn = (scene: Pick<Scene, 'slots' | 'paper'>) => new Set(referencedPostcards(scene).map(({ id }) => id))

export const isFilePointer = (setting: string | null) => setting === postcardScenePointer || setting === postcardRemovalPointer

/**
 * The old setting becomes a rollback guard before the first approved photo can land.
 * Its initial file contains only the prior vector scene. A restart before the guard
 * lands still reads the old setting. Once it lands, the atomic file is authoritative.
 *
 * Nothing here deletes a reef file (#248). Only a grown-up's Remove postcard for good, Remove leftover files and Clear
 * all do, and each names the exact files.
 *
 * Invariant I1 (#248): a write never shrinks what the reef names. Every postcard a readable source names (the scene file in
 * force, or the setting and a scene file without a pointer, recovery entries included) is named by every record this
 * writes, the first record of a migration included, except the one postcard a grown-up's Remove postcard for good drops.
 * A write that would name less is refused.
 */
export function createReefScenePersistence(settings: Setting, key: string, file: PostcardFile) {
  /**
   * The scene file behind the pointer. If native can't read a file that is there (torn, too large, or one native's
   * validator refuses), the scene is damaged, not a failed read: a later try can't fix it (#248). A failed look at the
   * file itself is a real read error, which a later try can.
   */
  async function readPointedScene(stored?: string) {
    const exact = stored ?? (file.existing ? await file.existing() : null)
    if (exact !== null) {
      const scene = parseScene(exact, true)
      if (scene.unreadable) return scene.newer || scene.damaged ? exact : damagedPostcardScene
    }
    let raw: string | null
    try {
      raw = await file.read()
    } catch (error) {
      if (!file.existing) throw error
      raw = exact
    }
    if (raw === null) return damagedPostcardScene
    // Read strictly: a record this build can't fully read is damaged, never stripped down to what it can.
    const scene = parseScene(raw, true)
    return scene.unreadable && !scene.newer && !scene.damaged ? damagedPostcardScene : raw
  }

  /** The scene file as it is on disk, read strictly: undefined when there is none. A failed read throws. */
  async function readSceneFile(withKinds = false) {
    const found = file.existing ? await file.existing() : null
    if (found === null) return undefined
    const scene = parseScene(found, true)
    // Check the raw record before enriching it. Never make an unreadable source writable by re-encoding it.
    if (!withKinds || scene.unreadable || !referencedPostcards(scene).length) return scene
    return parseScene(await readPointedScene(found), true)
  }

  /**
   * A restore can bring back a postcard scene file without its pointer (#248). Its postcards that `scene` doesn't name are
   * adopted into Recently Deleted: every read shows them there, one by one, and every write carries them, so a save never drops
   * one and a grown-up can remove each for good. A postcard is adopted whichever of its files are there: its picture, a
   * sidecar, both or none (round 10). The rest of that file is replaced.
   */
  function dormantPostcards(onDisk: Scene, scene: Pick<Scene, 'slots' | 'paper'>, except: string | null = null) {
    const named = namedIn(scene)
    return referencedPostcards(onDisk).filter(({ id }) => id !== except && !named.has(id))
  }

  /**
   * The first record of a migration landed (#248, round 10): the scene file now holds exactly those bytes, it reads, and it
   * names every postcard in `required`. A write can report success and still not persist (power loss, a file system that
   * lies), so the pointer never moves to a file this hasn't read back.
   */
  async function landed(expected: string, required: Set<string>) {
    const found = file.existing ? await file.existing() : await file.read()
    if (found !== expected) return false
    const scene = parseScene(found, true)
    return !scene.unreadable && covers(scene, required, null)
  }

  const adopted = (scene: Scene, carried: ReefPostcard[]) => carried.length
    ? { ...scene, paper: carried.reduceRight(releasePostcard, scene.paper ?? emptyReefPaper) } : scene

  /**
   * Only reads (#248). A crash before recording or after resolving a removal can leave only its fence (the removal pointer);
   * the next save clears it, never a read. Without a pointer, a readable scene file's postcards are adopted in memory.
   */
  async function readSnapshot(): Promise<ReefSceneSnapshot> {
    const setting = await settings.getItem(key)
    if (isFilePointer(setting)) return { record: await readPointedScene(), setting }
    const onDisk = await readSceneFile(true)
    if (!onDisk) return { record: setting, setting }
    if (onDisk.unreadable) return { record: setting, setting, dormant: onDisk.newer ? 'newer' : 'damaged' }
    const scene = parseScene(setting)
    if (scene.unreadable) return { record: setting, setting }
    const carried = dormantPostcards(onDisk, scene)
    return { record: carried.length ? serializeReefScene(scene.slots, adopted(scene, carried).paper) : setting, setting }
  }

  /** Invariant I1: `scene` still names every postcard in `required`, except the one being removed for good. */
  const covers = (scene: Scene, required: Set<string>, dropping: string | null) => {
    const named = namedIn(scene)
    return [...required].every((id) => id === dropping || named.has(id))
  }

  /**
   * Every record this hands to a writer already passes the parse that reads it back (#248, round 12): the same parser, on
   * the same string, with the same limits. For the scene file that is the strict reader; for the setting, the setting's own
   * reader. One that doesn't is refused before anything is written, so no write can leave a record that locks the next save.
   * Native's own byte limit is above anything the strict reader passes (`maxPostcardSceneLength`).
   */
  const readsBack = (record: string, strict: boolean) => {
    const scene = parseScene(record, strict)
    if (scene.unreadable) throw new ReefRecordRefusedError()
    return scene
  }
  const strictly = (record: string) => readsBack(record, true)

  /** A setting this build can't read: what it names is unknown, so nothing replaces it (I1). */
  const keptPrior = (prior: Scene) => Boolean(prior.newer || prior.damaged)

  return {
    readSnapshot,
    read: async () => (await readSnapshot()).record,
    /**
     * `dropping` is the one postcard a grown-up's Remove postcard for good takes out of the reef. Every other postcard a
     * readable source names must still be named, or nothing is written (I1).
     */
    async write(record: string, isCurrent: OperationGuard = () => true, request: string | null = null, snapshot?: ReefSceneSnapshot,
      dropping: string | null = null) {
      if (!isCurrent()) return false
      // Drawing recovery reads this before its first write and keeps the library queue through publication.
      let setting = snapshot ? snapshot.setting : await settings.getItem(key)
      if (!isCurrent()) return false
      const toSetting = !isFilePointer(setting) && !isPaperSceneVersion(JSON.parse(record).version)
      let scene = readsBack(record, !toSetting)
      if (toSetting) {
        // Only the setting changes. A scene file without a pointer stays as it is, so only the setting's own postcards count.
        const prior = parseScene(setting)
        if (keptPrior(prior) || !covers(scene, namedIn(prior), dropping)) return false
        await settings.setItem(key, record)
        return true
      }

      function diskRecord(source: string, parsed: Scene) {
        // Validate both the kind-bearing record and the exact v5 string handed to native.
        const exact = JSON.parse(source).version === postcardSceneVersion || !parsed.paper ? source
          : serializeReefScene(parsed.slots, parsed.paper, true)
        strictly(exact)
        return exact
      }
      let written = diskRecord(record, scene)
      const removing = scene.slots.some((friend) => friend?.removing)
      async function pointTo(pointer: string) {
        if (setting === pointer) return
        await settings.setItem(key, pointer)
        setting = pointer
        if (snapshot) snapshot.setting = pointer
      }
      if (!isFilePointer(setting)) {
        // A restore can bring back a newer or damaged scene file without its pointer (#248). It is never replaced. A read
        // that fails throws, which a later try can fix. Clear all may have started while it ran.
        const onDisk = await readSceneFile(true)
        if (!isCurrent()) return false
        if (onDisk?.unreadable) {
          if (request) throw new ReefSceneKeptError(Boolean(onDisk.newer))
          return false
        }
        // What the reef names now: the setting, and the scene file's postcards it adopts (I1).
        const prior = parseScene(setting)
        if (keptPrior(prior)) return false
        const before = adopted(prior, onDisk ? dormantPostcards(onDisk, prior) : [])
        const carried = onDisk ? dormantPostcards(onDisk, scene, dropping) : []
        if (!isCurrent()) return false
        if (carried.length) {
          scene = adopted(scene, carried)
          // Its slots passed the gate above, and the postcards it adds come from a file read strictly that this record
          // doesn't name, so only its length can grow, which serializeReefScene refuses first.
          const adoptedRecord = serializeReefScene(scene.slots, scene.paper)
          scene = strictly(adoptedRecord)
          written = diskRecord(adoptedRecord, scene)
        }
        if (!covers(scene, namedIn(before), dropping)) return false
        // The first record is the reef as it was, every postcard it names included, so an interruption before the second
        // write leaves nothing a source named unnamed. It is built from the parsed setting, never copied raw (#248, round 11;
        // CodeRabbit r5025713836): an older setting with a malformed screen-fish place still opens, because its reader leaves
        // that place empty, as main does. Copying it raw put a record in the file that the strict reader refuses, which then
        // locked every postcard save. Settings this tolerant can't hold a postcard (a postcard there makes the setting damaged,
        // which is never migrated), so no postcard is dropped or changed.
        // Its snapshots are written as stored (round 12), and the record is checked as the strict reader will read it before
        // native sees it. Native reads it back under its own name before it replaces scene.json; landed() reads it again.
        const legacyForRead = serializeReefScene(prior.slots, before.paper ?? emptyReefPaper)
        const legacy = diskRecord(legacyForRead, strictly(legacyForRead))
        if (!covers(strictly(legacy), namedIn(before), null)) return false
        if (!await file.write(legacy, null, setting) || !isCurrent()) return false
        // Only a first record read back from disk, naming everything the reef names now, takes the pointer (round 10).
        if (!await landed(legacy, namedIn(before)) || !isCurrent()) return false
        await pointTo(removing ? postcardRemovalPointer : postcardScenePointer)
      } else {
        // The scene file in force: what it names must still be named (I1). One this build can't read is never replaced.
        const onDisk = await readSceneFile()
        if (!isCurrent()) return false
        if (onDisk?.unreadable || !covers(scene, onDisk ? namedIn(onDisk) : new Set(), dropping)) return false
        // Older builds refuse this setting without opening the file during drawing operations.
        if (removing) await pointTo(postcardRemovalPointer)
      }
      if (!isCurrent() || !await file.write(written, request)) return false
      // On failure, leave the fence in place. The next save can clear it from the committed scene.
      if (setting === postcardRemovalPointer && !removing && !scene.unreadable) {
        await pointTo(postcardScenePointer).catch(() => undefined)
      }
      return true
    },
  }
}
