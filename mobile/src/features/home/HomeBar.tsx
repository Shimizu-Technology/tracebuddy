import { router } from 'expo-router'
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'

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
  /** A phone held sideways: the bar becomes a side rail so the pictures keep the full height. The rail is
   *  never wider than a share of the screen; its words wrap inside it and it scrolls if they need more height. */
  rail: boolean
  /** Show the wordmark in the bar (wide screens). Otherwise Home shows it above the title. */
  wordmark: boolean
}

// Home's controls that stay put while the pictures scroll: Search, My drawings with its words, Grown-ups.
// My drawings keeps its icon and words at every text size. Nothing is capped: at the largest sizes the words
// wrap and the count moves below them instead of being shrunk or clipped.
export function HomeBar({ count, searching, onSearch, rail, wordmark }: Props) {
  const { width } = useWindowDimensions()
  const label = count === undefined ? 'My drawings' : `My drawings, ${count === 1 ? '1 saved' : `${count} saved`}`
  const actions = (
    <View style={[styles.actions, rail && styles.railActions]}>
      <CanvasButton glyph={MagnifyingGlassIcon} label="Search pictures" selected={searching} style={styles.adultButton} onPress={onSearch} />
      <PressTarget accessibilityLabel={label} onPress={() => router.push('/drawings')}
        style={[styles.drawings, rail && styles.railDrawings]}>
        <Icon glyph={ImagesSquareIcon} />
        <Text variant="body" style={[styles.bold, styles.drawingsText]}>My drawings</Text>
        {!!count && (
          <View style={styles.count}>
            <Text variant="label" style={[styles.bold, styles.countText]}>{count}</Text>
          </View>
        )}
      </PressTarget>
      <CanvasButton glyph={UserIcon} label="Grown-ups" style={styles.adultButton} onPress={() => router.push('/grown-ups')} />
    </View>
  )
  if (rail) return (
    <View style={[styles.rail, { maxWidth: Math.round(width * theme.layout.railMaxWidthShare) }]}>
      <ScrollView alwaysBounceVertical={false} showsVerticalScrollIndicator={false} contentContainerStyle={styles.railContent}>
        {actions}
      </ScrollView>
    </View>
  )
  return (
    <View style={styles.bar}>
      {wordmark && <Wordmark inBar />}
      {actions}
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
  // The same spacing as the PageHeader on peer screens (group, My drawings), so Home's bar lines up with theirs.
  bar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: theme.space.sm,
    paddingHorizontal: theme.space.lg, paddingBottom: theme.space.sm,
  },
  rail: { flexShrink: 0 },
  railContent: { paddingHorizontal: theme.space.sm, paddingVertical: theme.space.sm },
  actions: { flexDirection: 'row', flexShrink: 1, gap: theme.space.sm, alignItems: 'center', justifyContent: 'flex-end' },
  railActions: { flexDirection: 'column', alignItems: 'stretch', gap: theme.space.sm },
  adultButton: { minWidth: theme.target.adult, minHeight: theme.target.adult },
  drawings: {
    minHeight: theme.target.child, minWidth: theme.target.child, flexShrink: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center',
    justifyContent: 'center', gap: theme.space.sm, paddingVertical: theme.space.sm, paddingHorizontal: theme.space.lg,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.full,
  },
  railDrawings: { flexDirection: 'column', flexWrap: 'nowrap', gap: theme.space.xs, paddingHorizontal: theme.space.sm, borderRadius: theme.radius.tile },
  drawingsText: { flexShrink: 1, textAlign: 'center' },
  count: {
    borderRadius: theme.radius.full, minWidth: theme.space.xl, alignItems: 'center',
    paddingHorizontal: theme.space.xs, backgroundColor: theme.pastels.peach, maxWidth: '100%',
  },
  countText: { textAlign: 'center' },
  wordmark: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm },
  wordmarkInBar: { flex: 1, minWidth: theme.layout.wordmarkMinWidth },
  wordmarkText: { flexShrink: 1 },
  logo: { padding: theme.space.xs, backgroundColor: theme.pastels.peach, borderRadius: theme.space.md },
  bold: { fontFamily: theme.fontFamily[800] },
})
