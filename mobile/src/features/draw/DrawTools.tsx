import { useRef } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native'
import { brushSizes } from '../../../practiceStorageModel'
import type { BrushToolId, SavedPracticeSession } from '../../../practiceStorageModel'
import { Icon } from '../../ui/Icon'
import { ArrowUUpLeftIcon, ArrowUUpRightIcon, CheckIcon, DotsThreeIcon, EraserIcon, PaintBucketIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { theme } from '../../ui/theme'

import { BrushSizes, SizeDot } from './BrushSizes'
import { brushGlyphs, drawingBrushes } from './brushPresentation'
import { crayons, selectedCrayon } from './crayonShades'
import { brushLabelFor, isStrokeBrush } from './drawingToolsModel'
import type { DrawBrushId, StrokeBrushId } from './drawingToolsModel'
import { GuideSwitch } from './GuideSwitch'
import { ToolButton } from './ToolButton'

export function ColorRail({ selected, choices, vertical, disabled, erasing, onPick, onShades }: {
  selected: string
  choices: Record<number, string>
  vertical?: boolean
  disabled: boolean
  erasing: boolean
  onPick: (color: string, index: number) => void
  onShades: (index: number, x: number) => void
}) {
  const active = selectedCrayon(selected)
  return (
    <ScrollView horizontal={!vertical} showsHorizontalScrollIndicator={!vertical} showsVerticalScrollIndicator={false}
      style={vertical ? styles.railVertical : styles.railHorizontal}
      contentContainerStyle={vertical ? styles.colorsVertical : styles.colorsHorizontal}>
      {crayons.map((crayon, index) => (
        <Crayon key={crayon.name} crayon={crayon} disabled={disabled} active={active === index}
          value={active === index ? selected : choices[index] ?? crayon.value}
          shadesOnTap={active === index && !erasing}
          onPick={(color) => onPick(color, index)} onShades={(x) => onShades(index, x)} />
      ))}
    </ScrollView>
  )
}

function Crayon({ crayon, value, active, disabled, shadesOnTap, onPick, onShades }: {
  crayon: (typeof crayons)[number]
  value: string
  active: boolean
  disabled: boolean
  shadesOnTap: boolean
  onPick: (color: string) => void
  onShades: (x: number) => void
}) {
  const anchor = useRef<View>(null)
  const shade = crayon.shades.find((candidate) => candidate.value.toUpperCase() === value.toUpperCase())
  const showShades = () => anchor.current?.measureInWindow((x, _y, width) => onShades(x + width / 2))
  return (
    <View ref={anchor} collapsable={false}>
      <PressTarget accessibilityLabel={shade?.name ?? crayon.name} selected={active}
        accessibilityHint={shadesOnTap ? 'Opens more shades.' : 'Pick this color. Hold for more shades.'}
        onPress={() => shadesOnTap ? showShades() : onPick(value)} onLongPress={showShades} disabled={disabled} style={styles.crayonHit}>
        <View style={[styles.crayon, active && styles.raisedCrayon]}>
          <View style={[styles.crayonCap, { backgroundColor: value }]} />
          <View style={[styles.crayonBody, { backgroundColor: value }]} />
          {shadesOnTap && <View style={styles.shadesHint}><Icon glyph={DotsThreeIcon} size={theme.space.lg} /></View>}
        </View>
      </PressTarget>
    </View>
  )
}

type ToolsProps = {
  session: SavedPracticeSession
  lastBrush: DrawBrushId
  lastStrokeBrush: StrokeBrushId
  fillAvailable: boolean
  canRedo: boolean
  busy: boolean
  /** Done is currently saving the drawing to My drawings. */
  finishing?: boolean
  /** A phone: each row fills the width. Held upright, the four sizes open from one Size tool. */
  compact: boolean
  /** A column beside the picture. */
  vertical?: boolean
  onBrushTray: () => void
  onSizeTray: () => void
  onSize: (size: number) => void
  onTool: (id: BrushToolId) => void
  /** Left out when the page has no guide to hide, such as a blank page. */
  onGuide?: () => void
  onUndo: () => void
  onRedo: () => void
  onDone: () => void
}

/**
 * What you draw with, then what you do next. Every button is as wide as its row allows and at least 64 pt, and its word
 * never widens it, so tools keep their places at any text size. Done is the main action, so it is wider than its neighbors.
 * Upright phones get two rows of at most five.
 */
export function DrawTools({
  session, lastBrush, lastStrokeBrush, fillAvailable, canRedo, busy, finishing = false, compact, vertical,
  onBrushTray, onSizeTray, onSize, onTool, onGuide, onUndo, onRedo, onDone,
}: ToolsProps) {
  const currentBrush = drawingBrushes.find(({ id }) => id === lastStrokeBrush) ?? drawingBrushes[0]
  const eraser = session.brushToolId === 'eraser'
  const filling = session.brushToolId === 'fill'
  const drawingBrushActive = isStrokeBrush(session.brushToolId)
  const sizeTray = compact && !vertical
  const size = brushSizes.findIndex(({ value }) => value === session.markerWidth)
  const cell = !compact && !vertical && styles.tabletCell

  return (
    <View style={[styles.tools, sizeTray && styles.stackedTools, vertical && styles.verticalTools]}>
      {!sizeTray && <BrushSizes session={session} disabled={busy} onSize={onSize} />}
      <View style={styles.group}>
        {sizeTray && (
          <ToolButton label="Size" accessibilityLabel={size < 0 ? 'Size' : `Size, ${brushSizes[size].label}`} accessibilityHint="Opens brush sizes."
            onPress={onSizeTray} disabled={busy}>
            <SizeDot color={session.markerColor} diameter={Math.min(theme.icon.size, theme.crayon.sizeDots[size] ?? theme.icon.size)} />
          </ToolButton>
        )}
        <ToolButton glyph={brushGlyphs[currentBrush.id]} label="Brush" accessibilityLabel={`Brush tools, ${currentBrush.label}`}
          accessibilityHint="Opens brush choices." selected={drawingBrushActive}
          onPress={onBrushTray} disabled={busy} style={cell} />
        {fillAvailable && (
          <ToolButton glyph={PaintBucketIcon} label="Fill" accessibilityHint="Tap an area to fill it with color."
            onPress={() => onTool('fill')} selected={filling} disabled={busy} style={cell} />
        )}
        <ToolButton glyph={EraserIcon} label="Eraser"
          accessibilityHint={eraser ? `Tap again to use ${brushLabelFor(lastBrush)}.` : 'Erase marks.'}
          onPress={() => onTool(eraser ? lastBrush : 'eraser')} selected={eraser} disabled={busy} style={cell} />
        {onGuide && <GuideSwitch session={session} disabled={busy} onPress={onGuide} style={cell} />}
      </View>
      <View style={styles.group}>
        <ToolButton glyph={ArrowUUpLeftIcon} label="Undo" accessibilityHint="Undo last mark." maxTextScale={actionTextScale}
          onPress={onUndo} disabled={busy || session.strokes.length === 0} haptic style={cell} />
        <ToolButton glyph={ArrowUUpRightIcon} label="Redo" accessibilityHint="Bring back undone mark." maxTextScale={actionTextScale}
          onPress={onRedo} disabled={busy || !canRedo} haptic style={cell} />
        <ToolButton
          glyph={finishing ? undefined : CheckIcon}
          label={finishing ? 'Saving…' : 'Done'}
          accessibilityLabel={finishing ? 'Saving drawing' : 'Done'}
          accessibilityHint={finishing ? 'Saving your drawing to My drawings.' : 'Save and finish drawing.'}
          maxTextScale={actionTextScale}
          primary
          onPress={onDone}
          disabled={busy || finishing}
          style={[cell, styles.done]}
        >
          {finishing ? <ActivityIndicator size="small" color={theme.colors.ink} /> : undefined}
        </ToolButton>
      </View>
    </View>
  )
}

/** Three short words share a row, so they have room to grow further than the five above. */
const actionTextScale = 2

const styles = StyleSheet.create({
  railHorizontal: { flexGrow: 0 },
  railVertical: { flexGrow: 0, height: '100%' },
  colorsHorizontal: { paddingRight: theme.space.lg },
  colorsVertical: { alignItems: 'center' },
  crayonHit: { width: theme.target.child, height: theme.target.child, alignItems: 'center', justifyContent: 'flex-end' },
  crayon: { paddingVertical: theme.space.xs, borderWidth: theme.border.emphasis, borderColor: 'transparent', borderRadius: theme.space.md, alignItems: 'center', width: theme.crayon.bodyWidth },
  raisedCrayon: { borderColor: theme.colors.ink, transform: [{ translateY: -theme.space.xs }] },
  shadesHint: { position: 'absolute', top: -theme.space.xs, right: 0, borderRadius: theme.radius.full, backgroundColor: theme.colors.surface },
  crayonCap: { borderTopLeftRadius: theme.space.sm, borderTopRightRadius: theme.space.sm, width: theme.crayon.capWidth, height: theme.space.md, opacity: 0.85, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.crayon.shading },
  crayonBody: { width: '100%', height: theme.crayon.bodyHeight, borderRadius: theme.space.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.crayon.shading, borderBottomWidth: theme.space.xs, borderBottomColor: theme.crayon.shading },
  tools: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: theme.space.xs, paddingHorizontal: theme.space.sm },
  stackedTools: { flexDirection: 'column', flexWrap: 'nowrap' },
  verticalTools: { flexDirection: 'column', flexWrap: 'nowrap', paddingLeft: 0 },
  group: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: theme.space.xs },
  /** Narrow enough that every tool and Done share one row on an 800 pt wide tablet. */
  tabletCell: { flexGrow: 0, flexBasis: theme.target.child + theme.space.xs },
  done: { flexBasis: theme.target.child + theme.space.xl },
})
