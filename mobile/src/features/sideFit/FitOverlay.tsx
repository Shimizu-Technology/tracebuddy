import { useMemo } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import Svg, { Circle, G, Line, Path, Polygon, Rect as SvgRect, Text as SvgText } from 'react-native-svg'

import { theme } from '../../ui/theme'
import { fitArt } from '../paper/paperModel'
import type { PageOrientation, Point, Size } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { cornerNames } from './sideFitCopy'
import { foundPill, foundPillAt, frameToView, loupe, pageSize, pageTransform, project } from './sideFitGeometry'
import type { Corners, PaperSize, Rect } from './sideFitGeometry'
import { pageToUpright } from './uprightGeometry'
import { outlinePaths } from './warpSvg'
import type { Outline } from './warpSvg'

const ring = 15
const badge = 12
const badgeGap = 30

/**
 * The Fish on the paper: the same centred square On paper uses, laid on the page through the fitted corners, or flat
 * on the page itself when that is shown `upright`. Both start from the same millimetres on the paper.
 */
export function PageGuide({ view, frame, upright, corners, size, orientation, outlines, fade }: {
  view: Size
  frame: Rect
  /** Where the upright page lies, or null for the angled picture. */
  upright: Rect | null
  corners: Corners
  size: PaperSize
  orientation: PageOrientation
  outlines: Outline[][]
  fade: number
}) {
  const paths = useMemo(() => {
    const page = pageSize(size, orientation)
    const transform = pageTransform(corners, page)
    if (!transform) return []
    const art = fitArt(page)
    return outlinePaths(outlines, ({ x, y }) => {
      const onPage = { x: (page.width - art.width) / 2 + x * art.width, y: (page.height - art.height) / 2 + y * art.height }
      return upright ? pageToUpright(onPage, page, upright) : frameToView(project(transform, onPage), frame)
    })
  }, [corners, frame, orientation, outlines, size, upright])
  return (
    <View accessible accessibilityRole="image" accessibilityLabel="Fish lines on the paper" pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width={view.width} height={view.height} opacity={fade}>
        {paths.map((d, index) => <Path key={index} d={d} fill={theme.colors.ink} />)}
      </Svg>
    </View>
  )
}

type Props = {
  view: Size
  frame: Rect
  corners: readonly Point[]
  /** The corner a message is about. */
  flagged: number | null
  /** The corner under the finger, and the loupe's centre: whatever would cover the loupe is left out meanwhile. */
  dragging: { index: number; loupe: Point } | null
}

/** The marked corners, drawn over the camera picture: hollow rings, so the paper's own corner stays in sight. */
export function CornerMarks({ view, frame, corners, flagged, dragging }: Props) {
  const points = corners.map((corner) => frameToView(corner, frame))
  const middle = {
    x: points.reduce((sum, { x }) => sum + x, 0) / Math.max(1, points.length),
    y: points.reduce((sum, { y }) => sum + y, 0) / Math.max(1, points.length),
  }
  const covered = (point: Point) => dragging && Math.hypot(point.x - dragging.loupe.x, point.y - dragging.loupe.y) < loupe.radius + ring + badgeGap
  return (
    <Svg pointerEvents="none" width={view.width} height={view.height} style={StyleSheet.absoluteFill}
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {points.length > 1 && !dragging ? (
        points.length === 4
          ? <Polygon points={points.map(({ x, y }) => `${x},${y}`).join(' ')} fill="none" {...edge} />
          : points.slice(1).map((point, index) => <Line key={index} x1={points[index].x} y1={points[index].y} x2={point.x} y2={point.y} {...edge} />)
      ) : null}
      {points.map((point, index) => {
        if (index === dragging?.index || covered(point)) return null
        // The number sits outside the sheet where there is room, and never off the view.
        const away = Math.hypot(point.x - middle.x, point.y - middle.y)
        const turn = away > 1 ? { x: (point.x - middle.x) / away, y: (point.y - middle.y) / away } : { x: 0, y: -1 }
        const keep = (value: number, extent: number) => Math.min(Math.max(value, badge + 2), extent - badge - 2)
        let label = { x: keep(point.x + turn.x * badgeGap, view.width), y: keep(point.y + turn.y * badgeGap, view.height) }
        if (Math.hypot(label.x - point.x, label.y - point.y) < ring + badge) label = { x: label.x, y: keep(point.y - badgeGap, view.height) }
        return (
          <G key={index}>
            <Circle cx={point.x} cy={point.y} r={ring} fill="none" stroke={theme.colors.surface} strokeWidth={6} />
            <Circle cx={point.x} cy={point.y} r={ring} fill="none" stroke={index === flagged ? theme.colors.ink : theme.colors.coral} strokeWidth={3} />
            <Circle cx={label.x} cy={label.y} r={badge} fill={index === flagged ? theme.colors.coral : theme.colors.surface} stroke={theme.colors.ink} strokeWidth={2} />
            <SvgText x={label.x} y={label.y + 5} fontSize={14} fontFamily={theme.fontFamily[800]} fill={theme.colors.ink} textAnchor="middle">{index + 1}</SvgText>
          </G>
        )
      })}
    </Svg>
  )
}

const edge = { stroke: theme.colors.coral, strokeWidth: 2, strokeDasharray: '8 6' }

/**
 * The sheet the page check found (#117), for the grown-up to check against the real paper: its outline, and a Near
 * and a Far dot a little in from the page's near and far edges.
 */
