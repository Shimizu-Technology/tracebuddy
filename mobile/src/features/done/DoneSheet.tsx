import { useEffect, useRef, useState } from 'react'
import * as Haptics from 'expo-haptics'
import { router, useLocalSearchParams, useNavigation } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { AccessibilityInfo, ActivityIndicator, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import Animated, { Easing, FadeInDown, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withSpring, withTiming } from 'react-native-reanimated'

import { keepsakeStamps, toggleStamp } from '../../../../shared/finishFind'
import { KeepsakeStampIcon } from '../../../KeepsakeStamp'
import type { KeepsakeStamp } from '../../../finishFindModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { isDrawingListedInGallery, nextEditTime, openDrawingLease, readDrawing, saveDrawing } from '../../data/drawingLibrary'
import { Button } from '../../ui/Button'
import { Icon } from '../../ui/Icon'
import { CheckIcon, ImagesSquareIcon, SparkleIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { readReduceMotion, useReduceMotion } from '../../ui/useReduceMotion'
import { usePhotoExport } from '../draw/usePhotoExport'
import { DrawingThumbnail } from '../drawings/DrawingThumbnail'
import { singleItemReadStatus, singleItemViewState } from '../drawings/drawingsModel'
import type { SingleItemStatus } from '../drawings/drawingsModel'
import { PhotoSaveButton } from '../photos/PhotoSaveButton'
import { SendToReefButton } from '../reef/SendToReefButton'
import {
  doneSheetConfirmation,
  doneSheetLayout,
  finishConfirmationKey,
  finishDestinationPresentation,
  stampFailureFeedback,
} from './finishDestinationModel'
import type { FinishDestinationAvailability, StampFeedback } from './finishDestinationModel'

const celebration = FadeInDown.duration(260).reduceMotion(ReduceMotion.System)

type LoadedDone = {
  id: string
  attempt: number
  session: SavedPracticeSession | null
  status: Exclude<SingleItemStatus, 'loading'>
  availability: FinishDestinationAvailability
}

function leaveDone() {
  if (router.canGoBack?.() === false) router.replace?.('/drawings')
  else router.back()
}

export default function DoneSheet() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>()
  const [reloadToken, setReloadToken] = useState(0)
  // The loaded drawing counts only for the id it was read for: a new requested id shows loading, never the old one.
  const [loaded, setLoaded] = useState<LoadedDone>()
  const current = loaded?.id === sessionId && loaded.attempt === reloadToken ? loaded : undefined
  const session = loaded?.id === sessionId ? loaded.session : undefined
  const status: SingleItemStatus = current ? current.status : 'loading'
  const hapticPlayed = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    void Promise.all([
      readDrawing(sessionId),
      readReduceMotion(),
      isDrawingListedInGallery(sessionId).catch(() => false),
    ]).then(([saved, , listed]) => {
      if (!active) return
      const nextStatus = singleItemReadStatus({ ok: true, session: saved })
      const availability: FinishDestinationAvailability = listed ? 'in-my-drawings' : 'saved-only'
      setLoaded({ id: sessionId, attempt: reloadToken, session: saved, status: nextStatus, availability })
      if (saved && hapticPlayed.current !== sessionId) {
        hapticPlayed.current = sessionId
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined)
      }
    }).catch((error: unknown) => {
      if (!active) return
      const nextStatus = singleItemReadStatus({ ok: false, error })
      setLoaded({ id: sessionId, attempt: reloadToken, session: null, status: nextStatus, availability: 'saved-only' })
    })
    return () => { active = false }
  }, [reloadToken, sessionId])

  if (status === 'ready' && session && current) return <Keepsake key={session.sessionId} initial={session} availability={current.availability} />
  const view = singleItemViewState(status, 'drawing')
  return (
    <ScrollView contentContainerStyle={styles.state}>
      {view.kind === 'loading' ? (
        <View style={styles.stateGroup} accessibilityRole="progressbar" accessibilityLabel={view.label}>
          <ActivityIndicator color={theme.colors.ink} />
          <Text tone="muted">{view.label}</Text>
        </View>
      ) : view.kind !== 'ready' ? (
        <View style={styles.stateGroup}>
          <Text variant="heading" style={styles.center} accessibilityLiveRegion="polite">{view.title}</Text>
          <Text tone="muted" style={styles.center}>{view.detail}</Text>
          <View style={styles.stateActions}>
            {view.canRetry && (
              <Button label="Try again" target="adult" onPress={() => { setLoaded(undefined); setReloadToken((token) => token + 1) }} />
            )}
            <Button label={view.canRetry ? 'Keep drawing' : 'Go back'} target="adult" variant={view.canRetry ? 'secondary' : 'primary'} onPress={leaveDone} />
          </View>
        </View>
      ) : null}
    </ScrollView>
  )
}

