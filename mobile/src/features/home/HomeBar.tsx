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
// wrap and the count moves below them instead of being shrunk or clipped. At the default text size the row
// stays on one line: on narrow phones (`tight`) all three drop to the adult target with less padding, and the
// words may shrink a little rather than wrap if a long count still doesn't fit.
export function HomeBar({ count, searching, onSearch, rail, wordmark }: Props) {
  const { width, fontScale } = useWindowDimensions()
  const stacked = !rail && width < theme.layout.threeColumns && fontScale >= theme.layout.stackedHeaderFontScale
  const tight = !rail && !stacked && width < theme.layout.tightBarWidth
  const oneLine = !rail && !stacked && fontScale <= 1
  const label = count === undefined ? 'My drawings' : `My drawings, ${count === 1 ? '1 saved' : `${count} saved`}`
  const search = <CanvasButton glyph={MagnifyingGlassIcon} label="Search pictures" selected={searching}
    style={[styles.adultButton, tight && styles.tightButton]} onPress={onSearch} />
  const grownUps = <CanvasButton glyph={UserIcon} label="Grown-ups" style={[styles.adultButton, tight && styles.tightButton]}
    onPress={() => router.push('/grown-ups')} />
  const gallery = (
    <PressTarget accessibilityLabel={label} onPress={() => router.push('/drawings')}
      style={[styles.drawings, rail && styles.railDrawings, stacked && styles.wideDrawings, oneLine && styles.oneLine, tight && styles.tightDrawings]}>
      <Icon glyph={ImagesSquareIcon} />
      <Text variant="body" style={[styles.bold, styles.drawingsText]}
        {...oneLine ? { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.8 } : {}}>
        {stacked && count ? `My drawings (${count})` : 'My drawings'}
      </Text>
      {!stacked && !!count && (
        <View style={styles.count}>
          <Text variant="label" style={[styles.bold, styles.countText]}>{count}</Text>
        </View>
      )}
    </PressTarget>
  )
  if (stacked) return (
    <View style={[styles.bar, styles.stackedBar]}>
      <View style={[styles.actions, styles.tools]}>{search}{grownUps}</View>
      {gallery}
    </View>
  )
  // On a phone with no wordmark beside it, the three spread across the bar (Search left, My drawings in the
  // middle, Grown-ups right) instead of bunching up on the right.
  const actions = (
    <View style={[styles.actions, rail && styles.railActions, !rail && !wordmark && styles.spreadActions, tight && styles.tightActions]}>
      {search}{gallery}{grownUps}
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
  stackedBar: { flexDirection: 'column', alignItems: 'stretch' },
  tools: { justifyContent: 'space-between' },
  wideDrawings: { flexWrap: 'nowrap', paddingHorizontal: theme.space.sm, borderRadius: theme.radius.tile },
  rail: { flexShrink: 0 },
  railContent: { paddingHorizontal: theme.space.sm, paddingVertical: theme.space.sm },
  actions: { flexDirection: 'row', flexShrink: 1, gap: theme.space.sm, alignItems: 'center', justifyContent: 'flex-end' },
  spreadActions: { flex: 1, justifyContent: 'space-between' },
  tightActions: { gap: theme.space.xs },
  railActions: { flexDirection: 'column', alignItems: 'stretch', gap: theme.space.sm },
  // One height for the row: the round buttons match My drawings' child-sized pill so all three share a center line.
  adultButton: { minWidth: theme.target.child, minHeight: theme.target.child },
  tightButton: { minWidth: theme.target.adult, minHeight: theme.target.adult },
  drawings: {
    // alignContent centers the (usually single) wrapped line in the pill; the default puts it at the top.
    minHeight: theme.target.child, minWidth: theme.target.child, flexShrink: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center',
    alignContent: 'center', justifyContent: 'center', gap: theme.space.sm, paddingVertical: theme.space.sm, paddingHorizontal: theme.space.md,
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.full,
  },
  oneLine: { flexWrap: 'nowrap' },
  tightDrawings: { minHeight: theme.target.adult, paddingHorizontal: theme.space.sm, paddingVertical: theme.space.xs, gap: theme.space.xs },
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
