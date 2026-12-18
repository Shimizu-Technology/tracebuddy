import { useCallback, useEffect, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import type { AccessibilityActionEvent, StyleProp, ViewStyle } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'

import { Icon } from '../../ui/Icon'
import { SunDimIcon, SunIcon } from '../../ui/icons'
import { theme } from '../../ui/theme'
import { createGestureSessionHost } from './gestureSession'
import { fadeFromTrack, fadePercent, stepFade, trackFraction } from './paperModel'
import { paperTheme } from './paperTheme'

/**
 * The fade a saved setup was just restored to. A shared value written from JS still reads as the old one until the
 * UI thread applies the write, so a restore passes its fade here instead of having the slider read it back.
 * `opacity` is null when nothing was restored since the last edit: the shared value is up to date then.
 */
export type FadeSync = { readonly key: number; readonly opacity: number | null }

type Props<TEdit = unknown> = {
  opacity: SharedValue<number>
  /** A new key means the fade was replaced from outside the slider, so the spoken value catches up. */
  fadeSync: FadeSync
  /** A drag started: the fade is being edited, so a flush before it ends (background, exit, turn) must save it. */
  onChangeStart?: () => TEdit
  onChangeEnd: (edit?: TEdit) => void
  onStep?: () => void
  style?: StyleProp<ViewStyle>
}

const { fader } = paperTheme.size

/** Picture fade: up for a stronger picture, down for a fainter one. Always on screen while unlocked. */
export function FadeSlider<TEdit = unknown>({ opacity, fadeSync, onChangeStart, onChangeEnd, onStep, style }: Props<TEdit>) {
  const trackHeight = useSharedValue(1)
  const sessionGen = useSharedValue(0)
  const nextGestureId = useSharedValue(0)
  const activeGestureId = useSharedValue(0)
  const activeGestureGen = useSharedValue(0)
  const [sessions] = useState(() => createGestureSessionHost<TEdit>())
  const [percent, setPercent] = useState(() => fadePercent(fadeSync.opacity ?? opacity.get()))
  const [syncedKey, setSyncedKey] = useState(fadeSync.key)
  if (syncedKey !== fadeSync.key) {
    setSyncedKey(fadeSync.key)
    if (fadeSync.opacity !== null) setPercent(fadePercent(fadeSync.opacity))
  }

  // Pair each drag's begin/finalize by (sessionGen, gestureSeq), and retire any open drag on unmount or
  // callback change so delayed bridge callbacks never update an unmounted slider or consume a newer drag.
  useEffect(() => {
    const gen = sessionGen.get() + 1
    sessionGen.set(gen)
    const retire = sessions.activate(gen, nextGestureId.get(), onChangeStart, onChangeEnd)
    return () => {
      const uiSeq = activeGestureId.get()
      const hadUiDrag = uiSeq !== 0 && activeGestureGen.get() === gen
      if (hadUiDrag) {
        activeGestureId.set(0)
        activeGestureGen.set(0)
      }
      retire(nextGestureId.get())
    }
  }, [activeGestureGen, activeGestureId, nextGestureId, onChangeEnd, onChangeStart, sessionGen, sessions])

  const handleStart = useCallback((gen: number, seq: number) => {
    sessions.start(gen, seq)
  }, [sessions])

  const handleSettle = useCallback((gen: number, seq: number) => {
    sessions.settle(gen, seq, () => setPercent(fadePercent(opacity.get())))
  }, [opacity, sessions])

  const gesture = useMemo(() => {
    return Gesture.Pan()
      .minDistance(0)
      .onBegin((event) => {
        const previousSeq = activeGestureId.get()
        const previousGen = activeGestureGen.get()
        if (previousSeq !== 0) scheduleOnRN(handleSettle, previousGen, previousSeq)
        const gen = sessionGen.get()
        const seq = nextGestureId.get() + 1
        nextGestureId.set(seq)
        activeGestureId.set(seq)
        activeGestureGen.set(gen)
        opacity.set(fadeFromTrack(event.y, trackHeight.get()))
        scheduleOnRN(handleStart, gen, seq)
      })
      .onChange((event) => {
        if (activeGestureId.get() !== 0) opacity.set(fadeFromTrack(event.y, trackHeight.get()))
      })
      .onFinalize(() => {
        const seq = activeGestureId.get()
        const gen = activeGestureGen.get()
        if (seq === 0) return
        activeGestureId.set(0)
        activeGestureGen.set(0)
        scheduleOnRN(handleSettle, gen, seq)
      })
  }, [activeGestureGen, activeGestureId, handleSettle, handleStart, nextGestureId, opacity, sessionGen, trackHeight])

  const fillStyle = useAnimatedStyle(() => ({ height: `${trackFraction(opacity.get()) * 100}%` }))
  const knobStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -trackFraction(opacity.get()) * trackHeight.get() + fader.knob / 2 }],
  }))

  function onAccessibilityAction(event: AccessibilityActionEvent) {
    if (!sessions.isAlive()) return
    const direction = event.nativeEvent.actionName === 'increment' ? 1 : -1
    const next = stepFade(opacity.get(), direction)
    opacity.set(next)
    setPercent(fadePercent(next))
    onStep?.()
  }

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Picture fade"
      accessibilityHint="Swipe up for a stronger picture, down for a fainter one."
      accessibilityValue={{ min: Math.round(paperTheme.fade.min * 100), max: 100, now: percent, text: `${percent} percent` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={onAccessibilityAction}
      style={[styles.pill, style]}
    >
      <Icon glyph={SunIcon} />
      <GestureDetector gesture={gesture}>
        <View style={styles.trackArea} onLayout={(event) => trackHeight.set(Math.max(1, event.nativeEvent.layout.height))}>
          <View style={styles.track}>
            <Animated.View style={[styles.fill, fillStyle]} />
          </View>
          <Animated.View style={[styles.knob, knobStyle]} />
        </View>
      </GestureDetector>
      <Icon glyph={SunDimIcon} tone="muted" />
    </View>
  )
}

const styles = StyleSheet.create({
  pill: {
    width: fader.width,
    alignItems: 'center',
    paddingVertical: theme.space.md,
    gap: theme.space.sm,
    borderRadius: theme.radius.full,
    backgroundColor: paperTheme.colors.glass,
    ...theme.floatingShadow,
  },
  trackArea: { flex: 1, alignSelf: 'stretch', alignItems: 'center', marginVertical: fader.knob / 2 },
  track: {
    flex: 1,
    width: fader.track,
    borderRadius: theme.radius.full,
    backgroundColor: paperTheme.colors.track,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  fill: { width: '100%', backgroundColor: theme.colors.ink },
  knob: {
    position: 'absolute',
    bottom: 0,
    width: fader.knob,
    height: fader.knob,
    borderRadius: theme.radius.full,
    borderWidth: paperTheme.size.ring,
    borderColor: theme.colors.ink,
    backgroundColor: theme.colors.surface,
    ...theme.floatingShadow,
  },
})
