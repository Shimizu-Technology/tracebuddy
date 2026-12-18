import { SectionList, StyleSheet, View } from 'react-native'
import { router, useLocalSearchParams } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'

import { catalogPictures, pictureCategories } from '../../data/catalog'
import type { Picture } from '../../data/catalog'
import { sectionsForPictures } from '../../data/pictureSections'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { RetryNotice } from '../home/RetryNotice'
import { useArtistLevel } from '../home/useArtistLevel'
import { useFavorites } from '../home/useFavorites'
import { PictureTile } from '../picture/PictureTile'
import { usePictureGrid } from '../picture/usePictureGrid'

function pictureRows(pictures: readonly Picture[], columns: number) {
  const rows: (readonly Picture[])[] = []
  for (let index = 0; index < pictures.length; index += columns) {
    rows.push(pictures.slice(index, index + columns))
  }
  return rows
}

export default function GroupScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const group = pictureCategories.find((category) => category.id === id)
  const { columns, tileWidth, fontScale } = usePictureGrid()
  // The group waits for the stored style; a failed read offers Try again instead of opening Simple.
  const { reading, style: level, retry } = useArtistLevel()
  const favorites = useFavorites()

  const sections = group && level ? sectionsForPictures(group.id, catalogPictures(level)).map(({ title, pictures }) => ({
    key: title ?? group.id,
    title,
    data: pictureRows(pictures, columns),
  })) : []

  return (
    <SafeAreaView style={styles.page}>
      <PageHeader title={group?.label ?? 'Pictures'} stacked={fontScale >= theme.layout.stackedHeaderFontScale}
        onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
      <SectionList
        key={`${id}-${columns}`}
        sections={sections}
        keyExtractor={(row) => row[0].id}
        contentContainerStyle={styles.list}
        stickySectionHeadersEnabled={false}
        ListHeaderComponent={favorites.status === 'failed' || favorites.status === 'retrying' ? (
          <RetryNotice message="Favorites could not load." retrying={favorites.status === 'retrying'}
            onRetry={favorites.retry} style={styles.notice} />
        ) : null}
        ListEmptyComponent={group && (reading.status === 'failed' || reading.status === 'retrying') ? (
          <RetryNotice message="These pictures could not load." retrying={reading.status === 'retrying'} onRetry={retry} />
        ) : !group || level ? <Text tone="muted">No pictures in this group.</Text> : null}
        renderSectionHeader={({ section }) => section.title ? (
          <Text variant="heading" accessibilityRole="header" style={styles.heading}>{section.title}</Text>
        ) : null}
        renderItem={({ item: row }) => (
          <View style={styles.row}>
            {row.map((picture) => (
              <PictureTile key={picture.id} picture={picture} width={tileWidth} favorites={favorites} />
            ))}
          </View>
        )}
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  list: { paddingHorizontal: theme.space.lg, paddingBottom: theme.space.lg },
  heading: { fontFamily: theme.fontFamily[800], marginTop: theme.space.xs, marginBottom: theme.space.sm },
  row: { flexDirection: 'row', gap: theme.space.md, marginBottom: theme.space.md },
  notice: { marginBottom: theme.space.md },
})
