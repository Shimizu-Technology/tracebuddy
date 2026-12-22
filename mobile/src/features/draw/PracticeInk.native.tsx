import { Canvas, DashPathEffect, Group, Path, Picture } from '@shopify/react-native-skia'
import type { SkPicture } from '@shopify/react-native-skia'
import { memo, useLayoutEffect, useMemo } from 'react'
import { useDerivedValue, useSharedValue } from 'react-native-reanimated'
import { scheduleOnUI } from 'react-native-worklets'

import { acknowledgePreview } from './inkTypes'
import type { InkProps, LiveStrokePreview } from './inkTypes'
import { recordInk, recordInkFrame } from './recordInk'

function InteractivePicture({ picture, live }: { picture: SkPicture; live: LiveStrokePreview }) {
  const { preview, through } = live
  const history = useSharedValue({ picture, through })
  useLayoutEffect(() => {
    // The picture and its stroke serial travel together. A frame uses either the last picture
    // plus the pending stroke or the new picture containing it. A separate clear can flash.
    scheduleOnUI(() => {
      'worklet'
      history.set({ picture, through })
      const current = preview.get()
      const next = acknowledgePreview(current, through)
      if (current !== next) preview.set(next)
    })
  }, [history, picture, preview, through])
  const frame = useDerivedValue(() => {
    const published = history.get()
    return recordInkFrame(published.picture, acknowledgePreview(preview.get(), published.through))
  })
  return <Picture picture={frame} />
}

export const PracticeInk = memo(function PracticeInk({ side, strokes, live }: InkProps) {
  const picture = useMemo(() => recordInk(strokes), [strokes])
  const transform = useMemo(() => [{ scale: side / 1000 }], [side])
  // Keep the interactive layer mounted across tool changes and pause. Erasers only remove ink.
  const isolateInk = Boolean(live) || strokes.some((stroke) => stroke.mode === 'erase')
  return (
    <Canvas pointerEvents="none" style={{ width: side, height: side }}>
      <Group layer={isolateInk}>
        <Group transform={transform}>
          {live && 'preview' in live ? <InteractivePicture picture={picture} live={live} /> : <Picture picture={picture} />}
          {live && 'path' in live && (
            <Path path={live.path} color={live.style.color} strokeWidth={live.width}
              strokeCap="round" strokeJoin="round" style="stroke" opacity={live.style.opacity}
              blendMode={live.style.mode === 'erase' ? 'dstOut' : live.style.blend ?? 'srcOver'}>
              {live.style.dasharray && <DashPathEffect intervals={live.style.dasharray} />}
            </Path>
          )}
        </Group>
      </Group>
    </Canvas>
  )
})
