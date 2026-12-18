import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Image, PixelRatio, StyleSheet, View } from 'react-native'
import { captureRef, releaseCapture } from 'react-native-view-shot'

import { captureImageKeys, capturePixelWidth, createCaptureReadiness, saveTemporaryCapture } from '../../../captureUtils'
import { documentCapture } from '../../../nativeSafetyModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { lineForSource } from '../../data/catalog'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { drawingTitle } from '../../data/practiceSource'
import { readPictureLine, usePictureLine } from '../../data/usePictureLine'
import { drawingPhotoItem } from '../photos/exportRevision'
import type { PhotoStage } from '../photos/photoSaveFlow'
import type { PhotoPreviewEvents } from '../photos/PhotoSaveSheet'
import { usePhotoSave } from '../photos/usePhotoSave'
import { usePreviewReadiness } from '../photos/usePreviewReadiness'
import { DrawingDocument } from './DrawingDocument'
import { createInkExport } from './createInkExport'

type Capture = {
  session: SavedPracticeSession
  guideSvg: string
  inkUri?: string
  readiness: ReturnType<typeof createCaptureReadiness>
}

/** The decision preview: the actual picture, reporting when every image in it has loaded. */
function ApprovalPreview({ side, session, events }: { side: number; session: SavedPracticeSession; events: PhotoPreviewEvents }) {
  if (session.paperPhoto) {
    return <Image accessibilityElementsHidden importantForAccessibility="no-hide-descendants" resizeMode="contain"
      source={{ uri: currentDrawingImageUri(session.paperPhoto.uri) }} style={{ width: side, height: side }}
      onLoad={events.onReady} onError={events.onError} />
  }
  return <InkPreview side={side} session={session} events={events} />
}

function InkPreview({ side, session, events }: { side: number; session: SavedPracticeSession; events: PhotoPreviewEvents }) {
  const line = usePictureLine({ line: lineForSource(session.source) })
  const failed = line.status === 'error'
  const latest = useRef(events)
  useLayoutEffect(() => { latest.current = events })
  useEffect(() => { if (failed) latest.current.onError() }, [failed])
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: side, height: side }}>
    {line.status === 'ready' ? <LoadedInkPreview side={side} session={session} guideSvg={line.xml} events={events} /> : null}
  </View>
}

function LoadedInkPreview({ side, session, guideSvg, events }: { side: number; session: SavedPracticeSession; guideSvg: string; events: PhotoPreviewEvents }) {
  const readiness = usePreviewReadiness(captureImageKeys(session.source.uploadedImage?.uri, false, session.stickers), events)
  return <DrawingDocument side={side} session={session} guideSvg={guideSvg} onImageLoad={readiness.loaded} onImageError={readiness.failed} />
}

/**
 * Save to Photos for a saved drawing. The approval covers the exact saved contents (drawingPhotoItem), and the file is
 * made only after the grown-up decision, from that approved snapshot; any other drawing or revision on screen ends it.
 */
export function usePhotoExport(session: SavedPracticeSession | null | undefined) {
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
    // A paper keepsake is already a photo: the native module copies it as it is into its own staging.
    if (approved.paperPhoto) {
      await handOff(currentDrawingImageUri(approved.paperPhoto.uri))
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
      const keys = captureImageKeys(approved.source.uploadedImage?.uri, false, approved.stickers)
      readiness = createCaptureReadiness(inkUri ? [...keys, 'ink'] : keys)
      pendingReadiness.current = readiness
      setCapture({ session: approved, guideSvg: guide.xml, inkUri, readiness })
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
      clear()
    }
  }, [])

  const item = useMemo(() => drawingPhotoItem(session), [session])
  const photos = usePhotoSave({
    item,
    stage,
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
