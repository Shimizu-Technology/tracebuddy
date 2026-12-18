import { StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import type { ArtLevel } from '../../data/catalog'
import { Icon } from '../../ui/Icon'
import { ArrowCounterClockwiseIcon, HeartIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { StableLabel } from '../../ui/StableLabel'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Favorites } from '../home/useFavorites'
import { styleChoice, styleLabel } from './subjectModel'

type Props = {
  id: string
  level: ArtLevel | undefined
  levels: readonly ArtLevel[]
  onLevel: (level: ArtLevel) => void
  /** Omitted for typed words and photos, which can't be favorites. */
  favorites?: Favorites
  stacked: boolean
}

// Style and heart for one catalog subject. A style that does not exist is never offered.
// The row wraps: when the switch and the heart don't both fit at their natural width (a narrow phone or
// a larger text size), the heart moves to its own line instead of being squeezed and clipped.
export function SubjectChoices({ id, level, levels, onLevel, favorites, stacked }: Props) {
  const choice = styleChoice(levels)
  if (choice.kind === 'none' && !favorites) return null
  const item = stacked ? styles.stackedItem : undefined
  return (
    <View style={[styles.row, stacked && styles.stacked]}>
      {choice.kind === 'compare' && (
        <View style={[styles.levels, stacked && styles.stacked, item]}>
          {choice.levels.map((option) => (
            <PressTarget key={option} accessibilityLabel={styleLabel(option)}
              selected={level === option} style={[styles.level, level === option && styles.selected, item]}
              onPress={() => onLevel(option)}>
              <Text style={[styles.bold, level === option && styles.selectedText]}>{styleLabel(option)}</Text>
            </PressTarget>
          ))}
        </View>
      )}
      {choice.kind === 'only' && (
        <View accessible accessibilityLabel={`Only a ${styleLabel(choice.level)} picture`} style={[styles.only, item]}>
          <Text style={styles.bold}>{styleLabel(choice.level)}</Text>
          <Text variant="label" tone="muted" style={styles.center}>Only style for this picture</Text>
        </View>
      )}
      {favorites && <FavoriteButton id={id} favorites={favorites} style={item} />}
    </View>
  )
}

// The heart says what it will do only once the saved list is known. Before that it waits, disabled;
// if the list could not be read it offers Try again rather than guessing. Try again keeps its size while it
// says Trying again, so the row around it doesn't reflow.
function FavoriteButton({ id, favorites, style }: { id: string; favorites: Favorites; style?: StyleProp<ViewStyle> }) {
  const favorite = favorites.isFavorite(id)
  if (favorites.status === 'failed' || favorites.status === 'retrying') {
    const retrying = favorites.status === 'retrying'
    return (
      <PressTarget accessibilityLabel={retrying ? 'Favorites, trying again' : 'Favorites could not load. Try again'}
        disabled={retrying} onPress={favorites.retry} style={[styles.heart, style]}>
        <Icon glyph={ArrowCounterClockwiseIcon} />
        <View style={styles.heartText}>
          <StableLabel label={retrying ? 'Trying again' : 'Try again'} reserve="Trying again" style={styles.bold} />
        </View>
      </PressTarget>
    )
  }
  return (
    <PressTarget accessibilityLabel="Favorite" selected={favorite === true}
      disabled={favorite === undefined || !favorites.canChange(id)}
      onPress={() => { if (favorite !== undefined) favorites.setFavorite(id, !favorite) }}
      style={[styles.heart, favorite && styles.hearted, style]}>
      <Icon glyph={HeartIcon} />
      <Text style={[styles.bold, styles.heartText]}>Favorite</Text>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, alignItems: 'stretch' },
  stacked: { flexDirection: 'column', flexWrap: 'nowrap' },
  // In a column inside the sheet's ScrollView a 0 basis would collapse each part to its minimum height
  // and clip larger text, so stacked parts take their natural height.
  stackedItem: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto' },
  levels: {
    flexGrow: 2, flexShrink: 1, flexBasis: 'auto', flexDirection: 'row', padding: theme.space.xs, gap: theme.space.xs,
    borderRadius: theme.radius.tile, backgroundColor: theme.colors.background,
  },
  level: {
    minHeight: theme.target.child, minWidth: theme.target.child, padding: theme.space.sm,
    flexGrow: 1, flexShrink: 1, flexBasis: 'auto', alignItems: 'center', justifyContent: 'center', borderRadius: theme.space.lg,
  },
  selected: { backgroundColor: theme.colors.ink },
  selectedText: { color: theme.colors.surface },
  only: {
    flexGrow: 2, flexShrink: 1, flexBasis: 'auto', minHeight: theme.target.child, padding: theme.space.sm,
    alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile, backgroundColor: theme.colors.background,
  },
  heart: {
    flexGrow: 1, flexShrink: 1, flexBasis: 'auto', minHeight: theme.target.child, minWidth: theme.target.child,
    paddingVertical: theme.space.sm, paddingHorizontal: theme.space.md,
    flexDirection: 'row', gap: theme.space.xs, alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile,
    borderWidth: theme.border.emphasis, borderColor: theme.colors.hairline, backgroundColor: theme.colors.surface,
  },
  hearted: { borderColor: theme.colors.ink, backgroundColor: theme.pastels.rose },
  heartText: { flexShrink: 1 },
  bold: { fontFamily: theme.fontFamily[800], textAlign: 'center' },
  center: { textAlign: 'center' },
})
