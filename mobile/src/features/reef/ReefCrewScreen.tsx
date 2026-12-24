import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { useDrawingLibrary } from '../../data/drawingLibrary'
import { currentLocalWork } from '../../data/localClearAdmission'
import { drawingTitle } from '../../data/practiceSource'
import { joinReefCrew, leaveReefCrew, readReefCrew, sameCrewDrawing } from '../../data/reefCrew'
import { Button } from '../../ui/Button'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { Tile } from '../../ui/Tile'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import { drawingAccessibility, drawingsGridLayout } from '../drawings/drawingsModel'
import { hasVisibleInk } from './inkCoverage'
import { hasReefMarks } from './reefModel'

const hasMarks = (drawing: SavedPracticeSession) => hasReefMarks(drawing, hasVisibleInk)

export default function ReefCrewScreen() {
  const { drawings, failed, refreshing, reload } = useDrawingLibrary()
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const { columns, tileWidth, stackedHeader } = drawingsGridLayout(width - insets.left - insets.right, fontScale)
  const [eligible, setEligible] = useState<{ source: typeof drawings; items: SavedPracticeSession[]; done: boolean }>()
  const [crew, setCrew] = useState<Awaited<ReturnType<typeof readReefCrew>>>()
  const [error, setError] = useState<'read' | 'save'>()
  const readAgain = useRef<() => void>(() => undefined)
  const saving = useRef(false)
  const [busy, setBusy] = useState(false)
  const current = useRef<() => boolean>(() => false)

  useFocusEffect(useCallback(() => {
    let focused = true
    const local = currentLocalWork()
    const isCurrent = () => focused && local()
    current.current = isCurrent
    let reading = false
    async function load() {
      if (!isCurrent() || reading) return
      reading = true
      setError(undefined)
      setCrew(undefined)
      try {
        const list = await readReefCrew()
        if (isCurrent()) setCrew(list)
      } catch {
        if (isCurrent()) setError('read')
      } finally { reading = false }
    }
    readAgain.current = () => { void load() }
    readAgain.current()
    return () => { focused = false }
  }, []))

  useEffect(() => {
    if (!drawings) return
    const all = drawings
    const items: SavedPracticeSession[] = []
    let index = 0
    let frame = requestAnimationFrame(scan)
    // Let the page draw between batches, including when a picture needs a full ink readback.
    function scan() {
      const end = Math.min(index + 8, all.length)
      for (; index < end; index += 1) {
        const drawing = all[index]
        try { if (hasMarks(drawing)) items.push(drawing) } catch { /* This drawing can't swim. */ }
      }
      const done = index === all.length
      setEligible({ source: all, items: [...items], done })
      if (!done) frame = requestAnimationFrame(scan)
    }
    return () => cancelAnimationFrame(frame)
  }, [drawings])

  async function toggle(drawing: SavedPracticeSession, swims: boolean) {
    if (saving.current || !current.current()) return
    saving.current = true
    setBusy(true)
    setError(undefined)
    const isCurrent = current.current
    try {
      const change = await (swims ? leaveReefCrew(drawing, isCurrent) : joinReefCrew(drawing, hasMarks, isCurrent))
      if (!isCurrent()) return
      if (change.kind === 'unavailable') setError('save')
      else setCrew({ state: 'ready', members: change.members })
    } catch {
      if (isCurrent()) setError('save')
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const visible = eligible?.source === drawings ? eligible : undefined
  const newer = crew?.state === 'newer'
  return (
    <SafeAreaView style={styles.page}>
      <FlatList key={columns} data={visible?.items ?? []} numColumns={columns}
        keyExtractor={(drawing) => drawing.sessionId}
        columnWrapperStyle={columns > 1 ? styles.row : undefined} contentContainerStyle={styles.grid}
        ListHeaderComponent={(
          <View style={styles.header}>
            <PageHeader title="Who’s swimming?" stacked={stackedHeader}
              onBack={() => router.canGoBack() ? router.back() : router.replace('/reef')} />
            <Text>Tap a drawing to let it swim or take it out of the reef.</Text>
            {newer && <Text accessibilityLiveRegion="polite">Update TraceBuddy to change who swims.</Text>}
            {error && <Text accessibilityLiveRegion="polite">{error === 'save' ? 'The reef couldn’t save. Tap the drawing to try again.' : 'Who’s swimming couldn’t open.'}</Text>}
            {failed && <Text accessibilityLiveRegion="polite">Some drawings couldn’t open.</Text>}
            {(error === 'read' || failed) && <Button label="Try again" disabled={refreshing} variant="secondary"
              onPress={() => { readAgain.current(); reload() }} />}
          </View>
        )}
        ListEmptyComponent={visible?.done && !failed ? <Text tone="muted">Your drawings will show up here after you draw.</Text>
          : failed ? null : <ActivityIndicator accessibilityLabel="Opening your drawings" color={theme.colors.ink} />}
        renderItem={({ item }) => {
          const swims = Boolean(crew?.members.some((member) => sameCrewDrawing(member, item)))
          return <Tile label={drawingTitle(item) + (crew && !newer ? (swims ? '\nSwims in the reef' : '\nOut of the reef') : '')}
            accessibilityLabel={drawingAccessibility(item).label + ', swims in the reef'}
            checked={swims} disabled={!crew || newer || busy} onPress={() => void toggle(item, swims)}
            style={{ width: tileWidth, flexShrink: 0 }} pastel={swims ? 'mint' : 'sky'}
            image={<DrawingThumbnail side={Math.max(1, Math.min(tileWidth - theme.space.lg * 2, 160))} session={item} />} />
        }} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  grid: { padding: theme.space.lg, gap: theme.space.md },
  row: { gap: theme.space.md },
  header: { gap: theme.space.sm },
})
