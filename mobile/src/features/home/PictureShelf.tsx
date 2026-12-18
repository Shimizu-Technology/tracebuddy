import { FlatList, StyleSheet, View, useWindowDimensions } from 'react-native'

import type { Picture } from '../../data/catalog'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PictureTile } from '../picture/PictureTile'
import type { PictureOpening } from './homeModel'
import type { Favorites } from './useFavorites'

type Props = {
  title: string
  pictures: readonly Picture[]
  width: number
  favorites: Favorites
  opening: PictureOpening
}

// A titled row of catalog pictures. Hidden when it has nothing to show.
export function PictureShelf({ title, pictures, width, favorites, opening }: Props) {
  if (!pictures.length) return null
  return (
    <View style={styles.shelf}>
      <Text variant="heading" accessibilityRole="header" style={styles.bold}>{title}</Text>
      <FlatList
        horizontal
        alwaysBounceHorizontal={false}
        showsHorizontalScrollIndicator={false}
        data={pictures}
        keyExtractor={(picture) => picture.id}
        contentContainerStyle={styles.row}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <PictureTile picture={item} width={width} favorites={favorites} opening={opening} />
        )}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  shelf: { gap: theme.space.sm },
  row: { flexDirection: 'row', gap: theme.space.md },
  bold: { fontFamily: theme.fontFamily[800] },
  placeholder: { borderRadius: theme.radius.tile, backgroundColor: theme.colors.hairline },
  clip: { overflow: 'hidden' },
})

// Holds the shelf's place, with nothing to tap, while the household's style is still being read.
export function PictureShelfPlaceholder({ title, width, available }: { title: string; width: number; available: number }) {
  const { fontScale } = useWindowDimensions()
  const count = Math.max(1, Math.min(6, Math.ceil(available / (width + theme.space.md))))
  const height = width + theme.space.sm + theme.type.body.fontSize * 1.4 * fontScale
  return (
    <View style={styles.shelf}>
      <Text variant="heading" accessibilityRole="header" style={styles.bold}>{title}</Text>
      <View accessible accessibilityLabel="Loading pictures" style={[styles.row, styles.clip]}>
        {Array.from({ length: count }, (_, index) => (
          <View key={index} style={[styles.placeholder, { width, height }]} />
        ))}
      </View>
    </View>
  )
}
