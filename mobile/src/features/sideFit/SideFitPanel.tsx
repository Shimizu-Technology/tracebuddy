import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'

import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { Icon } from '../../ui/Icon'
import { CaretLeftIcon, HandPalmIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { fadePercent } from '../paper/paperModel'
import type { PageView } from './sideFitModel'
import { useSpoken } from './useSpoken'

type Props = {
  title: string
  /** None while the controls are protected (#118): nothing on the panel leaves or goes back. */
  onBack?: () => void
  /** Said when the panel appears, if not the title. */
  spoken?: string
  children: ReactNode
  /** Stays in reach under the scrolling part, except at the largest text sizes, where it scrolls along. */
  footer?: ReactNode
  largeText: boolean
  /** At the largest text sizes, put the footer's actions right under the title: for Pause, which can't wait for a scroll. */
  actionsFirst?: boolean
  padding: { right: number; bottom: number; top: number; left: number }
}

export function Panel({ title, onBack, spoken, children, footer, largeText, actionsFirst = false, padding }: Props) {
  useSpoken(spoken ?? title)
  // In the scrolling part the content's own padding is enough; under it, the footer has its own.
  const actions = footer ? <View style={[styles.footer, largeText ? null : styles.footerUnder]}>{footer}</View> : null
  return (
    <View style={[styles.panel, { paddingRight: padding.right, paddingBottom: padding.bottom, paddingTop: padding.top, paddingLeft: padding.left }]}>
      <ScrollView contentContainerStyle={styles.content} alwaysBounceVertical={false}>
        <View style={styles.heading}>
          {onBack ? <CanvasButton glyph={CaretLeftIcon} label="Back" onPress={onBack} style={styles.back} /> : null}
          <Text variant="heading" accessibilityRole="header" style={styles.title}>{title}</Text>
        </View>
        {largeText && actionsFirst ? actions : null}
        {children}
        {largeText && !actionsFirst ? actions : null}
      </ScrollView>
      {largeText ? null : actions}
    </View>
  )
}

export function Choice<T extends string>({ label, value, options, onChange }: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <View style={styles.choices}>
        {options.map((option) => (
          <PressTarget key={option.value} accessibilityLabel={`${label}, ${option.label}`} selected={option.value === value}
            onPress={() => { if (option.value !== value) onChange(option.value) }}
            style={[styles.choice, option.value === value && styles.chosen]}>
            <Text style={styles.center}>{option.label}</Text>
          </PressTarget>
        ))}
      </View>
    </View>
  )
}

export function FadeRow({ fade, onStep }: { fade: number; onStep: (direction: 1 | -1) => void }) {
  const percent = fadePercent(fade)
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel} accessibilityLabel={`Fish lines, ${percent} percent`}>Lines {percent}%</Text>
      <View style={styles.choices}>
        <PressTarget accessibilityLabel="Fainter lines" onPress={() => onStep(-1)} style={styles.choice}><Text style={styles.center}>Fainter</Text></PressTarget>
        <PressTarget accessibilityLabel="Stronger lines" onPress={() => onStep(1)} style={styles.choice}><Text style={styles.center}>Stronger</Text></PressTarget>
      </View>
    </View>
  )
}

/** Angled or Upright. The chosen one is read out as selected. */
export function ViewChoice({ view, onChange }: { view: PageView; onChange: (view: PageView) => void }) {
  return (
    <>
      <Choice label="View" value={view} onChange={onChange}
        options={[{ value: 'angled', label: 'Angled' }, { value: 'upright', label: 'Upright' }]} />
      {view === 'upright' ? <Text>Watch the pencil’s tip. A raised hand looks stretched in this view.</Text> : null}
    </>
  )
}

/** Something to fix, with the next thing to do. */
export function Notice({ title, line }: { title: string; line: string }) {
  useSpoken(`${title}. ${line}`)
  return (
    <View style={styles.notice}>
      <Text style={styles.bold}>{title}</Text>
      <Text>{line}</Text>
    </View>
  )
}

/**
 * What holds the Fish in place is nobody moving anything. A raised hand, never a lock (the controls are not
 * locked) or a pin (that is Stick to paper), and never words that say the Fish follows the page.
 */
export function HoldStill() {
  return (
    <View style={styles.still}>
      <Icon glyph={HandPalmIcon} />
      <Text style={styles.stillText}>The Fish stays where you put it on the screen. If the paper or the phone moves, tap Refit. If you can’t see the pencil’s tip, tap Pause.</Text>
    </View>
  )
}

/** One thing the grown-up checks (#117): a switch that says whether it is ticked, at an adult's size. */
export function Tick({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <PressTarget accessibilityLabel={label} checked={checked} onPress={() => onChange(!checked)} style={[styles.tick, checked && styles.chosen]}>
      <View style={[styles.box, checked && styles.boxTicked]}>{checked ? <Text style={styles.bold}>✓</Text> : null}</View>
      <Text style={styles.tickText}>{label}</Text>
    </PressTarget>
  )
}

export function Action({ label, onPress, quiet, disabled }: { label: string; onPress: () => void; quiet?: boolean; disabled?: boolean }) {
  return <Button label={label} target="adult" variant={quiet ? 'quiet' : 'primary'} disabled={disabled} onPress={onPress} style={styles.action} />
}

const styles = StyleSheet.create({
  panel: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.space.lg, gap: theme.space.md },
  heading: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm },
  back: { minWidth: theme.target.adult, minHeight: theme.target.adult },
  title: { flex: 1 },
  footer: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, paddingVertical: theme.space.sm },
  footerUnder: { paddingHorizontal: theme.space.lg },
  action: { flexGrow: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  rowLabel: { flexShrink: 1 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, flexShrink: 1 },
  choice: {
    minHeight: theme.target.adult, minWidth: theme.target.adult, paddingHorizontal: theme.space.md, paddingVertical: theme.space.sm,
    alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.full,
    borderWidth: theme.border.emphasis, borderColor: theme.colors.hairline, backgroundColor: theme.colors.surface,
  },
  chosen: { backgroundColor: theme.pastels.peach, borderColor: theme.colors.ink },
  center: { textAlign: 'center' },
  bold: { fontFamily: theme.fontFamily[800] },
  notice: { gap: theme.space.xs, padding: theme.space.md, borderRadius: theme.space.lg, backgroundColor: theme.pastels.butter },
  still: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md, padding: theme.space.md, borderRadius: theme.space.lg, backgroundColor: theme.pastels.mint },
  stillText: { flex: 1 },
  tick: {
    flexDirection: 'row', alignItems: 'center', gap: theme.space.md, minHeight: theme.target.adult, paddingHorizontal: theme.space.md,
    paddingVertical: theme.space.sm, borderRadius: theme.space.lg, borderWidth: theme.border.emphasis, borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.surface,
  },
  box: {
    width: 28, height: 28, alignItems: 'center', justifyContent: 'center', borderRadius: theme.space.sm,
    borderWidth: theme.border.emphasis, borderColor: theme.colors.ink, backgroundColor: theme.colors.surface,
  },
  boxTicked: { backgroundColor: theme.pastels.mint },
  tickText: { flex: 1 },
})