export function FoundPage({ view, frame, corners, near, far }: { view: Size; frame: Rect; corners: Corners; near: Point; far: Point }) {
  const points = corners.map((corner) => frameToView(corner, frame))
  const dots = [{ label: 'Far', at: frameToView(far, frame) }, { label: 'Near', at: frameToView(near, frame) }]
    .map((dot) => ({ ...dot, pill: foundPillAt(dot.at, view) }))
  return (
    <View accessible accessibilityRole="image" accessibilityLabel="The page the app found, with a Near dot and a Far dot" pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width={view.width} height={view.height}>
        <Polygon points={points.map(({ x, y }) => `${x},${y}`).join(' ')} fill="none" stroke={theme.colors.surface} strokeWidth={6} />
        <Polygon points={points.map(({ x, y }) => `${x},${y}`).join(' ')} fill="none" stroke={theme.colors.coral} strokeWidth={3} />
        {dots.map(({ label, at, pill }) => (
          <G key={label}>
            <Circle cx={at.x} cy={at.y} r={7} fill={theme.colors.coral} stroke={theme.colors.surface} strokeWidth={3} />
            <SvgRect x={pill.x} y={pill.y} width={foundPill.width} height={foundPill.height} rx={foundPill.height / 2} fill={theme.colors.surface} stroke={theme.colors.ink} strokeWidth={2} />
            <SvgText x={pill.x + foundPill.width / 2} y={pill.y + foundPill.height / 2 + 5} fontSize={14} fontFamily={theme.fontFamily[800]} fill={theme.colors.ink} textAnchor="middle">{label}</SvgText>
          </G>
        ))}
      </Svg>
    </View>
  )
}

/** The loupe's rim and cross hairs. The enlarged picture under it comes from the native camera or the stand-in. */
export function LoupeRim({ center }: { center: Point }) {
  const { radius } = loupe
  const size = (radius + 4) * 2
  const mid = size / 2
  return (
    <Svg pointerEvents="none" width={size} height={size} style={[styles.loupe, { left: center.x - mid, top: center.y - mid }]}
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Circle cx={mid} cy={mid} r={radius} fill="none" stroke={theme.colors.surface} strokeWidth={6} />
      <Circle cx={mid} cy={mid} r={radius} fill="none" stroke={theme.colors.ink} strokeWidth={2} />
      {[[0, 1], [0, -1], [1, 0], [-1, 0]].map(([x, y]) => (
        <Line key={`${x}${y}`} x1={mid + x * 5} y1={mid + y * 5} x2={mid + x * 28} y2={mid + y * 28} stroke={theme.colors.coral} strokeWidth={2} />
      ))}
    </Svg>
  )
}

const nudges = [
  { name: 'left', label: 'Move left', key: 'ArrowLeft', x: -1, y: 0 },
  { name: 'right', label: 'Move right', key: 'ArrowRight', x: 1, y: 0 },
  { name: 'up', label: 'Move up', key: 'ArrowUp', x: 0, y: -1 },
  { name: 'down', label: 'Move down', key: 'ArrowDown', x: 0, y: 1 },
] as const
const nudgePoints = 4

type KeyEvent = { nativeEvent: { key?: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }; preventDefault: () => void }

/**
 * Each corner by name, for VoiceOver and the keyboard: small moves in the actions rotor, and in the browser a tab
 * stop that the arrow keys move. Touches go past it.
 */
export function CornerHandles({ frame, corners, onMove }: { frame: Rect; corners: readonly Point[]; onMove: (index: number, point: Point) => void }) {
  const web = Platform.OS === 'web'
  return corners.map((corner, index) => {
    const { x, y } = frameToView(corner, frame)
    const move = (nudge: typeof nudges[number]) =>
      onMove(index, { x: corner.x + (nudge.x * nudgePoints) / frame.width, y: corner.y + (nudge.y * nudgePoints) / frame.height })
    // The browser has no rotor. Its own props, so the native view gets none of them.
    const keyboard = web ? {
      focusable: true,
      onKeyDown: (event: KeyEvent) => {
        const { key: pressed, altKey, ctrlKey, metaKey } = event.nativeEvent
        // Cmd, Ctrl or Alt with an arrow is the browser's own (Back, Forward, a word or line at a time).
        if (altKey || ctrlKey || metaKey) return
        const nudge = nudges.find(({ key }) => key === pressed)
        if (!nudge) return
        event.preventDefault()
        move(nudge)
      },
    } : {}
    return (
      <View
        key={index}
        accessible
        accessibilityLabel={`Corner ${index + 1}, ${cornerNames[index]}`}
        accessibilityHint={web ? 'Use the arrow keys to move it a little.' : 'Use the actions rotor to move it a little.'}
        accessibilityActions={nudges.map(({ name, label }) => ({ name, label }))}
        onAccessibilityAction={({ nativeEvent }) => {
          const nudge = nudges.find(({ name }) => name === nativeEvent.actionName)
          if (nudge) move(nudge)
        }}
        {...keyboard}
        style={[styles.handle, { left: x - theme.target.child / 2, top: y - theme.target.child / 2 }]}
      />
    )
  })
}

const styles = StyleSheet.create({
  loupe: { position: 'absolute' },
  handle: { position: 'absolute', width: theme.target.child, height: theme.target.child, borderRadius: paperTheme.size.frame.radius },
})
