import { router } from 'expo-router'
import { StyleSheet, View, useWindowDimensions } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import type { LibraryReplayRepairReason } from '../../data/libraryReplay'
import { drawingTitle } from '../../data/practiceSource'
import { Icon } from '../../ui/Icon'
import { CaretRightIcon, ImagesSquareIcon, PlayIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import { recentWorkNotice, reopenDestination } from '../drawings/drawingsModel'
import { recentPreviewCount, thumbnailSide } from './homeModel'
import type { RecentWork as RecentWorkState } from './homeModel'
import { RetryNotice } from './RetryNotice'

type Props = {
  state: RecentWorkState<SavedPracticeSession>
  loadFailed?: boolean
  unreadableCount?: number
  blockedBy?: LibraryReplayRepairReason
  retrying: boolean
  onRetry: () => void
  /** Width available to the section, for sizing the thumbnails into a single row. */
  width: number
}

function savedLabel(count: number) {
  return count === 1 ? '1 saved drawing' : `${count} saved drawings`
}

// Saved work appears below the featured pictures so they keep their place when it arrives.
export function RecentWork({ state, loadFailed, unreadableCount, blockedBy, retrying, onRetry, width }: Props) {
  const { fontScale } = useWindowDimensions()
  const compactLargeText = fontScale >= theme.layout.stackedHeaderFontScale && width < theme.layout.threeColumns

  if (state.kind === 'failed') return (
    <RetryNotice card
      message={recentWorkNotice({ hasDrawings: false, loadFailed, unreadableCount, blockedBy })}
      retrying={retrying} onRetry={onRetry} />
  )
  if (state.kind !== 'ready') return null

  const { keepGoing, preview, count } = state
  const keepGoingDestination = keepGoing ? reopenDestination(keepGoing) : null
  const previewSide = thumbnailSide(width - theme.space.md * 2, recentPreviewCount, theme.space.sm, theme.layout.recentThumbnail)
  return (
    <View style={styles.section}>
      {keepGoing && keepGoingDestination && (
        <PressTarget
          accessibilityLabel={`Keep going, ${drawingTitle(keepGoing)}`}
          accessibilityHint={keepGoingDestination.kind === 'lesson' ? 'Continues this lesson' : 'Continues this drawing'}
          onPress={() => router.push(keepGoingDestination.href)}
          style={[styles.card, styles.keepGoing, compactLargeText && styles.wrapped]}
        >
          <View style={styles.thumbnail}><DrawingThumbnail session={keepGoing} side={theme.layout.recentThumbnail} /></View>
          <View style={[styles.text, compactLargeText && styles.wrappedText]}>
            <Text variant="heading" style={styles.bold}>Keep going</Text>
            <Text tone="muted">{drawingTitle(keepGoing)}</Text>
          </View>
          <View style={styles.play}><Icon glyph={PlayIcon} /></View>
        </PressTarget>
      )}
      <PressTarget
        accessibilityLabel={`My drawings, ${savedLabel(count)}`}
        accessibilityHint="Opens all your saved drawings"
        onPress={() => router.push('/drawings')}
        style={[styles.card, styles.gallery]}
      >
        <View style={[styles.galleryHeading, compactLargeText && styles.wrapped]}>
          <View style={styles.galleryIcon}><Icon glyph={ImagesSquareIcon} /></View>
          <View style={[styles.text, compactLargeText && styles.wrappedText]}>
            <Text variant="heading" style={styles.bold}>My drawings</Text>
            <Text tone="muted">{savedLabel(count)}</Text>
          </View>
          <Icon glyph={CaretRightIcon} />
        </View>
        <View style={styles.previews}>
          {preview.map((session) => (
            <View key={session.sessionId} style={styles.thumbnail}>
              <DrawingThumbnail session={session} side={previewSide} />
            </View>
          ))}
        </View>
      </PressTarget>
      {state.partial && (
        <RetryNotice
          message={recentWorkNotice({ hasDrawings: true, loadFailed, unreadableCount, blockedBy })}
          retrying={retrying} onRetry={onRetry} />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { gap: theme.space.md },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile, padding: theme.space.md, ...theme.floatingShadow },
  bold: { fontFamily: theme.fontFamily[800] },
  keepGoing: { minHeight: theme.target.child, flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  wrapped: { flexWrap: 'wrap' },
  thumbnail: { borderRadius: theme.space.lg, overflow: 'hidden', backgroundColor: theme.colors.background },
  text: { flex: 1, minWidth: 0, gap: theme.space.xs },
  wrappedText: { flexBasis: '100%' },
  play: {
    minHeight: theme.target.child, minWidth: theme.target.child, borderRadius: theme.radius.full,
    alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.coral,
  },
  gallery: { minHeight: theme.target.child, gap: theme.space.md },
  galleryHeading: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  galleryIcon: {
    minHeight: theme.target.adult, minWidth: theme.target.adult, borderRadius: theme.space.lg,
    alignItems: 'center', justifyContent: 'center', backgroundColor: theme.pastels.peach,
  },
  previews: { flexDirection: 'row', gap: theme.space.sm },
})
