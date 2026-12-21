import { useEffect } from 'react'
import { AccessibilityInfo, StyleSheet, useWindowDimensions, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { BottomCard } from './BottomCard'
import { TopBar } from './PaperControls'
import { paperTheme } from './paperTheme'

export type CameraAccess = 'ask' | 'denied' | 'unavailable'

/** Drawing the same picture without the camera (see cameraFreeOptions). */
export type CameraFree = {
  /** A drawing started On paper: on screen means going back to it. */
  fromDrawing: boolean
  /** `open`: this picture has step cards. `used`: the drawing underneath already came from them. */
  steps: 'open' | 'none' | 'used'
  onDraw: () => void
  onSteps: () => void
}

type Props = {
  access: CameraAccess
  reduceMotion: boolean
  onAllow: () => void
  onOpenSettings: () => void
  keepNotice?: string
  /** Left out where there is no Draw route (the 2.0 flag is off): the options are hidden. */
  cameraFree?: CameraFree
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
    line: 'Close other camera apps and try again.',
  },
}

/** VoiceOver hears a recovery card's title once when it appears, and again only if the situation changes. */
function useAnnounce(text: string) {
  useEffect(() => { AccessibilityInfo.announceForAccessibility(text) }, [text])
}

// Recovery actions scroll with the text inside the card instead of being pinned under it: at the largest text
// sizes in a short landscape card a pinned footer could take all the room and push the way out of sight.
// Reading order stays title, explanation, then actions.

/**
 * Explains the camera in one sentence before the system asks, and always offers the same picture without it.
 * Once the family has said no, drawing comes first and Settings last: nothing here asks again.
 */
export function PermissionCard({ access, reduceMotion, onAllow, onOpenSettings, cameraFree, keepNotice }: Props) {
  const insets = useSafeAreaInsets()
  const { width, height, fontScale } = useWindowDimensions()
  const { title, line } = copy[access]
  const denied = access === 'denied'
  // Sideways there is little height: the two ways to draw share a row, unless large text needs the width.
  const sideBySide = width > height && fontScale < theme.layout.stackedHeaderFontScale && cameraFree?.steps === 'open'
  useAnnounce(keepNotice ? `${title}. ${keepNotice}` : title)

  const draw = cameraFree ? (
    <View style={[styles.actions, sideBySide && styles.row]}>
      <Button label={cameraFree.fromDrawing ? 'Back to your drawing' : 'Draw on the screen'} variant={denied ? 'primary' : 'secondary'} target="adult"
        onPress={cameraFree.onDraw} style={sideBySide && styles.half} />
      {cameraFree.steps === 'open' ? (
        <Button label="Follow step cards" variant="secondary" target="adult" accessibilityHint="Shows how to draw it one step at a time, without the camera"
          onPress={cameraFree.onSteps} style={sideBySide && styles.half} />
      ) : null}
      {cameraFree.steps === 'none' ? <Text variant="small" tone="muted">This picture doesn’t have step cards.</Text> : null}
    </View>
  ) : null

  return (
    // Nothing behind this card needs to stay in view, only Close above it.
    <BottomCard reduceMotion={reduceMotion} accessibilityLabel={title}
      maxHeight={Math.max(0, height - insets.top - insets.bottom - paperTheme.size.topButton - theme.space.xl)}>
      <Text variant="heading" accessibilityRole="header">{title}</Text>
      {keepNotice ? <Text>{keepNotice}</Text> : null}
      {denied && cameraFree
        ? <Text tone="muted">{cameraFree.fromDrawing ? 'That’s okay. Your drawing is right where you left it.' : 'That’s okay. You can still draw this picture.'}</Text>
        : null}
      {denied ? draw : null}
      <Text tone="muted">{line}</Text>
      <View style={styles.actions}>
        {access === 'ask' ? <Button label="Turn on camera" target="adult" onPress={onAllow} /> : null}
        {denied ? <Button label="Open Settings" variant={cameraFree ? 'quiet' : 'primary'} target="adult" onPress={onOpenSettings} /> : null}
        {access === 'unavailable' ? <Button label="Try again" target="adult" onPress={onAllow} /> : null}
      </View>
      {!denied && cameraFree ? <Text tone="muted">Or draw it without the camera.</Text> : null}
      {denied ? null : draw}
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
  row: { flexDirection: 'row' },
  half: { flex: 1 },
  screen: { flex: 1, backgroundColor: paperTheme.colors.backdrop },
})
