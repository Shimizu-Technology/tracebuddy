import { useCallback, useMemo } from 'react'
import { StyleSheet, View } from 'react-native'
import type { AccessibilityActionEvent, ViewStyle } from 'react-native'
import { Image } from 'expo-image'
import { GestureDetector } from 'react-native-gesture-handler'
import Animated, { useAnimatedStyle, withTiming } from 'react-native-reanimated'
import type { AnimatedStyle, SharedValue } from 'react-native-reanimated'
import { SvgXml } from 'react-native-svg'

import { theme } from '../../ui/theme'
import { accessibilityPose, guideAccessibilityActions, pageBox } from './guideMotion'
import { fitArt, lightLinesSvg } from './paperModel'
import type { Point, Size } from './paperModel'
import type { PaperPicture } from './paperPicture'
import { paperTheme } from './paperTheme'
import type { SetupEdit } from './setupTracker'
import { readPose, syncRenderScale } from './syncedValue'
import type { GuideSync } from './syncedValue'
import { useGuideGesture } from './useGuideGesture'
import type { SceneLiftValues } from './useSceneLift'

const cameraLimits = paperTheme.scale

/** The guide's shared values, for worklets. JS code reads and writes them through GuideSync (syncedValue.ts). */
export type GuideValues = {
  x: SharedValue<number>
  y: SharedValue<number>
  scale: SharedValue<number>
  rotation: SharedValue<number>
  opacity: SharedValue<number>
}

type VisualProps = {
  picture: PaperPicture
  guideSvg: string
  values: GuideValues
  /** Scale the picture is currently laid out at, so it redraws sharp after each gesture. */
  renderScale: SharedValue<number>
  /** The fitted page at scale 1, and its resting center in stage coordinates. */
  page: Size
  center: Point
  locked: boolean
  lightLines: boolean
  mirror: boolean
  reduceMotion: boolean
}

/** Visual art and frame inside the lifted camera scene (pointer-events none). */
export function GuideLayer({ picture, guideSvg, values, renderScale, page, center, locked, lightLines, mirror, reduceMotion }: VisualProps) {
  const { x, y, scale, rotation, opacity } = values
  const art = fitArt(page, picture.aspect)

  const artStyle = useAnimatedStyle(() => {
    const laidOut = Math.max(paperTheme.scale.min, renderScale.get())
    const width = art.width * laidOut
    const height = art.height * laidOut
    const ratio = scale.get() / laidOut
    return {
      left: center.x - width / 2,
      top: center.y - height / 2,
      width,
      height,
      opacity: opacity.get(),
      transform: [
        { translateX: x.get() },
        { translateY: y.get() },
        { rotate: `${rotation.get()}deg` },
        { scaleX: mirror ? -ratio : ratio },
        { scaleY: ratio },
      ],
    }
  }, [art.height, art.width, center.x, center.y, mirror])

  // The frame resizes instead of scaling, so its line and handles keep the same weight at any size.
  const frameStyle = useAnimatedStyle(() => pageBox(
    page,
    center,
    { x: x.get(), y: y.get(), scale: scale.get(), rotation: rotation.get() },
    paperTheme.size.frame.outset,
  ), [center.x, center.y, page.height, page.width])

  const frameVisibility = useAnimatedStyle(() => ({
    opacity: reduceMotion ? (locked ? 0 : 1) : withTiming(locked ? 0 : 1, { duration: theme.motion.press.duration }),
  }), [locked, reduceMotion])

  const xml = useMemo(() => lightLines ? lightLinesSvg(guideSvg) : guideSvg, [guideSvg, lightLines])

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} collapsable={false}>
      <Animated.View pointerEvents="none" style={[styles.art, artStyle]}>
        {picture.kind === 'drawing'
          ? <SvgXml xml={xml} width="100%" height="100%" />
          : <Image source={{ uri: picture.uri }} contentFit="contain" cachePolicy="memory" style={styles.fill} />}
      </Animated.View>
      <Animated.View pointerEvents="none" style={[styles.frameBox, frameStyle, frameVisibility]}>
        <View style={styles.frame} />
        <View style={[styles.handle, styles.topLeft]} />
        <View style={[styles.handle, styles.bottomRight]} />
      </Animated.View>
    </View>
  )
}

