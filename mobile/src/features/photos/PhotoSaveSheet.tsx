import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentRef, ReactNode, Ref } from 'react'
import { AccessibilityInfo, ActivityIndicator, Linking, Modal, Platform, ScrollView, StyleSheet, View, findNodeHandle, useWindowDimensions } from 'react-native'
import type { ModalProps, Text as NativeText, View as NativeView } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import KeepsakeEscape from '../../../KeepsakeEscape'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { isPhotoSaveBusy } from './photoSaveFlow'
import type { PhotoSaveFlow, PhotoSaveState } from './photoSaveFlow'
import { createSheetDismissal } from './sheetDismissal'
import { createSheetFocus } from './sheetFocus'

const orientations: ModalProps['supportedOrientations'] = ['portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right']

/** The decision preview reports here once the actual picture has fully loaded, or failed to. */
export type PhotoPreviewEvents = { onReady: () => void; onError: () => void }

// The decision names the libraries that can sync a copy off the device on this platform.
const syncNote = Platform.OS === 'android'
  ? 'If Google Photos or another photo app backs up this device’s photos, the copy can leave this device.'
  : 'If iCloud Photos or another photo app syncs this library, the copy can leave this device.'

// Shown when Settings can't be opened from here.
const settingsDirections = Platform.OS === 'android'
  ? 'Settings didn’t open. Open the Settings app, then Apps, TraceBuddy, Permissions, and allow Photos and videos or Storage.'
  : 'Settings didn’t open. Open the Settings app, scroll to TraceBuddy, tap Photos, and choose Add Photos Only.'

const working = {
  access: 'Checking Photos access…',
  preparing: 'Getting the picture ready…',
  saving: 'Saving a copy to Photos…',
} as const

// Keep a failed Settings attempt local to this visit to the permission screen.
function PhotosSettings() {
  const [settingsHelp, setSettingsHelp] = useState(false)
  return <>
    <Button label="Open Settings" target="adult" variant="quiet" style={styles.quiet}
      onPress={() => void Linking.openSettings().catch(() => setSettingsHelp(true))} />
    {settingsHelp ? <Text accessibilityLiveRegion="polite">{settingsDirections}</Text> : null}
  </>
}

