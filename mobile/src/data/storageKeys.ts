import { modePreferenceKey } from '../../../shared/finishFind'

export const previousWorkIndexKey = 'tracebuddy.previousWork.v1.index'
export const previousWorkSessionPrefix = 'tracebuddy.previousWork.v1.session.'
export const legacyPracticeAutosavePrefix = 'tracebuddy.practice.v1.'
export const drawingPreferencesKey = 'tracebuddy.drawingPreferences.v1'
export const learningProgressKey = 'tracebuddy.learningProgress.v1'
export const lessonMutedKey = 'tracebuddy.lessonMuted.v1'
export const parentSetupSeenKey = 'tracebuddy.parentSetupSeen.v1'
export const resumeContextKey = 'tracebuddy.resumeContext.v1'
export const familyActivityKey = 'tracebuddy.familyActivity.v1'
export const savedAlignmentKey = 'tracebuddy.savedAlignment.v1'
export const sideFitKey = 'tracebuddy.sideFit.v1'
/** Set while a discarded side fit may still be stored, so a relaunch clears it before anything is restored. */
export const sideFitDiscardKey = 'tracebuddy.sideFitDiscard.v1'
export const whoIsDrawingKey = 'tracebuddy.whoIsDrawing.v1'
export const legacyArtFavoritesKey = 'tracebuddy.artFavorites.v1'
export const artFavoritesKey = 'tracebuddy.artFavorites.v2'
export const drawingToolsKey = 'tracebuddy.drawingTools.v1'
export const reefSceneKey = 'tracebuddy.reefScene'
export const reefCrewKey = 'tracebuddy.reefCrew.v1'
export const pendingRestoreReceiptKey = 'tracebuddy.pendingRestoreReceipt.v1'
export { modePreferenceKey }

export const localSettingKeys = [
  resumeContextKey,
  drawingPreferencesKey,
  learningProgressKey,
  lessonMutedKey,
  parentSetupSeenKey,
  savedAlignmentKey,
  sideFitKey,
  sideFitDiscardKey,
  familyActivityKey,
  modePreferenceKey,
  whoIsDrawingKey,
  legacyArtFavoritesKey,
  artFavoritesKey,
  drawingToolsKey,
  reefSceneKey,
  reefCrewKey,
  pendingRestoreReceiptKey,
] as const

export type LocalSettingKey = typeof localSettingKeys[number]
