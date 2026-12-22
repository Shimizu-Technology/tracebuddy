import type { OperationGuard } from '../../practiceOperations'
import { emptyReefPaper, postcardSceneVersion, ReefSceneKeptError } from './reefPostcardRecord'
import { parseScene, serializeReefScene } from './reefSceneRecord'

type Setting = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

type PostcardFile = {
  /** The scene file as it is on disk, whatever its version, or null when there is none. */
  existing?(): Promise<string | null>
  read(): Promise<string>
  sweep(): Promise<void>
  write(record: string, request: string | null): Promise<boolean>
}

export const postcardScenePointer = JSON.stringify({ version: postcardSceneVersion, paperFile: true })
export const postcardRemovalPointer = JSON.stringify({ version: 7, paperFile: true })
export type ReefSceneSnapshot = { record: string | null; setting: string | null }

const isFilePointer = (setting: string | null) => setting === postcardScenePointer || setting === postcardRemovalPointer

/**
 * The old setting becomes a rollback guard before the first approved photo can land.
 * Its initial file contains only the prior vector scene. A restart before the guard
 * lands still reads the old setting. Once it lands, the atomic file is authoritative.
 */
export function createReefScenePersistence(settings: Setting, key: string, file: PostcardFile) {
  async function readSnapshot(): Promise<ReefSceneSnapshot> {
    const setting = await settings.getItem(key)
    if (!isFilePointer(setting)) return { record: setting, setting }
    const record = await file.read()
    // A torn or unreadable side of the pointer is not an empty legacy setting.
    JSON.parse(record)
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

  return {
    readSnapshot,
    read: async () => (await readSnapshot()).record,
    async sweep() {
      if (isFilePointer(await settings.getItem(key))) await file.sweep()
    },
    async write(record: string, isCurrent: OperationGuard = () => true, request: string | null = null, deferCleanup = false, snapshot?: ReefSceneSnapshot) {
      if (!isCurrent()) return false
      // Drawing recovery reads this before its first write and keeps the library queue through publication.
      let setting = snapshot ? snapshot.setting : await settings.getItem(key)
      if (!isCurrent()) return false
      if (!isFilePointer(setting) && JSON.parse(record).version !== postcardSceneVersion) {
        await settings.setItem(key, record)
        return true
      }

      const scene = parseScene(record)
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
        const kept = found === null ? undefined : parseScene(found)
        if (kept?.unreadable) {
          if (request) throw new ReefSceneKeptError(Boolean(kept.newer))
          return false
        }
        const legacy = removing ? serializeReefScene(parseScene(setting).slots, emptyReefPaper)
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
      if (!deferCleanup) await file.sweep().catch(() => undefined)
      return true
    },
  }
}
