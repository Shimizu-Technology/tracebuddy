import type { DrawingLesson } from '../../../../shared/lessons/drawingLessons'
import { StillExample } from './LessonArt'

export type WatchArtProps = { lesson: DrawingLesson; step: number; side: number; onFinish: () => void }

// The native renderer uses Skia. The Expo web renderer shows the still example, and the lesson's clock yields it.
export function WatchArt({ lesson, step }: WatchArtProps) {
  return <StillExample lesson={lesson} step={step} />
}
