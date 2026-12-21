import { isPostcardSceneVersion, postcardSceneVersion } from './reefPostcardRecord'
import type { OperationGuard } from '../../practiceOperations'

type Setting = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

type PostcardFile = {
  read(): Promise<string>
  sweep(): Promise<void>
  write(record: string, request: string | null): Promise<boolean>
}

export const postcardScenePointer = JSON.stringify({ version: postcardSceneVersion, paperFile: true })
export type ReefSceneSnapshot = { record: string | null; setting: string | null }

/**
 * The old setting becomes a rollback guard before the first approved photo can land.
 * Its initial file contains only the prior vector scene. A restart before the guard
 * lands still reads the old setting. Once it lands, the atomic file is authoritative.
 */
export function createReefScenePersistence(settings: Setting, key: string, file: PostcardFile) {
  async function readSnapshot(): Promise<ReefSceneSnapshot> {
    const setting = await settings.getItem(key)
    if (setting !== postcardScenePointer) return { record: setting, setting }
    const record = await file.read()
    // A torn or unreadable side of the pointer is not an empty legacy setting.
    JSON.parse(record)
    return { record, setting }
  }

  return {
    readSnapshot,
    read: async () => (await readSnapshot()).record,
    async sweep() {
      if (await settings.getItem(key) === postcardScenePointer) await file.sweep()
    },
    async write(record: string, isCurrent: OperationGuard = () => true, request: string | null = null, deferCleanup = false, snapshot?: ReefSceneSnapshot) {
      if (!isCurrent()) return false
      // Drawing recovery reads this before its first write and keeps the library queue through publication.
      const raw = snapshot ? snapshot.setting : await settings.getItem(key)
      if (!isCurrent()) return false
      async function publish() {
        if (!isCurrent()) return false
        const saved = await file.write(record, request)
        if (saved && !deferCleanup) await file.sweep().catch(() => undefined)
        return saved
      }
      if (raw === postcardScenePointer) return publish()
      if (isPostcardSceneVersion(JSON.parse(record).version)) {
        // No postcard bytes are handed to the file until the version refusal is on disk.
        const legacy = raw ?? '{"version":2,"slots":[null,null]}'
        if (!await file.write(legacy, null) || !isCurrent()) return false
        await settings.setItem(key, postcardScenePointer)
        return publish()
      }
      await settings.setItem(key, record)
      return true
    },
  }
}
