import { createOperationQueue } from '../../practiceOperations'
import type { OperationGuard } from '../../practiceOperations'
import {
  normalizeDrawingToolPreferences,
  parseDrawingToolPreferences,
  serializeDrawingToolPreferences,
} from '../features/draw/drawingToolsModel'
import type { DrawingToolPreferences } from '../features/draw/drawingToolsModel'
import type { PreferenceSnapshot } from './favoritePreference'
import { drawingToolsKey } from './storageKeys'
import type { LocalSettingKey } from './storageKeys'

export function createDrawingToolPreference(
  read: (key: LocalSettingKey) => Promise<string | null>,
  write: (key: LocalSettingKey, value: string, isCurrent?: OperationGuard) => Promise<unknown>,
  queue = createOperationQueue(),
) {
  let revision = 0

  async function readInQueue(): Promise<DrawingToolPreferences> {
    return parseDrawingToolPreferences(await read(drawingToolsKey))
  }

  return {
    readInQueue,
    read: () => queue(async (): Promise<PreferenceSnapshot<DrawingToolPreferences>> => ({
      value: await readInQueue(),
      revision: ++revision,
    })),
    update: (
      patch: (current: DrawingToolPreferences) => DrawingToolPreferences,
      isCurrent: OperationGuard = () => true,
    ) => queue(async (): Promise<PreferenceSnapshot<DrawingToolPreferences> | null> => {
      if (!isCurrent()) return null
      const current = await readInQueue()
      if (!isCurrent()) return null
      const next = normalizeDrawingToolPreferences(patch(current))
      const wrote = await write(drawingToolsKey, serializeDrawingToolPreferences(next), isCurrent)
      if (wrote === false) return null
      return { value: next, revision: ++revision }
    }),
  }
}
