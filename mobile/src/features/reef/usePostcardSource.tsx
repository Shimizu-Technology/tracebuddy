import * as FileSystem from 'expo-file-system/legacy'
import { useCallback, useEffect, useRef, useState } from 'react'
import { findNodeHandle, StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { captureImageKeys, createCaptureReadiness } from '../../../captureUtils'
import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { readDrawing } from '../../data/drawingLibrary'
import { drawingImageUris } from '../../data/practiceImageCleanup'
import { drawingImagePath } from '../../data/practiceSource'
import { isPaperCopy } from '../../data/paperCopyIdentity'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { matchesReefSource, reefSource } from '../../data/reefScene'
import type { ReefSource } from '../../data/reefScene'
import { DrawingDocument } from '../draw/DrawingDocument'
import { inkPngDataUri } from '../draw/recordInk'

const side = 640
type Render = {
  session: SavedPracticeSession
  ink: string
  readiness: ReturnType<typeof createCaptureReadiness>
}

/** Previously saved artwork is either decoded from its own local file or rendered into memory from its saved layers. */
export function usePostcardSource() {
  const [shown, setShown] = useState<Render>()
  const view = useRef<View>(null)
  const pending = useRef<Render | undefined>(undefined)
  const generation = useRef(0)
  const cancel = useCallback(() => {
    generation.current += 1
    pending.current?.readiness.dispose()
    pending.current = undefined
    setShown(undefined)
  }, [])
  useEffect(() => () => {
    generation.current += 1
    pending.current?.readiness.dispose()
  }, [])

  const load = useCallback(async (request: string, source: ReefSource) => {
    cancel()
    const operation = generation.current
    const native = paperReviewModule
    const saved = await readDrawing(source.sessionId)
    if (operation !== generation.current || !native?.loadExisting || !saved || !(saved.paperPhoto || saved.source.uploadedImage)
      || !matchesReefSource(source, reefSource(saved))
      || drawingImageUris(saved).some((uri) => !drawingImagePath(currentDrawingImageUri(uri), FileSystem.documentDirectory))) return null
    if (saved.paperPhoto) return native.loadExisting(request, currentDrawingImageUri(saved.paperPhoto.uri), null)

    const ink = inkPngDataUri(saved.strokes, side)
    const readiness = createCaptureReadiness([...captureImageKeys(isPaperCopy(saved) || !saved.guideHidden ? saved.source.uploadedImage?.uri : undefined, false, saved.stickers), 'ink'])
    const render = { session: saved, ink, readiness }
    pending.current = render
    setShown(render)
    try {
      await readiness.ready
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      const tag = findNodeHandle(view.current)
      return operation === generation.current && tag !== null ? await native.loadExisting(request, null, tag) : null
    } finally {
      if (pending.current === render) cancel()
    }
  }, [cancel])

  const art = shown && <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.offscreen}>
    <View ref={view} collapsable={false}>
      <DrawingDocument side={side} session={shown.session} inkUri={shown.ink} onImageLoad={shown.readiness.loaded} onImageError={shown.readiness.failed} />
    </View>
  </View>
  return { load, cancel, art }
}

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', top: 0, left: -side - 16 },
})
