import { StyleSheet, View } from 'react-native'

import type { ArtLevel } from '../../data/catalog'
import { Icon } from '../../ui/Icon'
import { HeartIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { styleChoice, styleLabel } from '../home/homeModel'

type Props = {
  level: ArtLevel | undefined
  levels: readonly ArtLevel[]
  onLevel: (level: ArtLevel) => void
  favorite?: boolean
  onFavorite?: () => void
  stacked: boolean
}

// Style and heart for one catalog subject. A style that does not exist is never offered.
export function SubjectChoices({ level, levels, onLevel, favorite, onFavorite, stacked }: Props) {
  const choice = styleChoice(levels)
  if (choice.kind === 'none' && !onFavorite) return null
  return (
    <View style={[styles.row, stacked && styles.stacked]}>
      {choice.kind === 'compare' && (
        <View style={[styles.levels, stacked && styles.stacked]}>
          {choice.levels.map((option) => (
            <PressTarget key={option} accessibilityLabel={styleLabel(option)}
              selected={level === option} style={[styles.level, level === option && styles.selected]}
              onPress={() => onLevel(option)}>
              <Text style={[styles.bold, level === option && styles.selectedText]}>{styleLabel(option)}</Text>
            </PressTarget>
          ))}
        </View>
      )}
      {choice.kind === 'only' && (
        <View accessible accessibilityLabel={`Only a ${styleLabel(choice.level)} picture`} style={styles.only}>
          <Text style={styles.bold}>{styleLabel(choice.level)}</Text>
          <Text variant="label" tone="muted" style={styles.center}>Only style for this picture</Text>
        </View>
      )}
      {onFavorite && (
        <PressTarget accessibilityLabel="Favorite" selected={favorite} onPress={onFavorite}
          style={[styles.heart, favorite && styles.hearted]}>
          <Icon glyph={HeartIcon} />
          <Text style={styles.bold}>Favorite</Text>
        </PressTarget>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: theme.space.sm, alignItems: 'stretch' },
  stacked: { flexDirection: 'column' },
  levels: {
    flex: 2, flexDirection: 'row', padding: theme.space.xs, gap: theme.space.xs,
    borderRadius: theme.radius.tile, backgroundColor: theme.colors.background,
  },
  level: {
    minHeight: theme.target.child, minWidth: theme.target.child, padding: theme.space.sm,
    flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: theme.space.lg,
  },
  selected: { backgroundColor: theme.colors.ink },
  selectedText: { color: theme.colors.surface },
  only: {
    flex: 2, minHeight: theme.target.child, padding: theme.space.sm, alignItems: 'center', justifyContent: 'center',
    borderRadius: theme.radius.tile, backgroundColor: theme.colors.background,
  },
  heart: {
    flex: 1, minHeight: theme.target.child, minWidth: theme.target.child, padding: theme.space.sm,
    flexDirection: 'row', gap: theme.space.xs, alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile,
    borderWidth: theme.border.emphasis, borderColor: theme.colors.hairline, backgroundColor: theme.colors.surface,
  },
  hearted: { borderColor: theme.colors.ink, backgroundColor: theme.pastels.rose },
  bold: { fontFamily: theme.fontFamily[800], textAlign: 'center' },
  center: { textAlign: 'center' },
})
