import { useCallback, useEffect, useRef, useState } from 'react'
import { router, useFocusEffect } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, Alert, FlatList, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { isLibraryReplayRepairError, readRecentlyDeleted, restoreDeletedDrawing } from '../../data/drawingLibrary'
import type { RecentlyDeletedItem } from '../../data/drawingLibrary'
import { Button } from '../../ui/Button'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { DrawingThumbnail } from './DrawingThumbnail'
import { drawingsGridLayout } from './drawingsModel'
import { recentlyDeletedLabel, recentlyDeletedView, restoreMessage, settledRestore } from './recentlyDeletedModel'
import type { RecentlyDeletedLoad, RestoreOutcome } from './recentlyDeletedModel'

function leave() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

export default function RecentlyDeletedScreen() {
  const [load, setLoad] = useState<RecentlyDeletedLoad>({ unreadable: 0 })
  const [refreshing, setRefreshing] = useState(false)
  const [restoring, setRestoring] = useState<string | null>(null)
  const busy = useRef(false)
  const request = useRef(0)
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const { columns, tileWidth, thumbnailSide, stackedHeader } = drawingsGridLayout(width - insets.left - insets.right, fontScale)
  const view = recentlyDeletedView(load)
  usePreventRemove(restoring !== null, () => undefined)

  /** What is there now, or undefined when that can't be read. */
  const reload = useCallback(async () => {
    const current = request.current += 1
    setRefreshing(true)
    try {
      const { items, unreadable, copied } = await readRecentlyDeleted()
      if (current === request.current) setLoad({ items, unreadable })
      return { items, unreadable, copied }
    } catch (error) {
      if (current !== request.current) return undefined
      const reason = isLibraryReplayRepairError(error) ? error.reason : undefined
      setLoad((earlier) => ({ ...earlier, failed: { reason } }))
      return undefined
    } finally {
      if (current === request.current) setRefreshing(false)
    }
  }, [])
  useFocusEffect(useCallback(() => { void reload() }, [reload]))
  useEffect(() => () => { request.current += 1 }, [])

  async function restore(item: RecentlyDeletedItem) {
    if (busy.current) return
    busy.current = true
    setRestoring(item.key)
    let outcome: RestoreOutcome
    try { outcome = await restoreDeletedDrawing(item.key) } catch (error) {
      outcome = isLibraryReplayRepairError(error) && error.reason === 'insufficient-space' ? 'full' : 'failed'
    }
    outcome = settledRestore(item, outcome, await reload())
    busy.current = false
    setRestoring(null)
    const { title, detail } = restoreMessage(item, outcome)
    Alert.alert(title, detail)
  }

  const tryAgain = <Button label={refreshing ? 'Checking…' : 'Try again'} reserveLabel="Checking…" target="adult" variant="secondary"
    disabled={refreshing} onPress={() => void reload()} />

  return (
    <SafeAreaView style={styles.page}>
      <PageHeader title="Recently Deleted" stacked={stackedHeader} onBack={leave} />
      <FlatList
        key={columns}
        data={view.kind === 'ready' ? view.items : []}
        keyExtractor={(item) => item.key}
        numColumns={columns}
        columnWrapperStyle={columns > 1 ? styles.row : undefined}
        contentContainerStyle={styles.grid}
        ListHeaderComponent={view.kind === 'ready' ? (
          <View style={styles.header}>
            <Text tone="muted">These drawings stay on this device until you bring them back. They aren’t in My drawings or in backups.</Text>
            {view.notice && <View style={styles.notice}>
              <Text style={styles.label} accessibilityLiveRegion="polite">{view.notice.title}</Text>
              <Text tone="muted">{view.notice.detail}</Text>
              <View style={styles.actions}>{tryAgain}</View>
            </View>}
          </View>
        ) : null}
        ListEmptyComponent={view.kind === 'failed' ? (
          <View style={styles.empty}>
            <Text variant="heading" style={styles.center} accessibilityLiveRegion="polite">{view.title}</Text>
            <Text tone="muted" style={styles.center}>{view.detail}</Text>
            <View style={styles.actions}>{tryAgain}<Button label="Go back" target="adult" variant="quiet" onPress={leave} /></View>
          </View>
        ) : view.kind === 'empty' ? (
          <View style={styles.empty}>
            <Text variant="heading" style={styles.center}>Nothing here</Text>
            <Text tone="muted" style={styles.center}>When a drawing is deleted or started over, you can bring it back from here.</Text>
            <Button label="Go back" target="adult" variant="secondary" onPress={leave} />
          </View>
        ) : (
          <View style={styles.empty} accessibilityRole="progressbar" accessibilityLabel="Loading Recently Deleted">
            <ActivityIndicator color={theme.colors.ink} />
            <Text tone="muted">Loading…</Text>
          </View>
        )}
        renderItem={({ item }) => {
          const { title, when, restore: restoreLabel } = recentlyDeletedLabel(item)
          const working = restoring === item.key
          return (
            <View style={[styles.tile, { width: tileWidth }]}>
              <View style={styles.thumbnail}><DrawingThumbnail side={thumbnailSide} session={item.session} /></View>
              <View style={styles.caption}>
                <Text variant="body" style={styles.label}>{title}</Text>
                <Text variant="label" tone="muted">{when}</Text>
              </View>
              <Button label={working ? 'Restoring…' : 'Restore'} reserveLabel="Restoring…" target="adult" variant="secondary"
                accessibilityLabel={working ? `Restoring ${title}` : restoreLabel}
                disabled={restoring !== null} onPress={() => void restore(item)} style={styles.restore} />
            </View>
          )
        }}
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  grid: { padding: theme.space.lg, gap: theme.space.md, flexGrow: 1 },
  row: { gap: theme.space.md },
  header: { gap: theme.space.md },
  tile: { borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface, padding: theme.space.sm, gap: theme.space.sm, ...theme.floatingShadow },
  thumbnail: { alignItems: 'center' },
  caption: { flexGrow: 1, paddingHorizontal: theme.space.sm, gap: theme.space.xs },
  label: { fontFamily: theme.fontFamily[800] },
  restore: { alignSelf: 'stretch', paddingHorizontal: theme.space.sm },
  empty: { flexGrow: 1, minHeight: theme.layout.emptyGalleryMinHeight, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, paddingHorizontal: theme.space.md },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
  center: { textAlign: 'center' },
  notice: {
    gap: theme.space.sm, padding: theme.space.lg, borderRadius: theme.radius.tile,
    backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.hairline,
  },
})
