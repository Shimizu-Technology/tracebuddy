import { useEffect, useState } from 'react'
import { AccessibilityInfo, Image, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import type { PaperShot } from '../../data/paperKeepsake'
import { Button } from '../../ui/Button'
import { CaretLeftIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Point, Size } from './paperModel'
import { GlassButton, Pill } from './PaperControls'
import { paperTheme } from './paperTheme'

const { size, colors } = paperTheme

/**
 * Aiming the photo: the live camera with the guide hidden, a box the size of the page to fit the paper in,
 * and one big shutter. Back returns to the well-done card.
 */
export function SnapAim({ page, center, ready, busy, onShoot, onBack, onSkip }: {
  page: Size
  center: Point
  /** The camera is showing frames (or the Simulator's stand-in). */
  ready: boolean
  busy: boolean
  onShoot: () => void
  onBack: () => void
  onSkip?: () => void
}) {
  const insets = useSafeAreaInsets()
  const frame = { width: page.width + size.snapFrameOutset * 2, height: page.height + size.snapFrameOutset * 2 }
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <View pointerEvents="none" style={[styles.frame, {
        left: center.x - frame.width / 2, top: center.y - frame.height / 2, width: frame.width, height: frame.height,
      }]} />
      {onSkip ? (
        <View pointerEvents="box-none" style={[styles.top, styles.aimRow, {
          top: insets.top + theme.space.sm, left: insets.left + theme.space.lg, right: insets.right + theme.space.lg,
        }]}>
          <Pill text={ready ? 'Fit your paper in the box' : 'Starting the camera…'} announce style={styles.aimHint} />
          <Button label="Skip photo" variant="secondary" onPress={onSkip} />
        </View>
      ) : (
        <>
          <View pointerEvents="box-none" style={[styles.top, { top: insets.top + theme.space.sm, left: insets.left + theme.space.lg }]}>
            <GlassButton glyph={CaretLeftIcon} label="Back" onPress={onBack} style={styles.back} />
          </View>
          <Pill text="Fit your paper in the box" announce style={[styles.absolute, { top: insets.top + theme.space.sm * 2 }]} />
        </>
      )}
      <View pointerEvents="box-none" style={[styles.shutterDock, { paddingBottom: insets.bottom + theme.space.md }]}>
        <PressTarget accessibilityLabel="Take the photo" accessibilityHint={ready ? undefined : 'The camera is starting'} haptic
          disabled={!ready || busy} onPress={onShoot} style={[styles.shutter, (!ready || busy) && styles.dimmed]}>
          <View style={styles.shutterCore} />
        </PressTarget>
        <Text variant="label" style={styles.onCamera} importantForAccessibility="no" accessibilityElementsHidden>Snap</Text>
      </View>
    </View>
  )
}

/**
 * The photo just taken, shown whole, with Retake and Keep it. When keeping it failed, the photo stays with the reason
 * and Try again, which keeps the same photo.
 */
