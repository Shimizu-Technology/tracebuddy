import { FlatList, StyleSheet, View } from 'react-native'

import type { Picture } from '../../data/catalog'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PictureTile } from '../picture/PictureTile'

type Props = {
  title: string
  pictures: readonly Picture[]
  width: number
  favoriteIds: ReadonlySet<string>
  toggleFavorite: (id: string) => void
}

// A titled row of catalog pictures. Hidden when it has nothing to show.
export function PictureShelf({ title, pictures, width, favoriteIds, toggleFavorite }: Props) {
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
          <PictureTile picture={item} width={width} favorite={favoriteIds.has(item.id)} toggleFavorite={toggleFavorite} />
        )}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  shelf: { gap: theme.space.sm },
  row: { flexDirection: 'row', gap: theme.space.md },
  bold: { fontFamily: theme.fontFamily[800] },
})
