import { StackActions } from 'expo-router/build/react-navigation/routers'

import { drawingLessonForPicture } from '../../../../shared/lessons/drawingLessons'
import type { Picture } from '../../data/catalog'
import { liveDrawingSession } from '../draw/liveDrawingSession'
import { lessonDestination, lessonSessionId } from '../learn/lessonPractice'
import { drawInsteadAction } from './drawInstead'
import type { AppStack } from './drawInstead'
import type { PaperParams } from './paperPicture'

/** The app's stack can leave On paper only while On paper is on top: a second tap during the change does nothing. */
export function onPaperOnTop(appStack: AppStack | undefined) {
  return !appStack || appStack.routes[appStack.index]?.name === 'paper'
}

/**
 * Ways to draw this same picture without the camera, for the camera card.
 *
 * - `draw`: On the screen. `back` returns to the drawing that started On paper, strokes and all.
 * - `steps`: the picture's own step cards (its lesson), which take On paper's place, so closing them goes to
 *   that drawing or to Home. `none`: this picture has no lesson. `used`: the drawing underneath was made from
 *   this very lesson and is its saved copy, so opening the lesson over it could start it over.
 */
export function cameraFreePlan(appStack: AppStack | undefined, params: PaperParams, picture: Pick<Picture, 'id' | 'level'>) {
  const draw = drawInsteadAction(appStack, params)
  const lesson = drawingLessonForPicture(picture.id, picture.level)
  if (!lesson) return { draw, steps: { kind: 'none' as const } }
  const belowRoute = appStack?.routes[appStack.index - 1]
  const below = belowRoute?.params as { sessionId?: unknown; fresh?: unknown } | undefined
  const liveSessionId = liveDrawingSession(belowRoute?.key)
  const activeSessionId = liveSessionId ?? below?.sessionId
  // Start fresh opens a new drawing under the lesson's ID, and Save a copy switches the live drawing to a new
  // sessionId without remounting the draw route, so in either case the lesson can't start it over.
  if (draw.kind === 'back' && activeSessionId === lessonSessionId(lesson) && (liveSessionId !== undefined || below?.fresh !== '1')) {
    return { draw, steps: { kind: 'used' as const } }
  }
  const { pathname, params: lessonParams } = lessonDestination(lesson, { cards: true })
  return { draw, steps: { kind: 'open' as const, action: StackActions.replace(pathname.slice(1), lessonParams) } }
}