export function SnapReview({ shot, saving, keepFailed = false, keepUnconfirmed = false, onRetake, onKeep, onSkip }: {
  shot: PaperShot
  saving: boolean
  keepFailed?: boolean
  keepUnconfirmed?: boolean
  onRetake: () => void
  onKeep: () => void
  onSkip?: () => void
}) {
  const insets = useSafeAreaInsets()
  const [failed, setFailed] = useState(false)
  const { width, height } = useWindowDimensions()
  // Held sideways, the question and buttons move beside the photo so it keeps the full height.
  const wide = width > height
  const question = <Text variant="heading" accessibilityRole="header" style={[styles.onCamera, styles.center]}>Keep this photo?</Text>
  const actions = (
    <>
      {wide ? question : null}
      {keepFailed && !saving ? <KeepFailed wide={wide} optional={Boolean(onSkip)} unconfirmed={keepUnconfirmed} /> : null}
      {!keepUnconfirmed ? <Button label="Retake" variant="secondary" disabled={saving} onPress={onRetake} style={!wide && styles.action} /> : null}
      <Button label={saving ? 'Keeping…' : keepFailed ? 'Try again' : 'Keep it'} haptic disabled={saving || (failed && !keepUnconfirmed)} onPress={onKeep}
        style={!wide && styles.action} accessibilityHint="Saves the photo in My drawings" />
      {onSkip && !keepUnconfirmed ? <Button label="Skip photo" variant="secondary" disabled={saving} onPress={onSkip} style={!wide && styles.action} /> : null}
    </>
  )
  return (
    <View style={[StyleSheet.absoluteFill, styles.review, wide && styles.wide, {
      paddingTop: insets.top + theme.space.md,
      paddingBottom: insets.bottom + theme.space.md,
      paddingLeft: insets.left + theme.space.lg,
      paddingRight: insets.right + theme.space.lg,
    }]}>
      {wide ? null : question}
      <View style={[styles.photoArea, !wide && styles.photoAreaUpright]}>
        {failed ? (!keepUnconfirmed && <Text style={[styles.onCamera, styles.center]}>This photo couldn’t open. Take it again.</Text>) : (
          <Image source={{ uri: shot.uri }} resizeMode="contain" style={StyleSheet.absoluteFill}
            accessible accessibilityRole="image" accessibilityLabel="The photo of your drawing" onError={() => setFailed(true)} />
        )}
      </View>
      {/* At the largest text sizes the actions can be taller than the room left beside or under the photo: they
          scroll, so Retake and Keep it (or Try again) are always reachable. One ScrollView in both orientations, so
          turning the device doesn't remount the failure message (VoiceOver would announce it again). */}
      <ScrollView style={wide ? styles.side : styles.below} contentContainerStyle={wide ? styles.sideContent : styles.actions}>
        {actions}
      </ScrollView>
    </View>
  )
}

/** Announced once when it appears. It comes just before the buttons, so VoiceOver reads it, then Retake, then Try again. */
function KeepFailed({ wide, optional, unconfirmed }: { wide: boolean; optional: boolean; unconfirmed: boolean }) {
  const message = unconfirmed ? 'We couldn’t tell if the photo was kept. Tap Try again to check.'
    : optional ? 'Couldn’t keep the photo. Tap Try again or Retake.'
      : 'Couldn’t keep the photo. It’s still here: try again, or retake it.'
  useEffect(() => { AccessibilityInfo.announceForAccessibility(message) }, [message])
  return (
    <Text accessibilityLiveRegion="polite" style={[styles.onCamera, styles.center, !wide && styles.fullRow]}>{message}</Text>
  )
}

const styles = StyleSheet.create({
  absolute: { position: 'absolute' },
  frame: {
    position: 'absolute',
    borderRadius: size.frame.radius,
    borderWidth: size.frame.handleStroke,
    borderStyle: 'dashed',
    borderColor: colors.onCamera,
  },
  top: { position: 'absolute' },
  aimRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: theme.space.sm },
  aimHint: { flexShrink: 1 },
  // A child-sized target: children use this screen, unlike On paper's grown-up top buttons.
  back: { width: size.snapBack, height: size.snapBack },
  shutterDock: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', gap: theme.space.xs },
  shutter: {
    width: size.lockButton,
    height: size.lockButton,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.radius.full,
    borderWidth: size.shutterRing,
    borderColor: colors.onCamera,
    ...theme.floatingShadow,
  },
  shutterCore: {
    width: size.lockButton - size.shutterRing * 4,
    height: size.lockButton - size.shutterRing * 4,
    borderRadius: theme.radius.full,
    backgroundColor: colors.onCamera,
  },
  dimmed: { opacity: theme.opacity.disabled },
  onCamera: { color: colors.onCamera, textShadowColor: colors.scrim, textShadowRadius: theme.space.xs },
  center: { textAlign: 'center' },
  review: { backgroundColor: colors.backdrop, gap: theme.space.md },
  wide: { flexDirection: 'row' },
  side: { width: size.sideColumn, flexGrow: 0 },
  sideContent: { flexGrow: 1, justifyContent: 'center', gap: theme.space.md },
  photoArea: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  photoAreaUpright: { minHeight: size.reviewPhotoMin },
  // Upright: under the photo, as tall as its buttons until only the photo's minimum is left, then it scrolls.
  below: { flexGrow: 0, flexShrink: 1, alignSelf: 'center', width: '100%', maxWidth: size.cardMaxWidth },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.md },
  action: { flexGrow: 1 },
  fullRow: { width: '100%' },
})
