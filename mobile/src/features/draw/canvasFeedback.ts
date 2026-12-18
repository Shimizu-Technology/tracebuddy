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

/** The words on the floating save action, long and short (saveActionText). */
export type SaveActionWords = { status: string; action: string; shortStatus: string; shortAction: string }

/** The space around the action's words. SaveRetryButton draws with it and saveActionPlacement plans with it. */
export const saveActionSpacing = {
  vertical: theme.space.xs,
  regular: { gap: theme.space.sm, left: theme.space.md, right: theme.space.lg },
  compact: { gap: theme.space.xs, left: theme.space.sm, right: theme.space.sm },
}

// Nunito, per point of type size: its line height (the taller of iOS's hhea and Android's OS/2 win metrics), and the
// width of each letter in these words (the wider of the two weights). The save feedback check compares both with the
// real font files.
export const saveActionType = {
  lineHeight: 1.38,
  letters: {
    i: 0.27, ' ': 0.28, l: 0.31, t: 0.41, r: 0.42, c: 0.48, s: 0.49, v: 0.54, y: 0.54, e: 0.55, a: 0.56, k: 0.56,
    h: 0.58, o: 0.59, d: 0.6, n: 0.6, b: 0.61, p: 0.61, T: 0.62, g: 0.62, S: 0.65, C: 0.69, B: 0.7, R: 0.7,
    G: 0.75, N: 0.75, D: 0.76, w: 0.85, m: 0.87,
  } as Record<string, number>,
}

const typeWidth = (text: string) => [...text].reduce((sum, letter) => sum + (saveActionType.letters[letter] ?? 1), 0)

/** How many lines the words wrap to, or Infinity when a single word is wider than the line. */
function wrappedLines(text: string, size: number, width: number) {
  const room = width / size
  let lines = 1
  let line = ''
  for (const word of text.split(' ')) {
    if (typeWidth(word) > room) return Infinity
    const longer = line ? `${line} ${word}` : word
    if (typeWidth(longer) > room) lines += 1
    line = typeWidth(longer) > room ? word : longer
  }
  return lines
}

/** The action's height with its text at `scale` times the base size, its words wrapped within `maxWidth`. */
function saveActionHeight(words: SaveActionWords, compact: boolean, maxWidth: number, scale: number) {
  const { gap, left, right } = saveActionSpacing[compact ? 'compact' : 'regular']
  const border = theme.border.emphasis * 2
  // A point to spare, because text is measured in whole pixels.
  const width = maxWidth - border - left - right - theme.icon.size - gap - 1
  const rows = [[compact ? words.shortStatus : words.status, theme.type.small.fontSize], [compact ? words.shortAction : words.action, theme.type.label.fontSize]] as const
  const text = rows.reduce((height, [line, size]) => height + wrappedLines(line, size * scale, width) * Math.ceil(size * scale * saveActionType.lineHeight), 0)
  return Math.max(theme.target.child, text + saveActionSpacing.vertical * 2 + border)
}

/**
 * Where the floating save action goes inside the canvas area (the whole space around the square picture), so nothing
 * around the canvas moves. It prefers the picture's top-left corner, then the area's left edge, which has more room
 * when the picture is small (a sheet open, or a short lesson in landscape). While zoomed both stop short of Zoom out
 * at the picture's top-right corner, and the last choice is the row below it.
 *
 * The whole action always fits the area, at every text size: outside it, it would sit behind the screen's controls
 * and couldn't be tapped. So the text cap is the largest that fits, up to 1.6 times (more in proportion to the room),
 * and never below the base size. Where full words don't fit that large, short words do; VoiceOver always hears the
 * full ones. Pure, so every render places it the same.
 */
export function saveActionPlacement(area: { width: number; height: number }, side: number, zoomed: boolean, words: SaveActionWords) {
  const target = theme.target.child
  const gap = theme.space.sm
  const readable = target * 3
  const comfortable = 1.6
  const offset = { x: (area.width - side) / 2, y: (area.height - side) / 2 }
  const zoomOut = { left: area.width - offset.x - gap - target, below: offset.y + gap + target + gap }
  const onPicture = { left: offset.x + gap, right: offset.x + side - gap }
  const fromEdge = { left: gap, right: area.width - gap }
  const top = Math.max(0, Math.min(offset.y + gap, area.height - target))
  const columns = side - gap * 2 >= readable ? [onPicture, fromEdge] : [fromEdge]
  const rows = zoomed
    ? [...columns.map(({ left, right }) => ({ top, left, right: Math.min(right, zoomOut.left - gap) })),
        ...columns.map((column) => ({ ...column, top: zoomOut.below }))]
    : columns.map((column) => ({ ...column, top }))

  const place = (row: { top: number; left: number; right: number }, compact: boolean) => {
    const maxWidth = row.right - row.left
    const height = area.height - row.top
    const room = Math.min(maxWidth / readable, height / (2 * target))
    if (!compact && room < 1) return null
    let percent = Math.round(comfortable * Math.max(1, room) * 100)
    while (percent >= 100 && saveActionHeight(words, compact, maxWidth, percent / 100) > height) percent -= 1
    return percent < 100 ? null : { top: row.top, left: row.left, maxWidth, compact, maxTextScale: percent / 100 }
  }
  const full = rows.map((row) => place(row, false)).find((found) => found && found.maxTextScale >= comfortable)
  if (full) return full
  const short = rows.map((row) => place(row, true)).filter((found) => found !== null)
  const best = short.reduce<typeof short[number] | null>((found, next) => found && found.maxTextScale >= next.maxTextScale ? found : next, null)
  // No real layout is this small. Stay inside it, even if Zoom out covers the far end.
  return best ?? { top, left: gap, maxWidth: Math.max(target, area.width - gap * 2), compact: true, maxTextScale: 1 }
}
