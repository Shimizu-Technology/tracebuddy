import type { SharedValue } from 'react-native-reanimated'
import type { PracticeStroke } from '../../../practiceStorageModel'

export type LiveStrokePreview = {
  preview: SharedValue<InkPreview>
  through: number
  style?: InkStyle
}

// The standalone renderer benchmark animates a path without committing strokes.
export type LiveInk = LiveStrokePreview | {
  path: SharedValue<string>
  width: SharedValue<number>
  style: InkStyle
}

export type InkStyle = Omit<PracticeStroke, 'path' | 'width'>
export type InkPreview = {
  active: PracticeStroke | null
  pending: readonly { stroke: PracticeStroke; serial: number }[]
}

export function acknowledgePreview(preview: InkPreview, through: number): InkPreview {
  'worklet'
  if (!preview.pending.length || preview.pending[0].serial > through) return preview
  return { ...preview, pending: preview.pending.filter(({ serial }) => serial > through) }
}

export type InkProps = { side: number; strokes: readonly PracticeStroke[]; live?: LiveInk }
