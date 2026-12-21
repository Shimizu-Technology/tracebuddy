import { useRef } from 'react'
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import type { GestureResponderEvent } from 'react-native'

import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Point, Size } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { CornerHandles, CornerMarks, FoundPage, LoupeRim, PageGuide } from './FitOverlay'
import { SideStandIn, UprightStandIn } from './SideFitArt'
import { frameToView, insideFrame, loupe, loupeCenter, loupePicture, viewToFrame } from './sideFitGeometry'
import type { Corners, Rect } from './sideFitGeometry'
import { fittedCorners } from './sideFitModel'
import type { SideFitDraft, SideFitView } from './sideFitModel'
import type { Outline } from './warpSvg'

/** A corner under a finger. `grab` is from the finger to the corner, so picking one up doesn't move it. */
export type Drag = { index: number; grab: Point; at: Point; finger: Point }

type Props = {
  view: Size
  /** The view's top left corner in the window, to place touches. */
  origin: Point
  /** Where the camera picture is and how it looks, or null until it shows. */
  seen: { frame: Rect; optics: SideFitView } | null
  standIn: boolean
  draft: SideFitDraft
  outlines: Outline[][] | null
  flagged: number | null
  drag: Drag | null
  /** The upright page instead of the angled picture: where it lies, and whether it is on screen yet. */
  upright: { page: Rect; showing: boolean } | null
  /** The picture stands still: say so on it, or a child keeps drawing and wonders where the line is. */
  paused: boolean
  /** What the status bar covers at the top of the view, beside the panel. The page and the Paused label stay below it. */
  topInset: number
  /** The sheet the page check found, for the grown-up to check (#117), or null. */
  found?: { corners: Corners; near: Point; far: Point } | null
  /**
   * The native view draws the Fish itself (#119), in each frame's own pass: nothing here may draw one over the moving
   * picture. `guideShown` says whether it is on the page now, for VoiceOver.
   */
  nativeGuide?: boolean
  guideShown?: boolean
  onDrag: (drag: Drag | null) => void
  onCorner: (index: number, point: Point) => void
  children: ReactNode
  /**
   * Shown over the whole picture instead of anything the fit placed on it (#118): no Fish, corners, found page or loupe,
   * and nothing to touch. The camera underneath stays mounted.
   */
  cover?: ReactNode
}

