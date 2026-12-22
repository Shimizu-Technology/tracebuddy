import { useCallback, useRef, useState } from 'react'
import { router, useFocusEffect } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, Alert, FlatList, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { isLibraryReplayRepairError, permanentlyRemoveDeleted, readRecentlyDeleted, restoreDeletedDrawing } from '../../data/drawingLibrary'
import type { RecentlyDeletedItem, RemoveDeletedTarget } from '../../data/drawingLibrary'
import { PostcardRecovery } from '../reef/PostcardRecovery'
import { Button } from '../../ui/Button'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { DrawingThumbnail } from './DrawingThumbnail'
import { drawingsGridLayout } from './drawingsModel'
import { recentlyDeletedLabel, recentlyDeletedView, restoreMessage, settledRestore } from './recentlyDeletedModel'
import type { RecentlyDeletedLoad, RestoreOutcome } from './recentlyDeletedModel'
import { RemovalSheet } from './RemovalSheet'
import { removalText } from './removalFlow'
import type { RemovalAction, RemovalTarget } from './removalFlow'
import { useRemovalCheck } from './useRemovalCheck'

function leave() {
  if (router.canGoBack()) router.back()
  else router.replace('/')
}

export default function RecentlyDeletedScreen() {
  const [postcards, setPostcards] = useState(0)
  // Each reload, including after a drawing is restored, has the postcard section read the reef again.
  const [revision, setRevision] = useState(0)
  const [load, setLoad] = useState<RecentlyDeletedLoad>({ unreadable: 0 })
  const [refreshing, setRefreshing] = useState(false)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [action, setAction] = useState<RemovalAction>('remove-forever')
  const check = useRemovalCheck('recently-deleted')
  const { flow } = check
  const receipt = useRef<ReturnType<typeof restoreMessage> | null>(null)
  const focused = useRef(false)
  const busy = useRef(false)
  const request = useRef(0)
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const { columns, tileWidth, thumbnailSide, stackedHeader } = drawingsGridLayout(width - insets.left - insets.right, fontScale)
  const view = recentlyDeletedView(load)
  const locked = restoring !== null || check.state.step !== 'idle'
  usePreventRemove(restoring !== null || check.state.step === 'working', () => undefined)

  /** What is there now, or undefined when that can't be read. */
  const reload = useCallback(async () => {
    const current = request.current += 1
    setRefreshing(true)
    try {
      const found = await readRecentlyDeleted()
      if (current !== request.current) return undefined
      setLoad(found)
      return found
    } catch (error) {
      if (current !== request.current) return undefined
      const reason = isLibraryReplayRepairError(error) ? error.reason : undefined
      setLoad((earlier) => ({ ...earlier, failed: { reason } }))
      return undefined
    } finally {
      if (current === request.current) {
        setRefreshing(false)
        setRevision((value) => value + 1)
      }
    }
  }, [])
  useFocusEffect(useCallback(() => {
    focused.current = true
    void reload()
    return () => {
      focused.current = false
      request.current += 1
      receipt.current = null
      flow.cancel(true)
    }
  }, [flow, reload]))

  async function restore(item: RecentlyDeletedItem) {
    if (busy.current || flow.state.step !== 'idle') return
    busy.current = true
    setRestoring(item.key)
    let outcome: RestoreOutcome
    try { outcome = await restoreDeletedDrawing(item.key) } catch (error) {
      outcome = isLibraryReplayRepairError(error) && error.reason === 'insufficient-space' ? 'full' : 'failed'
    }
    outcome = settledRestore(item, outcome, focused.current ? await reload() : undefined)
    busy.current = false
    setRestoring(null)
    const { title, detail } = restoreMessage(item, outcome)
    if (focused.current) Alert.alert(title, detail)
  }

  function decide(action: RemovalAction, title: string, remove: RemovalTarget['remove']) {
    if (busy.current || flow.state.step !== 'idle') return
    receipt.current = null
    setAction(action)
    check.open(async () => ({ title, kept: false, remove }))
  }

  function remove(target: RemoveDeletedTarget, title: string) {
    decide(target.kind === 'drawing' ? 'remove-forever' : 'remove-unreadable', title, async (isCurrent) => {
      try {
        const result = await permanentlyRemoveDeleted(target, isCurrent)
        return result === 'removed' ? 'done' : 'changed'
      } finally {
        if (focused.current) await reload()
      }
    })
  }

  function restoreMarks(item: RecentlyDeletedItem, title: string) {
    decide('restore-marks', title, async (isCurrent) => {
      let outcome: RestoreOutcome | 'changed'
      try { outcome = await restoreDeletedDrawing(item.key, { item, isCurrent }) } catch (error) {
        outcome = isLibraryReplayRepairError(error) && error.reason === 'insufficient-space' ? 'full' : 'failed'
      }
      const found = focused.current ? await reload() : undefined
      if (outcome === 'changed') return outcome
      outcome = settledRestore(item, outcome, found)
      if (outcome === 'restored' || outcome === 'copied') {
        if (focused.current && isCurrent()) receipt.current = restoreMessage(item, outcome)
        return 'done'
      }
      if (outcome === 'taken' || outcome === 'diverged') return restoreMessage(item, outcome)
      if (outcome === 'full') return outcome
      return outcome === 'failed' || outcome === 'unconfirmed' ? 'failed' : 'changed'
    })
  }

  const tryAgain = <Button label={refreshing ? 'Checking…' : 'Try again'} reserveLabel="Checking…" target="adult" variant="secondary"
    disabled={refreshing || locked} onPress={() => void reload()} />
  const unreadableKey = load.unreadableKeys?.[0]
  const removeUnreadable = unreadableKey && <Button label={removalText['remove-unreadable'].action} target="adult" variant="quiet"
    disabled={refreshing || locked} onPress={() => remove({ kind: 'unreadable', key: unreadableKey }, '')} />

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
        // The postcard section stays mounted to report what it shows. With nothing in the header, it takes no space or gap.
        ListHeaderComponentStyle={postcards > 0 || view.kind === 'ready' ? undefined : styles.hidden}
        ListHeaderComponent={(
          <View style={styles.header}>
            {/* Whatever the build's reef and paper flags, every stored postcard shows here as a placeholder a grown-up can remove (#248). */}
            <PostcardRecovery onCount={setPostcards} revision={revision} />
            {view.kind === 'ready' && <Text tone="muted">Bring drawings back from here or ask a grown-up to remove them for good. New backups leave these drawings out.</Text>}
            {view.kind === 'ready' && view.notice && <View style={styles.notice}>
              <Text style={styles.label} accessibilityLiveRegion="polite">{view.notice.title}</Text>
              <Text tone="muted">{view.notice.detail}</Text>
              <View style={styles.actions}>{tryAgain}{view.notice.unreadable && removeUnreadable}</View>
            </View>}
          </View>
        )}
        ListEmptyComponent={view.kind === 'failed' ? (
          <View style={styles.empty}>
            <Text variant="heading" style={styles.center} accessibilityLiveRegion="polite">{view.title}</Text>
            <Text tone="muted" style={styles.center}>{view.detail}</Text>
            <View style={styles.actions}>
              {tryAgain}{view.unreadable && removeUnreadable}<Button label="Go back" target="adult" variant="quiet" onPress={leave} />
            </View>
          </View>
        ) : view.kind === 'empty' && postcards > 0 ? (
          <Button label="Go back" target="adult" variant="quiet" onPress={leave} />
        ) : view.kind === 'empty' ? (
          <View style={styles.empty}>
            <Text variant="heading" style={styles.center}>Nothing here</Text>
            <Text tone="muted" style={styles.center}>When a drawing is deleted or started over, you can bring it back from here.</Text>
            <Button label="Go back" target="adult" variant="secondary" onPress={leave} />
          </View>
        ) : (
          <View style={styles.empty}>
            <View accessibilityRole="progressbar" accessibilityLabel="Loading Recently Deleted" style={styles.loading}>
              <ActivityIndicator color={theme.colors.ink} />
              <Text tone="muted">Loading…</Text>
            </View>
            <Button label="Go back" target="adult" variant="quiet" onPress={leave} />
          </View>
        )}
        renderItem={({ item }) => {
          const labels = recentlyDeletedLabel(item)
          const { title, when } = labels
          const working = restoring === item.key
          return (
            <View style={[styles.tile, { width: tileWidth }]}>
              <View style={styles.thumbnail}><DrawingThumbnail side={thumbnailSide} session={item.session} /></View>
              <View style={styles.caption}>
                <Text variant="body" style={styles.label}>{title}</Text>
                <Text variant="label" tone="muted">{when}</Text>
              </View>
              {item.photo === 'available' ? (
                <Button label={working ? 'Restoring…' : 'Restore'} reserveLabel="Restoring…" target="adult" variant="secondary"
                  accessibilityLabel={working ? `Restoring ${title}` : labels.restore}
                  disabled={locked || refreshing} onPress={() => void restore(item)} style={styles.tileAction} />
              ) : <Text tone="muted" style={styles.photoNote}>{item.photo === 'marks-only'
                ? 'A photo is missing. A grown-up can bring back the marks.'
                : 'A photo is missing, so this drawing can’t come back.'}</Text>}
              {item.photo === 'marks-only' && (
                <Button label={removalText['restore-marks'].action} accessibilityLabel={labels.restoreMarks} target="adult" variant="secondary"
                  disabled={locked || refreshing} onPress={() => restoreMarks(item, title)} style={styles.tileAction} />
              )}
              <Button label={removalText['remove-forever'].action} accessibilityLabel={labels.remove} target="adult" variant="quiet"
                disabled={locked || refreshing} onPress={() => remove({ kind: 'drawing', item }, title)} style={styles.tileAction} />
            </View>
          )
        }}
      />
      <RemovalSheet check={check} action={action} onClosed={() => {
        const message = receipt.current
        receipt.current = null
        if (message && focused.current) Alert.alert(message.title, message.detail)
      }} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  grid: { padding: theme.space.lg, gap: theme.space.md, flexGrow: 1 },
  row: { gap: theme.space.md },
  header: { gap: theme.space.md },
  hidden: { display: 'none' },
  tile: { borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface, padding: theme.space.sm, gap: theme.space.sm, ...theme.floatingShadow },
  thumbnail: { alignItems: 'center' },
  caption: { flexGrow: 1, paddingHorizontal: theme.space.sm, gap: theme.space.xs },
  label: { fontFamily: theme.fontFamily[800] },
  tileAction: { alignSelf: 'stretch', paddingHorizontal: theme.space.sm },
  photoNote: { paddingHorizontal: theme.space.sm },
  loading: { alignItems: 'center', gap: theme.space.sm },
  empty: { flexGrow: 1, minHeight: theme.layout.emptyGalleryMinHeight, alignItems: 'center', justifyContent: 'center', gap: theme.space.lg, paddingHorizontal: theme.space.md },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
  center: { textAlign: 'center' },
  notice: {
    gap: theme.space.sm, padding: theme.space.lg, borderRadius: theme.radius.tile,
    backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.hairline,
  },
})
