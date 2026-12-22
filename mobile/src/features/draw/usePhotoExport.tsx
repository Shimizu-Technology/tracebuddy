import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PixelRatio, Platform, StyleSheet, View } from 'react-native'
import { captureRef, releaseCapture } from 'react-native-view-shot'

import { captureImageKeys, capturePixelWidth, createCaptureReadiness, photoCaptureResult, releaseFileCapture, saveTemporaryCapture } from '../../../captureUtils'
import { documentCapture } from '../../../nativeSafetyModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { lineForSource } from '../../data/catalog'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { previousWorkStorage } from '../../data/nativeStorage'
import { isPaperCopy } from '../../data/paperCopyIdentity'
import { stageCleanPhotoForExport } from '../../data/photoSanitizer'
import { drawingTitle } from '../../data/practiceSource'
import { readPictureLine } from '../../data/usePictureLine'
import { drawingPhotoItem } from '../photos/exportRevision'
import type { PhotoStage } from '../photos/photoSaveFlow'
import { usePhotoSave } from '../photos/usePhotoSave'
import { ApprovalPreview } from './ApprovalPreview'
import { DrawingDocument } from './DrawingDocument'
import { createInkExport } from './createInkExport'

type Capture = {
  session: SavedPracticeSession
  guideSvg: string
  inkUri?: string
  readiness: ReturnType<typeof createCaptureReadiness>
}

/**
 * Save to Photos for a saved drawing. The approval covers the exact saved contents (drawingPhotoItem), and the file is
 * made only after the grown-up decision, from that approved snapshot; any other drawing or revision on screen ends it.
 */
export function usePhotoExport(session: SavedPracticeSession | null | undefined, { enabled = true, canStart }: {
  enabled?: boolean
  /** Read at entry, for state no render has committed yet (a Copy or Delete already under way). */
  canStart?: () => boolean
} = {}) {
  const [capture, setCapture] = useState<Capture | null>(null)
  const node = useRef<View>(null)
  const pendingReadiness = useRef<ReturnType<typeof createCaptureReadiness> | null>(null)
  // Leaving stops a capture that is still waiting for its images.
  useEffect(() => () => pendingReadiness.current?.dispose(), [])

  const stage = useCallback<PhotoStage>(async ({ item, isCurrent, onEnd, handOff }) => {
    const approved = item.snapshot as SavedPracticeSession | undefined
    // An earlier, cancelled capture stops here so it can't clear this one.
    pendingReadiness.current?.dispose()
    if (!approved || !isCurrent()) return
    // A paper keepsake is already a photo in internal storage: stage a metadata-free copy if needed
    // inside the library queue so Clear all drains it before wiping cache (and the native gate also enforces clean bytes).
    if (approved.paperPhoto) {
      const clean = await previousWorkStorage.queuePreviousWorkWrite(() => {
        if (!isCurrent()) return Promise.resolve(null)
        return stageCleanPhotoForExport(currentDrawingImageUri(approved.paperPhoto!.uri))
      })
      if (!clean) return
      try {
        if (!isCurrent()) return
        await handOff(clean.uri)
      } finally {
        await clean.release()
      }
      return
    }
    let ink: ReturnType<typeof createInkExport> | undefined
    let readiness: ReturnType<typeof createCaptureReadiness> | undefined
    const clear = () => {
      readiness?.dispose()
      if (pendingReadiness.current === readiness) pendingReadiness.current = null
      ink?.release()
      ink = undefined
      setCapture((shown) => shown && shown.readiness === readiness ? null : shown)
    }
    // Cancel, leaving or a change releases the capture at once, not when a slow image finally settles.
    onEnd(clear)
    try {
      const guide = await readPictureLine(lineForSource(approved.source))
      if (guide.status === 'error') throw guide.error
      if (!isCurrent()) return
      // Capture a second, unzoomed square. The on-screen Metal view is
      // replaced with a decoded transparent ink image for native view-shot.
      ink = createInkExport(approved.strokes, capturePixelWidth(documentCapture.width, PixelRatio.get()))
      const inkUri = ink?.uri
      // A hidden photo is never drawn, so waiting for it to load would time the export out.
      // A paper copy's base photo is always drawn.
      const photoUri = isPaperCopy(approved) ? approved.source.uploadedImage?.uri : (approved.guideHidden ? undefined : approved.source.uploadedImage?.uri)
      const keys = captureImageKeys(photoUri, false, approved.stickers)
      readiness = createCaptureReadiness(inkUri ? [...keys, 'ink'] : keys)
      pendingReadiness.current = readiness
      setCapture({ session: approved, guideSvg: guide.xml, inkUri, readiness })
      await readiness.ready
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (!node.current || !isCurrent()) return
      await saveTemporaryCapture(
        () => previousWorkStorage.queuePreviousWorkWrite(() => {
          if (!isCurrent()) throw new Error('Capture cancelled')
          return captureRef(node, {
            width: documentCapture.width, height: documentCapture.height,
            format: 'png', quality: 1, result: photoCaptureResult(Platform.OS), useRenderInContext: true,
          })
        }),
        handOff,
        releaseFileCapture(releaseCapture),
      )
    } finally {
      clear()
    }
  }, [])

  const item = useMemo(() => drawingPhotoItem(session), [session])
  const photos = usePhotoSave({
    item,
    stage,
    enabled,
    canStart,
    title: session ? drawingTitle(session) : '',
    renderPreview: (side, events) => session ? <ApprovalPreview side={side} session={session} events={events} /> : null,
  })

  const captureView = <>
    {photos.sheet}
    {capture && (
      <View style={styles.offscreen} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View ref={node} collapsable={false}>
          <DrawingDocument side={documentCapture.side} session={capture.session} guideSvg={capture.guideSvg} inkUri={capture.inkUri}
            onImageLoad={capture.readiness.loaded} onImageError={capture.readiness.failed} />
        </View>
      </View>
    )}
  </>

  return { hold: photos.holdProps, end: photos.end, saving: photos.busy, returnFocus: photos.returnFocus, captureView }
}

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', top: 0, left: -documentCapture.side - 16 },
})