/** The live picture with the corners, the loupe and the Fish on it. All of them share one `frame`. */
export function FitCamera({
  view, origin, seen, standIn, draft, outlines, flagged, drag, upright, paused, topInset, found = null, nativeGuide = false, guideShown = false, onDrag, onCorner, children, cover,
}: Props) {
  const marking = draft.step === 'mark' || draft.step === 'confirm'
  // Corners are marked in the camera's own picture, so they are moved only there.
  const editable = Boolean(seen) && !upright && marking && (draft.corners.length === 0 || draft.turn === seen?.optics.turn)
  // The touch that holds the corner. Set by the touch itself, so a second finger can't take over mid-drag.
  const held = useRef<{ id: string; index: number; grab: Point } | null>(null)

  // No Fish while a corner moves: the native loupe lies under everything drawn here, and the Fish would cover it. Only a
  // fit being checked or traced shows it: on the page check, corners kept from an earlier fit must not draw over the
  // sheet being found.
  const fitted = seen && !drag && (draft.step === 'confirm' || draft.step === 'trace') ? fittedCorners(draft, seen.optics) : null
  const center = drag && loupeCenter(drag.finger, view)

  function finger({ nativeEvent }: GestureResponderEvent): Point | null {
    const touches = [...(nativeEvent.touches ?? []), ...(nativeEvent.changedTouches ?? [])]
    const touch = touches.find(({ identifier }) => String(identifier) === held.current?.id) ?? (touches.length === 0 ? nativeEvent : null)
    return touch && { x: touch.pageX - origin.x, y: touch.pageY - origin.y }
  }

  function grant({ nativeEvent }: GestureResponderEvent) {
    if (!seen) return
    const at = { x: nativeEvent.pageX - origin.x, y: nativeEvent.pageY - origin.y }
    const near = draft.corners
      .map((corner, index) => ({ index, point: frameToView(corner, seen.frame) }))
      .map((corner) => ({ ...corner, distance: Math.hypot(corner.point.x - at.x, corner.point.y - at.y) }))
      .filter(({ distance }) => distance <= theme.target.child / 2)
      .sort((a, b) => a.distance - b.distance)[0]
    if (!near && (draft.corners.length === 4 || draft.step !== 'mark')) return
    const index = near ? near.index : draft.corners.length
    const grab = near ? { x: near.point.x - at.x, y: near.point.y - at.y } : { x: 0, y: 0 }
    held.current = { id: String(nativeEvent.identifier), index, grab }
    onDrag({ index, grab, finger: at, at: { x: at.x + grab.x, y: at.y + grab.y } })
  }

  function move(event: GestureResponderEvent) {
    const at = held.current && drag && finger(event)
    if (!held.current || !at) return
    const { index, grab } = held.current
    onDrag({ index, grab, finger: at, at: { x: at.x + grab.x, y: at.y + grab.y } })
  }

  function release(event: GestureResponderEvent) {
    const hold = held.current
    const at = finger(event)
    held.current = null
    // The camera stopped, or the fit was thrown away, while the finger was down: that corner never lands.
    if (!hold || !drag || !seen) return onDrag(null)
    const last = at ?? drag.finger
    onDrag(null)
    onCorner(hold.index, viewToFrame({ x: last.x + hold.grab.x, y: last.y + hold.grab.y }, seen.frame))
  }

  if (cover) {
    return (
      <View style={[styles.region, view]}>
        {children}
        {cover}
      </View>
    )
  }

  return (
    <View style={[styles.region, view]}>
      {children}
      {standIn && seen && !upright ? <SideStandIn view={view} frame={seen.frame} hand={draft.hand} /> : null}
      {standIn && seen && upright && fitted ? <UprightStandIn aspect={seen.optics.aspect} page={upright.page} corners={fitted} hand={draft.hand} /> : null}
      {seen && fitted && outlines && !nativeGuide && (!upright || upright.showing) ? (
        <PageGuide view={view} frame={seen.frame} upright={upright?.page ?? null} corners={fitted} size={draft.size} orientation={draft.orientation} outlines={outlines} fade={draft.fade} />
      ) : null}
      {nativeGuide && guideShown ? <View accessible accessibilityRole="image" accessibilityLabel="Fish lines on the paper" pointerEvents="none" style={StyleSheet.absoluteFill} /> : null}
      {seen && found && draft.step === 'find' ? <FoundPage view={view} frame={seen.frame} {...found} /> : null}
      {paused ? <View pointerEvents="none" style={[styles.paused, { top: theme.space.md + topInset }]}><Text style={styles.pausedText}>Paused</Text></View> : null}
      {seen && editable ? (
        <CornerMarks view={view} frame={seen.frame} corners={draft.corners} flagged={flagged} dragging={drag && center ? { index: drag.index, loupe: center } : null} />
      ) : null}
      {standIn && seen && drag && center ? (
        <View pointerEvents="none" style={[styles.loupe, { left: center.x - loupe.radius, top: center.y - loupe.radius }]}>
          <SideStandIn view={{ width: loupe.radius * 2, height: loupe.radius * 2 }} frame={loupePicture(drag.at, seen.frame)} hand={draft.hand} />
        </View>
      ) : null}
      {center ? <LoupeRim center={center} /> : null}
      {editable ? (
        <View
          collapsable={false}
          style={StyleSheet.absoluteFill}
          onStartShouldSetResponder={() => held.current === null}
          onResponderTerminationRequest={() => false}
          onResponderGrant={grant}
          onResponderMove={move}
          onResponderRelease={release}
          onResponderTerminate={() => {
            held.current = null
            onDrag(null)
          }}
        />
      ) : null}
      {seen && editable ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <CornerHandles frame={seen.frame} corners={draft.corners} onMove={(index, point) => { if (insideFrame(point)) onCorner(index, point) }} />
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  region: { overflow: 'hidden', backgroundColor: paperTheme.colors.backdrop },
  paused: { position: 'absolute', alignSelf: 'center', paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm, borderRadius: theme.radius.full, backgroundColor: theme.pastels.butter },
  pausedText: { fontFamily: theme.fontFamily[800] },
  loupe: { position: 'absolute', width: loupe.radius * 2, height: loupe.radius * 2, borderRadius: loupe.radius, overflow: 'hidden', backgroundColor: paperTheme.colors.backdrop },
})
