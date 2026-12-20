import { router } from 'expo-router'
import { ActivityIndicator, FlatList, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { useDrawingLibrary } from '../../data/drawingLibrary'
import { drawingTitle } from '../../data/practiceSource'
import { reefEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/Icon'
import { ImagesSquareIcon } from '../../ui/icons'
import { PageHeader } from '../../ui/PageHeader'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { ReefTile } from '../reef/ReefTile'
import { DrawingThumbnail } from './DrawingThumbnail'
import { drawingAccessibility, drawingDateLabel, drawingsGridLayout, drawingsViewState, reopenDestination } from './drawingsModel'

function leaveDrawings() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

export default function DrawingsScreen() {
  const { drawings, failed, loadFailed, unreadableCount, blockedBy, refreshing, reload } = useDrawingLibrary({ showsNotices: true })
  const view = drawingsViewState({ drawings, failed, loadFailed, unreadableCount, blockedBy })
  const notice = view.kind === 'ready' ? view.notice : null
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const contentWidth = width - insets.left - insets.right
  const { columns, tileWidth, thumbnailSide, stackedHeader } = drawingsGridLayout(contentWidth, fontScale)

  function openMenu(session: SavedPracticeSession) {
    router.push({ pathname: '/drawing-menu', params: { sessionId: session.sessionId } })
  }

  // Lessons, ordinary drawings and paper keepsakes each reopen at their own destination.
  function open(session: SavedPracticeSession) {
    router.push(reopenDestination(session).href)
  }

  return (
    <SafeAreaView style={styles.page}>
      <PageHeader title="My drawings" stacked={stackedHeader} onBack={leaveDrawings} />
      <FlatList
        key={columns}
        data={view.kind === 'ready' ? view.drawings : []}
        keyExtractor={(session) => session.sessionId}
        numColumns={columns}
        columnWrapperStyle={columns > 1 ? styles.row : undefined}
        contentContainerStyle={styles.grid}
        ListHeaderComponent={reefEnabled || notice ? (
          <View style={styles.headerContent}>
            {reefEnabled && <ReefTile />}
            {notice && (
              <View style={styles.notice}>
                <Text style={styles.label} accessibilityLiveRegion="polite">{notice.title}</Text>
                <Text tone="muted">{notice.detail}</Text>
                <View style={styles.noticeActions}>
                  <Button label={refreshing ? 'Checking…' : 'Try again'} reserveLabel="Checking…" target="adult" variant="secondary" disabled={refreshing} onPress={reload} />
                  {notice.offerRestore && <Button label="Grown-ups" target="adult" variant="quiet" onPress={() => router.push('/grown-ups')} />}
                </View>
              </View>
            )}
          </View>
        ) : null}
        ListEmptyComponent={view.kind === 'unreadable' || view.kind === 'failed' ? (
          <View style={styles.empty}>
            <Text variant="heading" style={styles.title} accessibilityLiveRegion="polite">{view.title}</Text>
            <Text tone="muted" style={styles.title}>{view.detail}</Text>
            <View style={styles.emptyActions}>
              <Button label={refreshing ? 'Checking…' : 'Try again'} reserveLabel="Checking…" disabled={refreshing} onPress={reload} />
              {view.offerRestore && <Button label="Grown-ups" target="adult" variant="secondary" onPress={() => router.push('/grown-ups')} />}
              <Button label="Go back" target="adult" variant={view.offerRestore ? 'quiet' : 'secondary'} onPress={leaveDrawings} />
            </View>
          </View>
        ) : view.kind === 'empty' ? (
          <View style={styles.empty}>
            <View style={styles.illustration}><Icon glyph={ImagesSquareIcon} size={theme.target.adult} /></View>
            <Text variant="heading" style={styles.title}>Your drawings will go here</Text>
            <Text tone="muted" style={styles.title}>Pick a picture or lesson to start drawing.</Text>
            <Button label="Pick a picture" onPress={() => router.dismissTo('/')} />
          </View>
        ) : (
          <View style={styles.empty} accessibilityRole="progressbar" accessibilityLabel="Loading your drawings">
            <ActivityIndicator color={theme.colors.ink} />
            <Text tone="muted">Loading your drawings…</Text>
          </View>
        )}
        renderItem={({ item }) => {
          const a11y = drawingAccessibility(item)
          return (
            <PressTarget style={[styles.tile, { width: tileWidth }]} accessibilityLabel={a11y.label}
              accessibilityHint={a11y.hint}
              accessibilityActions={[{ name: 'options', label: 'Drawing options' }]}
              onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === 'options') openMenu(item) }}
              onLongPress={() => openMenu(item)}
              onPress={() => open(item)}>
              <View style={styles.thumbnailWrap}>
                <DrawingThumbnail side={thumbnailSide} session={item} />
              </View>
              <View style={styles.caption}>
                <Text variant="body" style={styles.label}>{drawingTitle(item)}</Text>
                <Text variant="label" tone="muted">{drawingDateLabel(item.updatedAt)}</Text>
              </View>
            </PressTarget>
          )
        }}
      />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  grid: { padding: theme.space.lg, gap: theme.space.md, flexGrow: 1 },
  headerContent: { gap: theme.space.md },
  row: { gap: theme.space.md },
  tile: { borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface, padding: theme.space.sm, ...theme.floatingShadow },
  thumbnailWrap: { alignItems: 'center' },
  caption: { padding: theme.space.sm, gap: theme.space.xs },
  label: { fontFamily: theme.fontFamily[800] },
  empty: { minHeight: theme.layout.emptyGalleryMinHeight, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, paddingHorizontal: theme.space.md },
  emptyActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
  illustration: { backgroundColor: theme.pastels.peach, borderRadius: theme.radius.tile, padding: theme.space.lg },
  title: { textAlign: 'center' },
  notice: {
    gap: theme.space.sm, padding: theme.space.lg, borderRadius: theme.radius.tile,
    backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.hairline,
  },
  noticeActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.space.sm },
})
