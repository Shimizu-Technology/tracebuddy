import type { OperationGuard } from '../../practiceOperations'
import { emptyReefPaper, postcardSceneVersion, ReefSceneKeptError, releasePostcard } from './reefPostcardRecord'
import { parseScene, referencedPostcards, serializeReefScene } from './reefSceneRecord'

type Setting = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

type PostcardFile = {
  /** The scene file as it is on disk, whatever its version, or null when there is none. */
  existing?(): Promise<string | null>
  /** The names in the reef folder, to carry only postcards whose picture is still there. */
  names?(): Promise<string[]>
  read(): Promise<string>
  write(record: string, request: string | null): Promise<boolean>
}

export const postcardScenePointer = JSON.stringify({ version: postcardSceneVersion, paperFile: true })
export const postcardRemovalPointer = JSON.stringify({ version: 7, paperFile: true })
/**
 * What a pointer reads as when its scene file is there but this build can't read it (#248): a damaged postcard scene. It is
 * never written. Every save refuses it, and only Clear all removes the folder.
 */
export const damagedPostcardScene = JSON.stringify({ version: postcardSceneVersion })
export type ReefSceneSnapshot = { record: string | null; setting: string | null }

export const isFilePointer = (setting: string | null) => setting === postcardScenePointer || setting === postcardRemovalPointer

/**
 * The old setting becomes a rollback guard before the first approved photo can land.
 * Its initial file contains only the prior vector scene. A restart before the guard
 * lands still reads the old setting. Once it lands, the atomic file is authoritative.
 *
 * Nothing here deletes a reef file (#248). Only a grown-up's Remove postcard for good, Remove leftover pictures and Clear
 * all do, and each names the exact files.
 */
export function createReefScenePersistence(settings: Setting, key: string, file: PostcardFile) {
  /**
   * The scene file behind the pointer. If native can't read a file that is there (torn, too large, or one native's
   * validator refuses), the scene is damaged, not a failed read: a later try can't fix it (#248). A failed look at the
   * file itself is a real read error, which a later try can.
   */
  async function readPointedScene() {
    let raw: string | null
    try {
      raw = await file.read()
    } catch (error) {
      if (!file.existing) throw error
      raw = await file.existing()
    }
    if (raw === null) return damagedPostcardScene
    // Read strictly: a record this build can't fully read is damaged, never stripped down to what it can.
    const scene = parseScene(raw, true)
    return scene.unreadable && !scene.newer && !scene.damaged ? damagedPostcardScene : raw
  }

  async function readSnapshot(): Promise<ReefSceneSnapshot> {
    const setting = await settings.getItem(key)
    if (!isFilePointer(setting)) return { record: setting, setting }
    const record = await readPointedScene()
    if (setting === postcardRemovalPointer) {
      const scene = parseScene(record)
      // A crash before recording or after resolving the intent can leave only the fence.
      if (!scene.unreadable && !scene.slots.some((friend) => friend?.removing)) {
        const cleared = await settings.setItem(key, postcardScenePointer).then(() => true, () => false)
        if (cleared) return { record, setting: postcardScenePointer }
      }
    }
    return { record, setting }
  }

  /**
   * A restore can bring back a postcard scene file without its pointer (#248). Its postcards whose pictures are still there
   * go to Recently Deleted in the first write, so a save never silently drops one. The rest of that file is replaced.
   */
  async function carriedPostcards(found: string | null, record: string) {
    if (found === null) return []
    const onDisk = parseScene(found, true)
    const named = new Set(referencedPostcards(parseScene(record)).map(({ id }) => id))
    const names = file.names ? new Set(await file.names()) : undefined
    return referencedPostcards(onDisk).filter(({ id }) => !named.has(id) && (!names || names.has(id + '.png')))
  }

  return {
    readSnapshot,
    read: async () => (await readSnapshot()).record,
    async write(record: string, isCurrent: OperationGuard = () => true, request: string | null = null, snapshot?: ReefSceneSnapshot) {
      if (!isCurrent()) return false
      // Drawing recovery reads this before its first write and keeps the library queue through publication.
      let setting = snapshot ? snapshot.setting : await settings.getItem(key)
      if (!isCurrent()) return false
      if (!isFilePointer(setting) && JSON.parse(record).version !== postcardSceneVersion) {
        await settings.setItem(key, record)
        return true
      }

      let scene = parseScene(record)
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
        const found = file.existing ? await file.existing() : null
        if (!isCurrent()) return false
        const kept = found === null ? undefined : parseScene(found, true)
        if (kept?.unreadable) {
          if (request) throw new ReefSceneKeptError(Boolean(kept.newer))
          return false
        }
        const carried = await carriedPostcards(found, record)
        if (!isCurrent()) return false
        if (carried.length && scene.paper) {
          scene = { ...scene, paper: carried.reduceRight(releasePostcard, scene.paper) }
          record = serializeReefScene(scene.slots, scene.paper)
        }
        const legacySlots = parseScene(setting).slots
        const legacy = removing || carried.length
          ? serializeReefScene(legacySlots, { ...emptyReefPaper, recovery: carried })
          : setting ?? '{"version":2,"slots":[null,null]}'
        if (!await file.write(legacy, null) || !isCurrent()) return false
        await pointTo(removing ? postcardRemovalPointer : postcardScenePointer)
      } else if (removing) {
        // Older builds refuse this setting without opening the file during drawing operations.
        await pointTo(postcardRemovalPointer)
      }
      if (!isCurrent() || !await file.write(record, request)) return false
      // On failure, leave the fence in place. The next read can clear it from the committed scene.
      if (setting === postcardRemovalPointer && !removing && !scene.unreadable) {
        await pointTo(postcardScenePointer).catch(() => undefined)
      }
      return true
    },
  }
}
