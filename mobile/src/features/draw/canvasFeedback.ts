import { theme } from '../../ui/theme'
import type { SaveActionKind } from './saveFeedback'

type EditorState = { busy: boolean; deleted: boolean; changedElsewhere: boolean; saveFailed: boolean }

/**
 * What the drawing editor and the lesson put on their canvas for the save state. A drawing deleted while open freezes
 * the canvas and offers Go back, which stays usable while the canvas is frozen; it outranks a copy or a retry, since
 * there is nothing left to save to.
 */
export function editorSurface({ busy, deleted, changedElsewhere, saveFailed }: EditorState) {
  const action: { kind: SaveActionKind } | undefined = deleted ? { kind: 'deleted' }
    : changedElsewhere ? { kind: 'copy' } : saveFailed ? { kind: 'retry' } : undefined
  return { canvasDisabled: busy || deleted, action, actionDisabled: busy }
}

/**
 * Where the floating save action goes inside the canvas area (the whole space around the square picture), so nothing
 * around the canvas moves. It takes the area's width rather than the picture's, which can be very small with a sheet
 * open or a short lesson in landscape. While zoomed it stops short of Zoom out at the picture's top-right corner, or
 * moves below it when the row beside it would be too narrow for the words. Pure, so every render places it the same.
 */
export function saveActionPlacement(area: { width: number; height: number }, side: number, zoomed: boolean) {
  const target = theme.target.child
  const gap = theme.space.sm
  const readable = target * 3
  const offset = { x: (area.width - side) / 2, y: (area.height - side) / 2 }
  const full = area.width - gap * 2
  // Over the picture's corner when the picture alone has room for the words, else from the area's edge.
  const onPicture = side - gap * 2 >= readable
  const left = onPicture ? offset.x + gap : gap
  const width = onPicture ? side - gap * 2 : full
  const top = Math.max(0, offset.y + gap)
  // Short rows use short words. Text can always grow 1.6 times, and more in proportion to the room, so a button at the
  // largest text sizes is as big as its canvas allows.
  const place = (y: number, maxWidth: number) => {
    const room = Math.min(maxWidth / readable, (area.height - y) / (2 * target))
    return { top: y, left, maxWidth, compact: room < 1, maxTextScale: 1.6 * Math.max(1, room) }
  }
  if (!zoomed) return place(top, width)
  const zoomLeft = area.width - offset.x - gap - target
  const beside = Math.min(width, zoomLeft - gap - left)
  if (beside >= Math.min(readable, full)) return place(top, beside)
  return place(top + target + gap, width)
}
