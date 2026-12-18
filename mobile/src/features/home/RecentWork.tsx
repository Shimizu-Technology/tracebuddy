import { router } from 'expo-router'
import { StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { drawingTitle } from '../../data/practiceSource'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/Icon'
import { CaretRightIcon, ImagesSquareIcon, PlayIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import type { RecentWork as RecentWorkState } from './homeModel'

type Props = { state: RecentWorkState<SavedPracticeSession>; onRetry: () => void }

function savedLabel(count: number) {
  return count === 1 ? '1 saved drawing' : `${count} saved drawings`
}

// Saved work appears below the featured pictures so they keep their place when it arrives.
export function RecentWork({ state, onRetry }: Props) {
  if (state.kind === 'loading' || state.kind === 'empty') return null
  if (state.kind === 'failed') return (
    <View style={[styles.card, styles.notice]}>
      <Text variant="body" accessibilityLiveRegion="polite" style={styles.bold}>My drawings could not load.</Text>
      <Button label="Try again" target="adult" variant="secondary" onPress={onRetry} />
    </View>
  )

  const { keepGoing, preview, count, partial } = state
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
              <DrawingThumbnail session={session} side={theme.layout.recentThumbnail} />
            </View>
          ))}
        </View>
      </PressTarget>
      {partial && (
        <View style={styles.notice}>
          <Text tone="muted" accessibilityLiveRegion="polite">Some drawings could not open.</Text>
          <Button label="Try again" target="adult" variant="secondary" onPress={onRetry} />
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { gap: theme.space.md },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile, padding: theme.space.md, ...theme.floatingShadow },
  notice: { gap: theme.space.sm, alignItems: 'flex-start' },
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
  previews: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
})
