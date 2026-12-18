import { router } from 'expo-router'
import { StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { drawingTitle } from '../../data/practiceSource'
import { Icon } from '../../ui/Icon'
import { CaretRightIcon, ImagesSquareIcon, PlayIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import { libraryNotice, recentPreviewCount, thumbnailSide } from './homeModel'
import type { RecentWork as RecentWorkState } from './homeModel'
import { RetryNotice } from './RetryNotice'

type Props = {
  state: RecentWorkState<SavedPracticeSession>
  /** The notice whose Try again was tapped. It stays on screen, disabled, until that reload answers. */
  retrying: 'failed' | 'partial' | undefined
  onRetry: () => void
  /** Width available to the section, for sizing the thumbnails into a single row. */
  width: number
}

function savedLabel(count: number) {
  return count === 1 ? '1 saved drawing' : `${count} saved drawings`
}

// Saved work appears below the featured pictures so they keep their place when it arrives.
export function RecentWork({ state, retrying, onRetry, width }: Props) {
  const notice = libraryNotice(state, retrying)
  if (notice?.kind === 'failed') return (
    <RetryNotice card message="My drawings could not load." retrying={notice.retrying} onRetry={onRetry} />
  )
  if (state.kind !== 'ready') return null

  const { keepGoing, preview, count } = state
  const previewSide = thumbnailSide(width - theme.space.md * 2, recentPreviewCount, theme.space.sm, theme.layout.recentThumbnail)
  return (
    <View style={styles.section}>
      {keepGoing && (
        <PressTarget
          accessibilityLabel={`Keep going, ${drawingTitle(keepGoing)}`}
          onPress={() => router.push({ pathname: '/draw/[id]', params: { id: keepGoing.source.drawingId, sessionId: keepGoing.sessionId } })}
          style={[styles.card, styles.keepGoing]}
        >
          <View style={styles.thumbnail}><DrawingThumbnail session={keepGoing} side={theme.layout.recentThumbnail} /></View>
          <View style={styles.text}>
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
        <View style={styles.galleryHeading}>
          <View style={styles.galleryIcon}><Icon glyph={ImagesSquareIcon} /></View>
          <View style={styles.text}>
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
      {notice?.kind === 'partial' && (
        <RetryNotice message="Some drawings could not open." retrying={notice.retrying} onRetry={onRetry} />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { gap: theme.space.md },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile, padding: theme.space.md, ...theme.floatingShadow },
  bold: { fontFamily: theme.fontFamily[800] },
  keepGoing: { minHeight: theme.target.child, flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  thumbnail: { borderRadius: theme.space.lg, overflow: 'hidden', backgroundColor: theme.colors.background },
  text: { flex: 1, gap: theme.space.xs },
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
