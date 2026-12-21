import { familyActivities, guidedLessons, normalizeDrawingPreferences, normalizeLearningProgress, normalizeTraceAlignment } from '../../../shared'
import type { PersistedRestoreReceipt } from '../../../shared/transferApproval'
import { makeNativeModePreference, normalizeModePreference } from '../../finishFindModel'
import type { NativeTraceMode } from '../../finishFindModel'
import { selectedFamilyActivity } from '../../nativeSafetyModel'
import { normalizeResumeContext } from '../../practiceModel'
import type { ResumeContext } from '../../practiceModel'
import type { PracticeSource } from '../../practiceStorageModel'

const activityIds = familyActivities.map((activity) => activity.id)
const lessonIds = guidedLessons.map((lesson) => lesson.id)

function parseJson(raw: string | null): unknown {
  return raw ? JSON.parse(raw) : null
}

export function parseDrawingPreferences(raw: string | null) {
  return normalizeDrawingPreferences(parseJson(raw))
}

export function parseLearningProgress(raw: string | null) {
  try {
    return normalizeLearningProgress(parseJson(raw))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return normalizeLearningProgress(null)
  }
}

export function parseSavedAlignment(raw: string | null) {
  return normalizeTraceAlignment(parseJson(raw))
}

export function parseParentSetupSeen(raw: string | null) {
  return raw === '1'
}

export const parentSetupSeenValue = '1'

export function parseFamilyActivity(raw: string | null) {
  return selectedFamilyActivity(raw, activityIds)
}

export function parseResumeContext(raw: string | null) {
  return normalizeResumeContext(parseJson(raw), lessonIds)
}

export function serializeResumeContext(context: ResumeContext & { source?: PracticeSource }) {
  return JSON.stringify(context)
}

export function parseModePreference(raw: string | null, arSupported: boolean) {
  return normalizeModePreference(raw, arSupported)
}

export function serializeModePreference(surface: NativeTraceMode) {
  return JSON.stringify(makeNativeModePreference(surface))
}

export type StoredPendingRestoreReceipt = PersistedRestoreReceipt & { generation?: string }

export function parsePendingRestoreReceipt(raw: string | null): StoredPendingRestoreReceipt | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const { version, scope, title, detail, generation } = parsed as Record<string, unknown>
    if (version !== 1
      || typeof scope !== 'string' || scope.length === 0 || scope.length > 128
      || typeof title !== 'string' || title.length === 0 || title.length > 256
      || typeof detail !== 'string' || detail.length === 0 || detail.length > 4096
      || (generation !== undefined && (typeof generation !== 'string' || generation.length === 0 || generation.length > 128))) return null
    return { scope, receipt: { title, detail }, ...(generation !== undefined ? { generation } : {}) }
  } catch {
    return null
  }
}

export function serializePendingRestoreReceipt({ scope, receipt, generation }: StoredPendingRestoreReceipt) {
  return JSON.stringify({
    version: 1, scope, title: receipt.title, detail: receipt.detail,
    ...(generation !== undefined ? { generation } : {}),
  })
}
