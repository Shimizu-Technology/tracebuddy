import { useRef } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { brushSizes } from '../../../practiceStorageModel'
import type { BrushToolId, SavedPracticeSession } from '../../../practiceStorageModel'
import { CanvasButton } from '../../ui/CanvasButton'
import { Icon } from '../../ui/Icon'
import { ArrowUUpLeftIcon, ArrowUUpRightIcon, CheckIcon, DotsThreeIcon, EraserIcon, EyeIcon, EyeSlashIcon, PaintBucketIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

import { brushGlyphs, drawingBrushes } from './brushPresentation'
import { crayons, selectedCrayon } from './crayonShades'
import { brushLabelFor, isStrokeBrush } from './drawingToolsModel'
import type { DrawBrushId, StrokeBrushId } from './drawingToolsModel'
import { guideName } from './guideVisibility'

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

/**
 * Shows or hides the guide. The word stays the same and the icon says which way it is, so the button never changes size
 * or moves. Its text stops growing where it would widen the button and push the other tools out of a 390 pt row.
 */
export function GuideSwitch({ session, disabled, onPress }: { session: SavedPracticeSession; disabled: boolean; onPress: () => void }) {
  const name = guideName(session)
  const hidden = session.guideHidden === true
  return (
    <PressTarget accessibilityLabel={name} accessibilityHint={hidden ? 'Shows it again, just as it was.' : 'Hides it. Your coloring stays.'}
      checked={!hidden} haptic onPress={onPress} disabled={disabled} style={[styles.guide, hidden && styles.guideHidden]}>
      <Icon glyph={hidden ? EyeSlashIcon : EyeIcon} />
      <Text variant="small" numberOfLines={1} maxFontSizeMultiplier={1.15}>{name}</Text>
    </PressTarget>
  )
}

type ToolsProps = {
  session: SavedPracticeSession
  lastBrush: DrawBrushId
  lastStrokeBrush: StrokeBrushId
  fillAvailable: boolean
  canRedo: boolean
  busy: boolean
  compact: boolean
  vertical?: boolean
  onBrushTray: () => void
  onSize: (size: number) => void
  onTool: (id: BrushToolId) => void
  onGuide: () => void
  onUndo: () => void
  onRedo: () => void
  onDone: () => void
}

export function DrawTools({
  session, lastBrush, lastStrokeBrush, fillAvailable, canRedo, busy, compact, vertical,
  onBrushTray, onSize, onTool, onGuide, onUndo, onRedo, onDone,
}: ToolsProps) {
  const currentBrush = drawingBrushes.find(({ id }) => id === lastStrokeBrush) ?? drawingBrushes[0]
  const eraser = session.brushToolId === 'eraser'
  const filling = session.brushToolId === 'fill'
  const drawingBrushActive = isStrokeBrush(session.brushToolId)
  const showHistoryLabel = !compact && !vertical

  return (
    <View style={[styles.tools, compact && styles.compactTools, vertical && styles.verticalTools]}>
      <View style={styles.group}>
        <View style={styles.sizes}>
          {brushSizes.map(({ label, value }, size) => (
            <PressTarget key={value} disabled={busy} onPress={() => onSize(value)}
              accessibilityLabel={`${label} brush size`}
              selected={session.markerWidth === value}
              style={[styles.size, session.markerWidth === value && styles.sizeSelected]}>
              <View style={[styles.dot, { width: theme.crayon.sizeDots[size], height: theme.crayon.sizeDots[size], backgroundColor: session.markerColor }]} />
            </PressTarget>
          ))}
        </View>
        <CanvasButton glyph={brushGlyphs[currentBrush.id]} label={`Brush tools, ${currentBrush.label}`}
          accessibilityHint="Opens brush choices." selected={drawingBrushActive}
          onPress={onBrushTray} disabled={busy} />
      </View>
      <View style={styles.group}>
        {fillAvailable && (
          <CanvasButton glyph={PaintBucketIcon} label="Fill" accessibilityHint="Tap an area to fill it with color."
            onPress={() => onTool('fill')} selected={filling} disabled={busy} />
        )}
        <CanvasButton glyph={EraserIcon} label="Eraser"
          accessibilityHint={eraser ? `Tap again to use ${brushLabelFor(lastBrush)}.` : 'Erase marks.'}
          onPress={() => onTool(eraser ? lastBrush : 'eraser')} selected={eraser} disabled={busy} />
        <GuideSwitch session={session} disabled={busy} onPress={onGuide} />
        <CanvasButton glyph={ArrowUUpLeftIcon} label="Undo" accessibilityHint="Undo last mark."
          showLabel={showHistoryLabel} onPress={onUndo} disabled={busy || session.strokes.length === 0} haptic />
        <CanvasButton glyph={ArrowUUpRightIcon} label="Redo" accessibilityHint="Bring back undone mark."
          showLabel={showHistoryLabel} onPress={onRedo} disabled={busy || !canRedo} haptic />
        <CanvasButton glyph={CheckIcon} label="Done" accessibilityHint="Save and finish drawing."
          showLabel primary onPress={onDone} disabled={busy} style={styles.done} />
      </View>
    </View>
  )
}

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
  compactTools: { flexDirection: 'column', alignItems: 'stretch' },
  verticalTools: { flexDirection: 'column', alignItems: 'center', paddingHorizontal: 0 },
  group: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: theme.space.xs },
  sizes: { flexDirection: 'row', borderRadius: theme.radius.full, backgroundColor: theme.colors.surface },
  size: { width: theme.target.child, height: theme.target.child, borderRadius: theme.radius.full, alignItems: 'center', justifyContent: 'center' },
  sizeSelected: { backgroundColor: theme.pastels.peach },
  dot: { borderRadius: theme.radius.full },
  done: { flexGrow: 1 },
  guide: { width: theme.target.child, height: theme.target.child, borderRadius: theme.radius.full, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.surface },
  guideHidden: { backgroundColor: theme.pastels.peach },
})
