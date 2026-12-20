import { memo, useState } from 'react'
import { Image, View } from 'react-native'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { lineForSource } from '../../data/catalog'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import { usePictureLine } from '../../data/usePictureLine'
import { DrawingDocument } from '../draw/DrawingDocument'
import { PictureLineFeedback } from '../picture/PictureLineFeedback'

export const DrawingThumbnail = memo(function DrawingThumbnail({ side, session }: { side: number; session: SavedPracticeSession }) {
  if (session.paperPhoto) {
    const uri = currentDrawingImageUri(session.paperPhoto.uri)
    return <PhotoThumbnail key={uri} side={side} uri={uri} />
  }
  return <InkThumbnail side={side} session={session} />
})

function PhotoThumbnail({ side, uri }: { side: number; uri: string }) {
  const [failed, setFailed] = useState(false)
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: side, height: side }}>
      {failed ? <PictureLineFeedback status="error" /> : (
        <Image resizeMode="cover" source={{ uri }} style={{ width: side, height: side }} onError={() => setFailed(true)} />
      )}
    </View>
  )
}

function InkThumbnail({ side, session }: { side: number; session: SavedPracticeSession }) {
  const line = usePictureLine({ line: lineForSource(session.source) })
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: side, height: side }}>
    {line.status === 'ready' ? <DrawingDocument side={side} session={session} guideSvg={line.xml} /> : <PictureLineFeedback status={line.status} />}
  </View>
}
