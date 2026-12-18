import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Image, PixelRatio, StyleSheet, View } from 'react-native'
import { captureRef, releaseCapture } from 'react-native-view-shot'

import { captureImageKeys, capturePixelWidth, createCaptureReadiness, saveTemporaryCapture } from '../../../captureUtils'
import { documentCapture } from '../../../nativeSafetyModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { lineForSource } from '../../data/catalog'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { drawingTitle } from '../../data/practiceSource'
import { readPictureLine } from '../../data/usePictureLine'
import type { PhotoStage } from '../photos/photoSaveFlow'
import { usePhotoSave } from '../photos/usePhotoSave'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import { DrawingDocument } from './DrawingDocument'
import { createInkExport } from './createInkExport'

type Capture = {
  session: SavedPracticeSession
  guideSvg: string
  inkUri?: string
  readiness: ReturnType<typeof createCaptureReadiness>
}

/** The revision a saved drawing is bound to: any saved change (ink, stamp, title) gives a new one. */
export function drawingPhotoItem(session: SavedPracticeSession | null | undefined) {
  return session ? { itemId: session.sessionId, revision: session.updatedAt } : null
}

/**
 * Save to Photos for a saved drawing. The picture file is made only after the grown-up decision, and only for the
 * session on screen; the shared approval (usePhotoSave) gates it before staging and again at the native hand-off.
 */
export function usePhotoExport(session: SavedPracticeSession | null | undefined) {
  const [capture, setCapture] = useState<Capture | null>(null)
  const node = useRef<View>(null)
  const sessionRef = useRef(session)
  const pendingReadiness = useRef<ReturnType<typeof createCaptureReadiness> | null>(null)
  useLayoutEffect(() => { sessionRef.current = session }, [session])
  // Leaving stops a capture that is still waiting for its images.
  useEffect(() => () => pendingReadiness.current?.dispose(), [])

  const stage = useCallback<PhotoStage>(async (isCurrent, handOff) => {
    const current = sessionRef.current
    // An earlier, cancelled capture stops here so it can't clear this one.
    pendingReadiness.current?.dispose()
    if (!current || !isCurrent()) return
    // A paper keepsake is already a photo: the native module copies it as it is into its own folder.
    if (current.paperPhoto) {
      await handOff(currentDrawingImageUri(current.paperPhoto.uri))
      return
    }
    let ink: ReturnType<typeof createInkExport> | undefined
    let readiness: ReturnType<typeof createCaptureReadiness> | undefined
    try {
      const guide = await readPictureLine(lineForSource(current.source))
      if (guide.status === 'error') throw guide.error
      if (!isCurrent()) return
      // Capture a second, unzoomed square. The on-screen Metal view is
      // replaced with a decoded transparent ink image for native view-shot.
      ink = createInkExport(current.strokes, capturePixelWidth(documentCapture.width, PixelRatio.get()))
      const inkUri = ink?.uri
      const keys = captureImageKeys(current.source.uploadedImage?.uri, false, current.stickers)
      readiness = createCaptureReadiness(inkUri ? [...keys, 'ink'] : keys)
      pendingReadiness.current = readiness
      setCapture({ session: current, guideSvg: guide.xml, inkUri, readiness })
      await readiness.ready
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (!node.current || !isCurrent()) return
      await saveTemporaryCapture(
        () => captureRef(node, {
          width: documentCapture.width, height: documentCapture.height,
          format: 'png', quality: 1, result: 'tmpfile', useRenderInContext: true,
        }),
        handOff,
        releaseCapture,
      )
    } finally {
      readiness?.dispose()
      if (pendingReadiness.current === readiness) pendingReadiness.current = null
      ink?.release()
      setCapture((shown) => shown && shown.readiness === readiness ? null : shown)
    }
  }, [])

  const photos = usePhotoSave({
    item: drawingPhotoItem(session),
    stage,
    title: session ? drawingTitle(session) : '',
    renderPreview: (side) => !session ? null : session.paperPhoto
      ? <Image accessibilityElementsHidden importantForAccessibility="no-hide-descendants" resizeMode="contain"
        source={{ uri: currentDrawingImageUri(session.paperPhoto.uri) }} style={{ width: side, height: side }} />
      : <DrawingThumbnail side={side} session={session} />,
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

  return { hold: photos.holdProps, end: photos.end, saving: photos.busy, captureView }
}

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', top: 0, left: -documentCapture.side - 16 },
})
