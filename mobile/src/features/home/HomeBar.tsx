import { router } from 'expo-router'
import { StyleSheet, View } from 'react-native'

import { CanvasButton } from '../../ui/CanvasButton'
import { Icon } from '../../ui/Icon'
import { ImagesSquareIcon, MagnifyingGlassIcon, PencilSimpleIcon, UserIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

type Props = {
  /** Saved drawings, or undefined while the library is still loading. */
  count: number | undefined
  searching: boolean
  onSearch: () => void
  /** A phone held sideways: the bar becomes a side rail so the pictures keep the full height. */
  rail: boolean
  /** Show the wordmark in the bar (wide screens). Otherwise Home shows it above the title. */
  wordmark: boolean
}

// Home's controls that stay put while the pictures scroll: Search, My drawings with its words, Grown-ups.
export function HomeBar({ count, searching, onSearch, rail, wordmark }: Props) {
  const label = count === undefined ? 'My drawings' : `My drawings, ${count === 1 ? '1 saved' : `${count} saved`}`
  return (
    <View style={[styles.bar, rail && styles.rail]}>
      {wordmark && !rail && <Wordmark inBar />}
      <View style={[styles.actions, rail && styles.railActions]}>
        <CanvasButton glyph={MagnifyingGlassIcon} label="Search pictures" selected={searching} style={styles.adultButton} onPress={onSearch} />
        <PressTarget accessibilityLabel={label} onPress={() => router.push('/drawings')}
          style={[styles.drawings, rail && styles.railDrawings]}>
          <Icon glyph={ImagesSquareIcon} />
          {/* In the rail the words stop growing at twice their size so the pictures keep their room;
              VoiceOver still reads the full label. */}
          <Text variant="body" maxFontSizeMultiplier={rail ? theme.layout.railLabelFontScale : undefined}
            style={[styles.bold, styles.drawingsText]}>My drawings</Text>
          {!!count && (
            <View style={styles.count}>
              <Text variant="label" maxFontSizeMultiplier={1.3} style={styles.bold}>{count}</Text>
            </View>
          )}
        </PressTarget>
        <CanvasButton glyph={UserIcon} label="Grown-ups" style={styles.adultButton} onPress={() => router.push('/grown-ups')} />
      </View>
    </View>
  )
}

export function Wordmark({ inBar = false }: { inBar?: boolean }) {
  return (
    <View style={[styles.wordmark, inBar && styles.wordmarkInBar]}>
      <View style={styles.logo}><Icon glyph={PencilSimpleIcon} /></View>
      <Text variant="heading" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={[styles.bold, styles.wordmarkText]}>TraceBuddy</Text>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: theme.space.sm,
    paddingHorizontal: theme.space.lg, paddingVertical: theme.space.xs,
  },
  rail: { flexDirection: 'column', justifyContent: 'flex-start', paddingHorizontal: theme.space.sm, paddingVertical: theme.space.sm },
  actions: { flexDirection: 'row', flexShrink: 1, gap: theme.space.xs, alignItems: 'center', justifyContent: 'flex-end' },
  railActions: { flexDirection: 'column', alignItems: 'stretch', gap: theme.space.sm },
  adultButton: { minWidth: theme.target.adult, minHeight: theme.target.adult },
  drawings: {
    minHeight: theme.target.child, minWidth: theme.target.child, flexShrink: 1, flexDirection: 'row', alignItems: 'center',
    justifyContent: 'center', gap: theme.space.sm, paddingVertical: theme.space.sm, paddingHorizontal: theme.space.lg,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.full,
  },
  railDrawings: { flexDirection: 'column', gap: theme.space.xs, paddingHorizontal: theme.space.sm, borderRadius: theme.radius.tile },
  drawingsText: { flexShrink: 1, textAlign: 'center' },
  count: {
    borderRadius: theme.radius.full, minWidth: theme.space.xl, alignItems: 'center',
    paddingHorizontal: theme.space.xs, backgroundColor: theme.pastels.peach,
  },
  wordmark: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm },
  wordmarkInBar: { flex: 1, minWidth: theme.layout.wordmarkMinWidth },
  wordmarkText: { flexShrink: 1 },
  logo: { padding: theme.space.xs, backgroundColor: theme.pastels.peach, borderRadius: theme.space.md },
  bold: { fontFamily: theme.fontFamily[800] },
})