type TouchProps = {
  pictureName: string
  values: GuideValues
  guide: GuideSync
  renderScale: SharedValue<number>
  page: Size
  center: Point
  stage: Size
  locked: boolean
  gestureActive: SharedValue<number>
  lift: SceneLiftValues
  /** The lift as a style, for the VoiceOver box. */
  sceneStyle: AnimatedStyle<ViewStyle>
  onGestureStart: () => SetupEdit | null
  onGestureEnd: (edit?: SetupEdit | null) => void
  onAdjust: () => void
}

/**
 * Full-screen touch and VoiceOver surface sitting above the lifted camera+guide scene and below chrome.
 * Keeping the GestureDetector in unlifted screen space keeps corner handles and two-finger gestures
 * reachable even when More temporarily scales the scene down, and avoids transform feedback loops. Only the
 * VoiceOver box moves with the scene and the guide's pose, so its focus ring stays on the guide.
 */
export function GuideTouchLayer({ pictureName, values, guide, renderScale, page, center, stage, locked, gestureActive, lift, sceneStyle, onGestureStart, onGestureEnd, onAdjust }: TouchProps) {
  const { x, y, scale, rotation } = values
  const onEnd = useCallback((edit?: SetupEdit | null) => {
    syncRenderScale(renderScale, scale)
    onGestureEnd(edit)
  }, [onGestureEnd, renderScale, scale])
  const gesture = useGuideGesture({
    values,
    rest: center,
    stage,
    handlePage: page,
    limits: cameraLimits,
    enabled: !locked,
    active: gestureActive,
    lift,
    onStart: onGestureStart,
    onEnd,
  })

  // The box covers the guide where it is now (moved, resized, turned); `sceneStyle` adds More's lift on top.
  const boxStyle = useAnimatedStyle(() => pageBox(
    page,
    center,
    { x: x.get(), y: y.get(), scale: scale.get(), rotation: rotation.get() },
    0,
  ), [center.x, center.y, page.height, page.width])

  function onAccessibilityAction(event: AccessibilityActionEvent) {
    if (locked) return
    const next = accessibilityPose(readPose(guide), event.nativeEvent.actionName, cameraLimits)
    guide.scale.write(next.scale)
    guide.rotation.write(next.rotation)
    syncRenderScale(renderScale, scale)
    onAdjust()
  }

  return (
    <GestureDetector gesture={gesture}>
      <View style={StyleSheet.absoluteFill} collapsable={false}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, sceneStyle]}>
          <Animated.View
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel={`${pictureName} picture`}
            accessibilityHint={locked ? 'Locked.' : 'Drag to move, pinch to resize, twist to turn. Swipe up or down to change the size; more actions are in the actions rotor.'}
            accessibilityActions={locked ? [] : guideAccessibilityActions}
            onAccessibilityAction={onAccessibilityAction}
            style={[styles.accessibilityBox, boxStyle]}
          />
        </Animated.View>
      </View>
    </GestureDetector>
  )
}

const { frame } = paperTheme.size
const handleOffset = -frame.handle / 2 - frame.handleStroke / 2

const styles = StyleSheet.create({
  fill: { width: '100%', height: '100%' },
  art: { position: 'absolute' },
  frameBox: { position: 'absolute' },
  frame: {
    ...StyleSheet.absoluteFill,
    borderWidth: frame.stroke,
    borderStyle: 'dashed',
    borderColor: paperTheme.colors.frame,
    borderRadius: frame.radius,
  },
  handle: {
    position: 'absolute',
    width: frame.handle + frame.handleStroke,
    height: frame.handle + frame.handleStroke,
    borderRadius: theme.radius.full,
    borderWidth: frame.handleStroke,
    borderColor: paperTheme.colors.frame,
    backgroundColor: theme.colors.surface,
    ...theme.floatingShadow,
  },
  topLeft: { left: handleOffset, top: handleOffset },
  bottomRight: { right: handleOffset, bottom: handleOffset },
  accessibilityBox: { position: 'absolute' },
})
