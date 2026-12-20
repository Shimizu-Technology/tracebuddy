import { StyleSheet } from 'react-native'
import Svg, { Circle, Defs, G, Path, Polygon, RadialGradient, Rect, Stop, Text as SvgText } from 'react-native-svg'

import { theme } from '../../ui/theme'
import type { Size } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { frameToView, invert, project } from './sideFitGeometry'
import type { Corners, Rect as Box } from './sideFitGeometry'
import { cornerMap, cornerMapPoints, recommendedPose, seeSheet } from './sideFitPose'
import type { Hand } from './sideFitPose'
import { unitToFrame } from './uprightGeometry'

const line = { stroke: theme.colors.ink, strokeWidth: 3.2, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' } as const
const hidden = { accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' } as const

/** The sheet, flat and taped at its corners. */
export function SheetArt({ width }: { width: number }) {
  return (
    <Svg width={width} height={width * 0.7} viewBox="0 0 200 140" {...hidden}>
      <Path {...line} d="M8 112h184" stroke={theme.colors.hairline} />
      <Path {...line} d="M62 24h76l22 92H40z" fill={theme.colors.surface} />
      {['M54 32l14-14', 'M132 18l14 14', 'M152 124l14-14', 'M34 110l14 14'].map((d) => (
        <Path key={d} d={d} stroke={theme.colors.coral} strokeWidth={9} strokeLinecap="round" />
      ))}
    </Svg>
  )
}

/** From above: the child's drawing hand on one side, the phone by the near corner on the other. */
export function StandArt({ width, hand }: { width: number; hand: Hand }) {
  return (
    <Svg width={width} height={width * 0.78} viewBox="0 0 200 156" {...hidden}>
      <G transform={hand === 'left' ? 'translate(200,0) scale(-1,1)' : undefined}>
        <Rect {...line} x={66} y={8} width={76} height={98} rx={3} fill={theme.colors.surface} />
        {/* What the camera sees, from the phone to the page. */}
        <Path d="M46 112L66 8h76v98z" fill={theme.pastels.sky} opacity={0.55} />
        {/* The drawing hand. */}
        <Path {...line} d="M108 60l22 26" stroke={theme.colors.coral} />
        <Path {...line} d="M124 84c8-8 20-4 24 4l34 40" fill="none" strokeWidth={12} stroke={theme.pastels.peach} />
        <Path {...line} d="M124 84c8-8 20-4 24 4l34 40" />
        {/* The phone on its stand. */}
        <G transform="rotate(-32 40 118)">
          <Rect {...line} x={20} y={110} width={42} height={14} rx={5} fill={theme.pastels.butter} />
          <Path {...line} d="M41 124v10M30 136h22" />
        </G>
        {/* The child. */}
        <Circle {...line} cx={112} cy={138} r={13} fill={theme.pastels.peach} />
        <Path {...line} strokeWidth={2} d="M107 141q5 5 10 0" />
      </G>
    </Svg>
  )
}

export function CameraArt({ width }: { width: number }) {
  return (
    <Svg width={width} height={width * 0.7} viewBox="0 0 200 140" {...hidden}>
      <Rect {...line} x={66} y={8} width={68} height={124} rx={12} fill={theme.pastels.sky} />
      <Path {...line} d="M84 50l28-10 12 36-30 14z" fill={theme.colors.surface} />
      <Circle {...line} cx={100} cy={116} r={6} fill={theme.colors.surface} />
    </Svg>
  )
}

/**
 * The page as the camera sees it from the recommended spot, with the corner to mark next filled in. The corners
 * are named from the child's seat, and from the side they look turned: the picture shows which is which.
 */
export function CornerMap({ width, hand, next }: { width: number; hand: Hand; next: number }) {
  const { corners, child } = cornerMapPoints(hand)
  return (
    <Svg width={width} height={width} viewBox={`0 0 ${cornerMap.size} ${cornerMap.size}`} {...hidden}>
      <Polygon {...line} points={corners.map(({ x, y }) => `${x},${y}`).join(' ')} fill={theme.colors.surface} />
      <Circle {...line} cx={child.x} cy={child.y} r={cornerMap.child} fill={theme.pastels.peach} />
      <Path {...line} strokeWidth={2} d={`M${child.x - 4} ${child.y + 2}q4 4 8 0`} />
      {corners.map(({ x, y }, index) => (
        <G key={index}>
          <Circle cx={x} cy={y} r={cornerMap.badge} fill={index === next ? theme.colors.coral : index < next ? theme.pastels.mint : theme.colors.surface}
            stroke={theme.colors.ink} strokeWidth={2.5} />
          <SvgText x={x} y={y + 5.5} fontSize={16} fontFamily={theme.fontFamily[800]} fill={theme.colors.ink} textAnchor="middle">{index + 1}</SvgText>
        </G>
      ))}
    </Svg>
  )
}

function standInSheet(aspect: number, hand: Hand) {
  // Held sideways, the picture is shorter: from the recommended height it would cut off the near corner.
  return seeSheet('letter', 'portrait', { ...recommendedPose(hand, 'phone', aspect), ...(aspect > 1 && { heightMm: 360 }) })
}

/**
 * The stand-in's sheet, taken through the marked corners as the native view takes the camera's: corners that miss the
 * sheet show table beside it here too. A drawing, never a camera picture.
 */
export function UprightStandIn({ aspect, page, corners, hand }: { aspect: number; page: Box; corners: Corners; hand: Hand }) {
  const toFrame = unitToFrame(corners)
  const toUnit = toFrame && invert(toFrame)
  if (!toUnit) return null
  const sheet = standInSheet(aspect, hand).map((corner) => project(toUnit, corner))
  return (
    <Svg width={page.width} height={page.height} style={{ position: 'absolute', left: page.x, top: page.y }} {...hidden}>
      <Rect width={page.width} height={page.height} fill={paperTheme.colors.table.center} />
      <Polygon points={sheet.map(({ x, y }) => `${x * page.width},${y * page.height}`).join(' ')} fill={paperTheme.colors.paper} />
    </Svg>
  )
}

/** Where there is no camera (the Simulator): a table and a sheet of Letter paper from the recommended spot. */
export function SideStandIn({ view, frame, hand }: { view: Size; frame: Box; hand: Hand }) {
  const { table } = paperTheme.colors
  const corners = standInSheet(frame.width / frame.height, hand).map((corner) => frameToView(corner, frame))
  return (
    <Svg width={view.width} height={view.height} style={StyleSheet.absoluteFill} {...hidden}>
      <Defs>
        <RadialGradient id="sideTable" cx="50%" cy="40%" rx="70%" ry="60%">
          <Stop offset="0" stopColor={table.center} />
          <Stop offset="1" stopColor={table.edge} />
        </RadialGradient>
      </Defs>
      <Rect {...frame} fill="url(#sideTable)" />
      <Polygon points={corners.map(({ x, y }) => `${x},${y}`).join(' ')} fill={paperTheme.colors.paper} />
    </Svg>
  )
}
