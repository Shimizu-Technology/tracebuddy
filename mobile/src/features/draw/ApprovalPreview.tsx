import { useEffect, useLayoutEffect, useRef } from 'react'
import { Image, View } from 'react-native'

import { captureImageKeys } from '../../../captureUtils'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { lineForSource } from '../../data/catalog'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { isPaperCopy } from '../../data/paperCopyIdentity'
import { usePictureLine } from '../../data/usePictureLine'
import type { PhotoPreviewEvents } from '../photos/PhotoSaveSheet'
import { usePreviewDeadline, usePreviewReadiness } from '../photos/usePreviewReadiness'
import { DrawingDocument } from './DrawingDocument'

/**
 * The decision preview: the actual picture, reporting when every image in it has loaded. The whole wait (a paper
 * photo's Image, the guide line fetch, then each image) is bounded: no answer in time is an error, with Cancel.
 */
export function ApprovalPreview({ side, session, events: shown }: { side: number; session: SavedPracticeSession; events: PhotoPreviewEvents }) {
  const events = usePreviewDeadline(shown)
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
  // A hidden photo is never drawn, so waiting for it would end in an error and Save would never enable (as in usePhotoExport).
  // A paper copy's base photo is always drawn.
  const photoUri = isPaperCopy(session) ? session.source.uploadedImage?.uri : (session.guideHidden ? undefined : session.source.uploadedImage?.uri)
  const keys = captureImageKeys(photoUri, false, session.stickers)
  const readiness = usePreviewReadiness(keys, events)
  return <DrawingDocument side={side} session={session} guideSvg={guideSvg} onImageLoad={readiness.loaded} onImageError={readiness.failed} />
}
