import { useEffect } from 'react'
import { AccessibilityInfo, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { BottomCard } from './BottomCard'
import { TopBar } from './PaperControls'
import { paperTheme } from './paperTheme'

export type CameraAccess = 'ask' | 'denied' | 'unavailable'

type Props = {
  access: CameraAccess
  reduceMotion: boolean
  onAllow: () => void
  onOpenSettings: () => void
  /** Left out where there is no Draw route (the 2.0 flag is off): the option is hidden. */
  onDrawOnScreen?: () => void
}

const copy: Record<CameraAccess, { title: string; line: string }> = {
  ask: {
    title: 'Use the camera',
    line: 'TraceBuddy uses the camera to show your paper for tracing and to take a photo when you tap the shutter.',
  },
  denied: {
    title: 'The camera is off',
    line: 'Turn on Camera for TraceBuddy in Settings to trace on paper.',
  },
  unavailable: {
    title: 'The camera didn’t start',
    line: 'Close other camera apps and try again, or draw on the screen.',
  },
}

/** VoiceOver hears a recovery card's title once when it appears, and again only if the situation changes. */
function useAnnounce(text: string) {
  useEffect(() => { AccessibilityInfo.announceForAccessibility(text) }, [text])
}

// Recovery actions scroll with the text inside the card instead of being pinned under it: at the largest text
// sizes in a short landscape card a pinned footer could take all the room and push the way out of sight.
// Reading order stays title, explanation, then actions.

/** Explains the camera in one sentence before the system asks, and offers a way forward if it stays off. */
export function PermissionCard({ access, reduceMotion, onAllow, onOpenSettings, onDrawOnScreen }: Props) {
  const { title, line } = copy[access]
  useAnnounce(title)
  return (
    <BottomCard reduceMotion={reduceMotion} accessibilityLabel={title}>
      <Text variant="heading" accessibilityRole="header">{title}</Text>
      <Text tone="muted">{line}</Text>
      <View style={styles.actions}>
        {access === 'ask' ? <Button label="Turn on camera" target="adult" onPress={onAllow} /> : null}
        {access === 'denied' ? <Button label="Open Settings" target="adult" onPress={onOpenSettings} /> : null}
        {access === 'unavailable' ? <Button label="Try again" target="adult" onPress={onAllow} /> : null}
        {onDrawOnScreen ? <Button label="Draw on the screen instead" variant="quiet" target="adult" onPress={onDrawOnScreen} /> : null}
      </View>
    </BottomCard>
  )
}

/**
 * Stick to paper without camera permission (never in child mode): the permission choices, with Close back to
 * On paper on the same picture, where the other camera controls are.
 */
export function CameraPermissionScreen({ onClose, ...card }: Props & { onClose: () => void }) {
  const insets = useSafeAreaInsets()
  return (
    <View style={styles.screen}>
      <TopBar top={insets.top + theme.space.sm} left={insets.left + theme.space.lg} right={insets.right + theme.space.lg} onClose={onClose} />
      <PermissionCard {...card} />
    </View>
  )
}

/**
 * Stick to paper waits for the ordinary camera to confirm it stopped. If it hasn't, offer Try again and the
 * way back to the camera; nothing opens by itself.
 */
export function CameraBusyCard({ reduceMotion, onRetry, onBack }: { reduceMotion: boolean; onRetry: () => void; onBack: () => void }) {
  const title = 'The camera is still busy'
  useAnnounce(title)
  return (
    <BottomCard reduceMotion={reduceMotion} accessibilityLabel={title}>
      <Text variant="heading" accessibilityRole="header">{title}</Text>
      <Text tone="muted">Stick to paper opens once the camera has stopped. Your picture and setup stay as they are.</Text>
      <View style={styles.actions}>
        <Button label="Try again" target="adult" onPress={onRetry} />
        <Button label="Back to the camera" variant="quiet" target="adult" onPress={onBack} />
      </View>
    </BottomCard>
  )
}

/** While the camera stops for Stick to paper: say so, and offer the way back straight away. */
export function CameraSwitchingCard({ reduceMotion, onBack }: { reduceMotion: boolean; onBack: () => void }) {
  const title = 'Getting Stick to paper ready'
  useAnnounce(title)
  return (
    <BottomCard reduceMotion={reduceMotion} accessibilityLabel={title}>
      <Text variant="heading" accessibilityRole="header">{title}</Text>
      <Text tone="muted">The camera is stopping first. Your picture and setup stay as they are.</Text>
      <View style={styles.actions}>
        <Button label="Back to the camera" variant="quiet" target="adult" onPress={onBack} />
      </View>
    </BottomCard>
  )
}

const styles = StyleSheet.create({
  actions: { gap: theme.space.sm },
  screen: { flex: 1, backgroundColor: paperTheme.colors.backdrop },
})
