import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { useWindowDimensions } from 'react-native'

import type { SavedPracticeSession } from '../../practiceStorageModel'
import { cleanupDrawingImagesInQueue, cleanupOrphanedDrawingImages } from './drawingImageFiles'
import { previousWorkStorage } from './nativeStorage'
import { drawingCopy } from './drawingSession'
import { drawingImageUris } from './practiceImageCleanup'

export function readDrawing(sessionId: string) {
  return previousWorkStorage.readPreviousWorkSession(sessionId)
}

export function saveDrawing(session: SavedPracticeSession, isCurrent = () => true) {
  return previousWorkStorage.savePreviousWorkSession(session, isCurrent)
}

export { hasDrawingContent, newDrawing } from './drawingSession'

export function copyDrawing(original: SavedPracticeSession) {
  return saveDrawing(drawingCopy(original))
}

export function deleteDrawing(id: string, isCurrent = () => true) {
  return previousWorkStorage.queuePreviousWorkWrite(async () => {
    if (!isCurrent()) return false
    const deleted = await previousWorkStorage.readSessionInQueue(id)
    if (!isCurrent()) return false
    await previousWorkStorage.deleteSessionInQueue(id)
    await cleanupDrawingImagesInQueue(drawingImageUris(deleted))
    return isCurrent()
  })
}

let orphanSweepStarted = false

export function useDrawingLibrary() {
  const { width, height } = useWindowDimensions()
  const [drawings, setDrawings] = useState<SavedPracticeSession[]>()
  const [failed, setFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const retry = useRef<(() => void) | null>(null)

  useFocusEffect(useCallback(() => {
    let current = true
    let pending = false
    // Match the legacy migration's dimensions for pre-v2 pixel paths.
    const legacySize = { width: Math.max(1, width - 20), height: Math.max(430, height - 280) }

    async function load() {
      if (!current || pending) return
      // Keep the last result and its notice until this read actually settles.
      pending = true
      setRefreshing(true)
      let unreadable = false
      try {
        const sessions = await previousWorkStorage.loadPreviousWorkSessionsWithLegacyMigration(
          legacySize, () => current, () => { unreadable = true },
        )
        if (!current) return
        setDrawings(sessions)
        setFailed(unreadable)
        if (!unreadable && !orphanSweepStarted) {
          orphanSweepStarted = true
          void cleanupOrphanedDrawingImages()
        }
      } catch {
        if (current) setFailed(true)
      } finally {
        pending = false
        if (current) setRefreshing(false)
      }
    }

    retry.current = load
    void load()
    return () => {
      current = false
      retry.current = null
    }
  }, [width, height]))

  return { drawings, failed, refreshing, reload: () => retry.current?.() }
}