function Keepsake({ initial, availability = 'in-my-drawings' }: { initial: SavedPracticeSession; availability?: FinishDestinationAvailability }) {
  const [session, setSession] = useState(initial)
  const [stamping, setStamping] = useState(false)
  const [stampFeedback, setStampFeedback] = useState<StampFeedback | null>(null)
  const stampWrite = useRef<Promise<boolean> | null>(null)
  // The drawing exactly as this sheet read it. A stamp is added only while it is still the saved drawing.
  const [lease] = useState(() => openDrawingLease(initial.sessionId, initial))
  const navigation = useNavigation()
  const { hold: photoSaveHold, saving, returnFocus, captureView } = usePhotoExport(session, { enabled: !stamping })
  const systemReduceMotion = useReducedMotion()
  const reduceMotion = useReduceMotion(systemReduceMotion)
  const window = useWindowDimensions()
  // On iPad the sheet is narrower than the window: lay out from the sheet's own size once it is known.
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null)
  const layout = doneSheetLayout({ width: frame?.width ?? window.width, height: frame?.height ?? window.height, fontScale: window.fontScale })
  const presentation = finishDestinationPresentation(reduceMotion, availability)
  const confirmationKey = finishConfirmationKey(initial)
  const [decision] = useState(() => doneSheetConfirmation.confirm(confirmationKey, reduceMotion, availability))
  const stampsDisabled = stampFeedback?.kind === 'deleted' || stampFeedback?.kind === 'changed'
  const flightDistance = layout.flightDistance

  const progress = useSharedValue(decision.animate ? 0 : 1)
  const badgePop = useSharedValue(decision.animate ? 0 : 1)
  const animated = useRef<string | null>(null)
  const announced = useRef<string | null>(null)

  useEffect(() => {
    if (reduceMotion) {
      progress.set(1)
      badgePop.set(1)
      return
    }
    if (decision.animate && animated.current !== confirmationKey) {
      animated.current = confirmationKey
      progress.set(withTiming(1, { duration: 520, easing: Easing.out(Easing.cubic) }))
      badgePop.set(withDelay(400, withSpring(1, theme.motion.spring)))
    }
  }, [badgePop, confirmationKey, decision.animate, progress, reduceMotion])

  useEffect(() => {
    if (announced.current === confirmationKey) return
    const message = decision.announce
    if (!message) return
    announced.current = confirmationKey
    if (typeof AccessibilityInfo.announceForAccessibilityWithOptions === 'function') {
      AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true })
    } else {
      AccessibilityInfo.announceForAccessibility(message)
    }
  }, [confirmationKey, decision.announce])

  usePreventRemove(stamping, ({ data }) => {
    void stampWrite.current?.then((saved) => { if (saved) navigation.dispatch(data.action) })
  })

  const enteringThumbStyle = useAnimatedStyle(() => {
    const t = progress.get()
    return {
      opacity: 0.85 + t * 0.15,
      transform: [
        { translateY: (1 - t) * -flightDistance },
        { scale: 1 + (1 - t) * 0.45 },
      ],
    }
  })

  const arrivedBadgeStyle = useAnimatedStyle(() => {
    const s = badgePop.get()
    return {
      opacity: s,
      transform: [{ scale: 0.72 + s * 0.28 }],
    }
  })

  async function pickStamp(stamp: KeepsakeStamp) {
    if (stampWrite.current || saving || stampsDisabled) return
    const nextStamp = toggleStamp(session.stamp, stamp)
    const stampAction = nextStamp === undefined ? 'remove' : 'add'
    const next = { ...session, stamp: nextStamp, updatedAt: nextEditTime(session.updatedAt) }
    setStamping(true)
    const write = saveDrawing(next, lease).catch(() => 'failed' as const)
    stampWrite.current = write.then((outcome) => outcome === 'saved')
    try {
      const outcome = await write
      if (outcome === 'saved') {
        doneSheetConfirmation.markPresented(finishConfirmationKey(next))
        setSession(next)
        setStampFeedback(null)
        const stampLabel = keepsakeStamps.find((item) => item.id === nextStamp)?.label
        AccessibilityInfo.announceForAccessibility(stampLabel ? `${stampLabel} stamp added.` : 'Stamp removed.')
      } else {
        const kind = outcome === 'deleted' || outcome === 'changed' ? outcome : 'failed'
        const feedback = stampFailureFeedback(kind, stamp, stampAction, availability)
        setStampFeedback(feedback)
        AccessibilityInfo.announceForAccessibility(`${feedback.title} ${feedback.detail}`)
      }
    } finally {
      stampWrite.current = null
      setStamping(false)
    }
  }

  return (
    <View style={styles.page}>
      {captureView}
      <ScrollView contentContainerStyle={[styles.content, layout.twoColumn && styles.contentWide]}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout
          if (width > 0 && height > 0 && (width !== frame?.width || height !== frame?.height)) setFrame({ width, height })
        }}>
        <Animated.View entering={reduceMotion ? undefined : celebration} style={styles.celebration}>
          <Icon glyph={SparkleIcon} />
          <Text accessibilityRole="header" variant="title" style={styles.heading}>You did it!</Text>
          <Icon glyph={SparkleIcon} />
        </Animated.View>

        <View style={[styles.body, layout.twoColumn && styles.bodyWide]}>
          <View style={[styles.visualColumn, layout.twoColumn && styles.columnHalf]}>
            <View style={styles.preview} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <DrawingThumbnail side={Math.max(1, layout.previewSide)} session={session} />
            </View>

            {stampsDisabled && stampFeedback ? (
              <View
                style={[styles.destinationCard, styles.destinationCardWarning]}
                accessible
                accessibilityLabel={`${stampFeedback.title} ${stampFeedback.detail}`}
              >
                <View style={styles.destinationCopy}>
                  <Text variant="body" style={styles.destinationTitle}>{stampFeedback.title}</Text>
                  <Text variant="small" tone="muted">{stampFeedback.detail}</Text>
                </View>
              </View>
            ) : availability === 'saved-only' ? (
              <View
                style={styles.destinationCard}
                accessible
                accessibilityLabel={`${presentation.statusLabel}. ${presentation.detailLabel}`}
              >
                <View style={styles.savedOnlyBadge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                  <Icon glyph={CheckIcon} size={18} />
                </View>
                <View style={styles.destinationCopy}>
                  <Text variant="body" style={styles.destinationTitle}>{presentation.statusLabel}</Text>
                  <Text variant="small" tone="muted">{presentation.detailLabel}</Text>
                </View>
              </View>
            ) : (
              <View
                style={styles.destinationCard}
                accessible
                accessibilityLabel={`${presentation.statusLabel}. ${presentation.detailLabel}`}
              >
                <View style={[styles.destinationSlot, { width: layout.destinationThumbSide, height: layout.destinationThumbSide }]}>
                  <Animated.View
                    style={[styles.enteringThumb, enteringThumbStyle]}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                  >
                    <DrawingThumbnail side={layout.destinationThumbSide} session={session} />
                  </Animated.View>
                  <Animated.View
                    style={[styles.arrivedBadge, arrivedBadgeStyle]}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                  >
                    <Icon glyph={CheckIcon} size={14} />
                  </Animated.View>
                </View>
                <View style={styles.destinationCopy}>
                  <View style={styles.destinationHeading}>
                    <Icon glyph={ImagesSquareIcon} size={20} />
                    <Text variant="body" style={styles.destinationTitle}>{presentation.statusLabel}</Text>
                  </View>
                  <Text variant="small" tone="muted">{presentation.detailLabel}</Text>
                </View>
              </View>
            )}
          </View>

          <View style={[styles.controlsColumn, layout.twoColumn && styles.columnHalf]}>
            <View style={styles.stampsSection}>
              <Text variant="label" tone="muted" style={styles.stampsLabel}>Add a stamp (optional)</Text>
              <View style={styles.stamps}>
                {keepsakeStamps.map(({ id, label }) => (
                  <PressTarget key={id} accessibilityLabel={`${label} stamp`} selected={session.stamp === id} disabled={stamping || saving || stampsDisabled}
                    onPress={() => void pickStamp(id)} style={[styles.stamp, session.stamp === id && styles.selected]}>
                    <KeepsakeStampIcon stamp={id} size={theme.icon.size + theme.space.xs} />
                  </PressTarget>
                ))}
              </View>
              {stampFeedback && stampFeedback.kind === 'failed' && (
                <View style={styles.stampError}>
                  <Text variant="label" style={styles.stampErrorTitle}>{stampFeedback.title}</Text>
                  <Text variant="small" tone="muted" style={styles.stampErrorDetail}>{stampFeedback.detail}</Text>
                  {stampFeedback.canRetry && (
                    <Button label="Try again" target="adult" variant="secondary" disabled={stamping || saving}
                      onPress={() => void pickStamp(stampFeedback.stamp)} />
                  )}
                </View>
              )}
            </View>

            <View style={[styles.next, layout.stackedActions && styles.stacked]}>
              <Button label="Keep drawing" variant="secondary" onPress={() => router.back()} style={styles.action} disabled={stamping} />
              <Button label="Draw another" variant="primary" haptic onPress={() => router.dismissTo('/')} style={styles.action} disabled={stamping} />
            </View>

            {!stampsDisabled && <SendToReefButton saved={session} reduceMotion={reduceMotion} disabled={stamping || saving} />}

            <View style={styles.exportSection}>
              <PhotoSaveButton ref={returnFocus} hold={photoSaveHold} busy={saving} disabled={stamping} style={styles.secondaryExport} />
            </View>
          </View>
        </View>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { width: '100%', maxWidth: theme.sample.maxContentWidth, alignSelf: 'center', padding: theme.space.lg, paddingTop: theme.space.xl, gap: theme.space.md },
  contentWide: { maxWidth: 860 },
  state: { flexGrow: 1, padding: theme.space.lg, paddingTop: theme.space.xl, justifyContent: 'center', alignItems: 'center' },
  stateGroup: { alignItems: 'center', justifyContent: 'center', gap: theme.space.md, maxWidth: theme.sample.maxContentWidth },
  stateActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
  center: { textAlign: 'center' },
  celebration: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: theme.space.md },
  heading: { fontFamily: theme.fontFamily[800], textAlign: 'center', flexShrink: 1 },
  body: { gap: theme.space.md },
  bodyWide: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.space.xl },
  columnHalf: { flex: 1, minWidth: 0 },
  visualColumn: { alignItems: 'center', gap: theme.space.md },
  controlsColumn: { gap: theme.space.md },
  preview: { alignSelf: 'center', overflow: 'hidden', borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface, ...theme.floatingShadow },
  destinationCard: {
    width: '100%', flexDirection: 'row', alignItems: 'center', gap: theme.space.md,
    padding: theme.space.md, borderRadius: theme.radius.tile,
    backgroundColor: theme.pastels.mint, borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis,
  },
  destinationCardWarning: {
    backgroundColor: theme.pastels.butter,
  },
  destinationSlot: {
    position: 'relative', alignItems: 'center', justifyContent: 'center',
    borderRadius: theme.space.md, backgroundColor: theme.colors.surface,
    borderColor: theme.colors.hairline, borderWidth: 1,
  },
  enteringThumb: { borderRadius: theme.space.sm, overflow: 'hidden' },
  arrivedBadge: {
    position: 'absolute', right: -theme.space.xs, bottom: -theme.space.xs,
    width: 22, height: 22, borderRadius: theme.radius.full,
    backgroundColor: theme.pastels.butter, borderColor: theme.colors.ink, borderWidth: 1.5,
    alignItems: 'center', justifyContent: 'center',
  },
  savedOnlyBadge: {
    width: 36, height: 36, borderRadius: theme.radius.full,
    backgroundColor: theme.pastels.butter, borderColor: theme.colors.ink, borderWidth: 1.5,
    alignItems: 'center', justifyContent: 'center',
  },
  destinationCopy: { flex: 1, minWidth: 0, gap: 2 },
  destinationHeading: { flexDirection: 'row', alignItems: 'center', gap: theme.space.xs, flexWrap: 'wrap' },
  destinationTitle: { fontFamily: theme.fontFamily[800], flexShrink: 1 },
  stampsSection: { gap: theme.space.xs },
  stampsLabel: { textAlign: 'center' },
  stamps: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: theme.space.xs },
  stamp: {
    width: theme.target.child, height: theme.target.child, alignItems: 'center', justifyContent: 'center',
    backgroundColor: theme.colors.background, borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis, borderRadius: theme.space.lg,
  },
  selected: { backgroundColor: theme.pastels.peach, borderColor: theme.colors.ink },
  stampError: {
    alignItems: 'center', gap: theme.space.xs, padding: theme.space.md, marginTop: theme.space.xs,
    borderRadius: theme.radius.tile, backgroundColor: theme.pastels.butter,
    borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis,
  },
  stampErrorTitle: { fontFamily: theme.fontFamily[800], textAlign: 'center' },
  stampErrorDetail: { textAlign: 'center' },
  next: { flexDirection: 'row', gap: theme.space.sm },
  stacked: { flexDirection: 'column' },
  action: { flexGrow: 1 },
  exportSection: { alignItems: 'stretch' },
  secondaryExport: {
    backgroundColor: theme.colors.background,
    borderColor: theme.colors.hairline,
    borderWidth: theme.border.emphasis,
  },
})
