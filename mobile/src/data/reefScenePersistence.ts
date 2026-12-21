import type { OperationGuard } from '../../practiceOperations'

type Setting = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
}

type PostcardFile = {
  read(): Promise<string>
  write(record: string, request: string | null): Promise<boolean>
}

export const postcardScenePointer = '{"version":4,"paperFile":true}'

/**
 * The old setting becomes a rollback guard before the first approved photo can land.
 * Its initial file contains only the prior vector scene. A restart before the guard
 * lands still reads the old setting. Once it lands, the atomic file is authoritative.
 */
export function createReefScenePersistence(settings: Setting, key: string, file: PostcardFile) {
  return {
    async read() {
      const raw = await settings.getItem(key)
      if (raw !== postcardScenePointer) return raw
      const record = await file.read()
      // A torn or unreadable side of the pointer is not an empty legacy setting.
      JSON.parse(record)
      return record
    },
    async write(record: string, isCurrent: OperationGuard = () => true, request: string | null = null) {
      if (!isCurrent()) return false
      const raw = await settings.getItem(key)
      if (!isCurrent()) return false
      if (raw === postcardScenePointer) return file.write(record, request)
      if (JSON.parse(record).version === 4) {
        // No postcard bytes are handed to the file until the version refusal is on disk.
        const legacy = raw ?? '{"version":2,"slots":[null,null]}'
        if (!await file.write(legacy, null) || !isCurrent()) return false
        await settings.setItem(key, postcardScenePointer)
        return isCurrent() && file.write(record, request)
      }
      await settings.setItem(key, record)
      return true
    },
  }
}