/** The grown-up question, the decision with the actual picture and destination, and every outcome. */
export function PhotoSaveSheet({ state, flow, title, revision, renderPreview, sheetRef, presentation = null, onDismissed }: {
  state: PhotoSaveState
  flow: PhotoSaveFlow
  title: string
  /** The revision on screen; the preview's readiness counts only for it. */
  revision: string | null
  renderPreview: (side: number, events: PhotoPreviewEvents) => ReactNode
  /** The sheet's own view: Android watches the focus of the window it is in. */
  sheetRef?: Ref<NativeView>
  /** The current presentation (usePhotoSave): reported back once this sheet's Modal for it is actually gone. */
  presentation?: number | null
  /** The Modal of presentation `token` is gone, so focus can go back to the Save button and outer handlers resume. */
  onDismissed?: (token: number) => void
}) {
  const insets = useSafeAreaInsets()
  const { width, height } = useWindowDimensions()
  const reduceMotion = useReduceMotion()
  const heading = useRef<ComponentRef<typeof NativeText>>(null)
  const wide = width > height
  const preview = Math.max(120, Math.min(280, wide ? height * 0.5 : width - 96, wide ? width * 0.36 : height * 0.32))
  // The picture sits inside the rounded frame, never clipped by it: every corner of the export shows.
  const picture = preview - 2 * previewInset
  const open = state.step !== 'idle'
  // Focus moves only when the heading itself changes (a new step), never for a new question under the same heading,
  // so an unchanged heading is not re-read and doesn't cut off the announcement below.
  const focusKey = state.step === 'working' ? state.phase : state.step === 'decide' && state.preview === 'failed' ? 'decide-failed' : state.step

  // Move VoiceOver and TalkBack to each new step's heading so the grown-up hears where they are: the first once the
  // Modal is actually presented (onShow), each later one in the frame after it commits, never a stale one (sheetFocus).
  // An Android question that becomes answerable after onShow is announced once instead of appearing silently.
  const [sheetFocus] = useState(() => createSheetFocus({
    frame: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
    announce: (text) => AccessibilityInfo.announceForAccessibility(text),
  }))
  const reveal = state.step === 'challenge' && !state.wrong ? { flowId: state.flowId, ready: state.watched, text: state.question.text.replace('+', 'plus') } : null
  // Every commit, before any native callback such as onShow can run; the controller ignores what didn't change.
  useLayoutEffect(() => {
    sheetFocus.committed({ open, key: focusKey, reveal }, () => {
      const node = findNodeHandle(heading.current)
      if (node) AccessibilityInfo.setAccessibilityFocus(node)
    })
  })
  useLayoutEffect(() => () => sheetFocus.unmounted(), [sheetFocus])

  // Which presentations this Modal instance showed, each reported once when it is gone (sheetDismissal): iOS
  // onDismiss, elsewhere the frame after the close, or this instance unmounting first (the 1.x sheet moving into the
  // keepsake), whose onDismiss would otherwise never arrive. Bound at close, so a later presentation is never
  // mistaken for one whose dismissal lands late.
  const dismissedTo = useRef(onDismissed)
  useEffect(() => { dismissedTo.current = onDismissed })
  const [dismissal] = useState(createSheetDismissal)
  const report = useCallback((token: number) => dismissedTo.current?.(token), [])
  useEffect(() => {
    if (!dismissal.committed(open, presentation, Platform.OS === 'ios', report)) return
    const frame = requestAnimationFrame(() => dismissal.frame(report))
    return () => cancelAnimationFrame(frame)
  }, [dismissal, open, presentation, report])
  useEffect(() => () => dismissal.unmounted(report), [dismissal, report])
  const nativeDismissed = useCallback(() => dismissal.nativeDismissed(report), [dismissal, report])

  // Each replacement question is announced exactly once, by its id.
  const announced = useRef<number | null>(null)
  const question = state.step === 'challenge' ? state.question : null
  const wrong = state.step === 'challenge' && state.wrong
  useEffect(() => {
    if (!question || !wrong || announced.current === question.id) return
    announced.current = question.id
    AccessibilityInfo.announceForAccessibility(`That isn’t right, so nothing was saved. Try this one: ${question.text.replace('+', 'plus')}`)
  }, [question, wrong])

  const cancel = () => flow.end('cancel')
  const close = () => flow.dismiss()
  // Escape, the Android back button and the VoiceOver escape gesture cancel an open step or close a result.
  const escape = () => { if (isPhotoSaveBusy(state)) cancel(); else close() }
  const back = <Button label="Back to my drawing" target="adult" onPress={close} />
  // Web: Escape answers the topmost sheet first (outer keepsake handlers stand down while it is open).
  const latestEscape = useRef(escape)
  useEffect(() => { latestEscape.current = escape })
  useEffect(() => {
    if (Platform.OS !== 'web' || !open) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') latestEscape.current() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  function body() {
    switch (state.step) {
      case 'idle': return null
      case 'unavailable': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Save to Photos isn’t available here</Text>
        <Text tone="muted">This version of TraceBuddy can’t save to Photos. Your drawing is still in My drawings.</Text>
        {back}
      </>
      case 'preparing': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Saving your drawing first…</Text>
        <ActivityIndicator color={theme.colors.ink} />
        <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />
      </>
      case 'challenge': {
        // Android: until the sheet's window is watched with focus, the question isn't shown and no answer counts.
        // The slots keep their place, so nothing moves when it appears.
        const ready = state.watched
        return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Grown-ups only</Text>
        <Text tone="muted">A grown-up answers this before a copy goes to Photos.</Text>
        <Text variant="title" style={styles.question} accessibilityLabel={ready ? state.question.text.replace('+', 'plus') : 'Getting the question ready'}>{ready ? state.question.text : 'One moment…'}</Text>
        {/* Always laid out, shown only after a wrong answer, so the choices never move (announced above, not live). */}
        <Text style={[styles.wrong, !state.wrong && styles.reserved]} accessibilityElementsHidden={!state.wrong}
          importantForAccessibility={state.wrong ? 'auto' : 'no-hide-descendants'}>That isn’t right, so nothing was saved. Try this one.</Text>
        {/* Four slots stay mounted across questions, so focus stays put; a press is checked against its question id,
            so one that lands after the question changed is ignored. */}
        <View style={styles.choices}>
          {state.question.choices.map((choice, slot) => {
            const questionId = state.question.id
            // A slot of its own keeps each answer's width and place, whatever Button's own minimum is.
            return <View key={`answer-${slot}`} style={[styles.choiceSlot, !ready && styles.reserved]} accessibilityElementsHidden={!ready}
              importantForAccessibility={ready ? 'auto' : 'no-hide-descendants'}>
              <Button label={String(choice)} target="adult" variant="secondary" style={styles.choice} disabled={!ready}
                onPress={() => void flow.answer(questionId, choice)} />
            </View>
          })}
        </View>
        <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />
      </>
      }
      case 'opening': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">One moment…</Text>
        <ActivityIndicator color={theme.colors.ink} />
        <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />
      </>
      case 'decide': {
        const flowId = state.flowId
        const shown = revision
        const events: PhotoPreviewEvents = {
          onReady: () => { if (shown) flow.previewReady(flowId, shown) },
          onError: () => flow.previewFailed(flowId),
        }
        const failed = state.preview === 'failed'
        return <View style={styles.decision}>
          <Text ref={heading} variant="heading" accessibilityRole="header">{failed ? 'The picture didn’t load' : 'Save this picture to Photos?'}</Text>
          <View style={[styles.decision, wide && styles.wideDecision]}>
          <View accessible accessibilityRole="image" accessibilityLabel={failed ? 'The picture could not load' : `The picture to save: ${title}`}
            accessibilityState={{ busy: state.preview === 'loading' }} style={[styles.preview, { width: preview, height: preview }]}>
            {/* Keyed by flow and revision, so a new picture never inherits an earlier picture's readiness. */}
            {failed ? null : <View key={`${flowId}-${shown}`}>{renderPreview(picture, events)}</View>}
          </View>
          <View style={[styles.details, wide && styles.wideDetails]}>
            {failed ? <Text tone="muted">Nothing was saved. Cancel, then hold Save to Photos to try again. Your drawing stays in My drawings.</Text> : <>
              <View style={styles.facts}>
                <Text><Text style={styles.strong}>Picture: </Text>{title}</Text>
                <Text><Text style={styles.strong}>Goes to: </Text>Photos on this device</Text>
              </View>
              <Text tone="muted">
                {syncNote} Once a copy is in Photos, TraceBuddy can’t take it back. Your drawing stays in My drawings.
              </Text>
              {/* Disabled until this flow's preview of this same picture has fully loaded. */}
              <Button label={state.preview === 'ready' ? 'Save to Photos' : 'Loading the picture…'} target="adult" disabled={state.preview !== 'ready'}
                onPress={() => void flow.decide(flowId)} />
            </>}
            <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />
          </View>
          </View>
        </View>
      }
      case 'working': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">{working[state.phase]}</Text>
        <ActivityIndicator color={theme.colors.ink} />
        <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />
      </>
      case 'denied': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Photos access is off</Text>
        <Text tone="muted">TraceBuddy can’t save to Photos until a grown-up allows it in Settings. Nothing was saved, and your drawing is still in My drawings.</Text>
        {back}
        <PhotosSettings />
      </>
      case 'saved': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Saved to Photos</Text>
        <Text tone="muted">A copy of {title} is in Photos. Your drawing is still in My drawings.</Text>
        <Button label="Done" target="adult" onPress={close} />
      </>
      case 'failed': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Could not save to Photos</Text>
        <Text tone="muted">Your drawing is still in My drawings. Hold Save to Photos to try again.</Text>
        {back}
      </>
      case 'stopped': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Nothing was saved</Text>
        <Text tone="muted">The save stopped because the picture changed or TraceBuddy was interrupted. Hold Save to Photos to start again.</Text>
        {back}
      </>
      case 'maybe-saved': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Save stopped</Text>
        <Text tone="muted">The copy was already on its way, so it may be in Photos. Check Photos, and delete it there if you don’t want it.</Text>
        {back}
      </>
    }
  }

  return (
    <Modal visible={open} transparent animationType={reduceMotion ? 'none' : 'fade'} presentationStyle="overFullScreen" supportedOrientations={orientations}
      onRequestClose={escape} onShow={() => sheetFocus.shown()}
      onDismiss={Platform.OS === 'ios' ? nativeDismissed : undefined}>
      <View style={[styles.backdrop, { paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }]}>
        <View ref={sheetRef} collapsable={false} style={styles.sheet} accessibilityViewIsModal
          onAccessibilityEscape={escape}>
          {open ? <KeepsakeEscape onEscape={escape} /> : null}
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">{body()}</ScrollView>
        </View>
      </View>
    </Modal>
  )
}

// Border plus a padding past the rounded corner's curve (radius × (1 − 1/√2) ≈ 0.3 × radius), so nothing is clipped.
const previewInset = theme.border.emphasis + Math.ceil(theme.radius.tile * 0.3)

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(23,32,51,0.45)', justifyContent: 'center', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 720, maxHeight: '100%', padding: theme.space.md },
  content: {
    gap: theme.space.md, padding: theme.space.xl, borderRadius: theme.radius.sheet, backgroundColor: theme.colors.background,
  },
  question: { textAlign: 'center' },
  wrong: { color: theme.colors.ink, fontFamily: theme.fontFamily[800], textAlign: 'center' },
  reserved: { opacity: 0 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, justifyContent: 'center' },
  choiceSlot: { flexBasis: 96, minWidth: 96, flexGrow: 1 },
  choice: { alignSelf: 'stretch' },
  quiet: { borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis },
  decision: { gap: theme.space.md },
  wideDecision: { flexDirection: 'row', alignItems: 'center' },
  preview: { alignSelf: 'center', alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile,
    backgroundColor: theme.colors.surface, borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis },
  details: { gap: theme.space.md },
  wideDetails: { flex: 1 },
  facts: { gap: theme.space.xs },
  strong: { fontFamily: theme.fontFamily[800] },
})
