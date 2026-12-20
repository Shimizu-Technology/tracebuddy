import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentRef } from 'react'
import { AccessibilityInfo, ActivityIndicator, Modal, Platform, ScrollView, StyleSheet, View, findNodeHandle } from 'react-native'
import type { ModalProps, Text as NativeText } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import KeepsakeEscape from '../../../KeepsakeEscape'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { createSheetFocus } from '../photos/sheetFocus'
import { isRecoveryDecision, recentlyDeletedNote, removalProblemText, removalText } from './removalFlow'
import type { RemovalAction } from './removalFlow'
import type { RemovalCheck } from './useRemovalCheck'

const orientations: ModalProps['supportedOrientations'] = ['portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right']

/** The grown-up question, then the decision with the drawing's name and where it goes. */
export function RemovalSheet({ check: { state, flow }, action, onClosed }: {
  check: RemovalCheck
  action: RemovalAction
  /** The sheet is off the screen, so its screen can close too. `done`: the drawing was removed. */
  onClosed?: (done: boolean) => void
}) {
  const insets = useSafeAreaInsets()
  const reduceMotion = useReduceMotion()
  const heading = useRef<ComponentRef<typeof NativeText>>(null)
  const open = state.step !== 'idle'
  const text = removalText[action]

  // VoiceOver and TalkBack go to each new heading, the first once the sheet is on screen.
  const [sheetFocus] = useState(() => createSheetFocus({
    frame: (callback) => requestAnimationFrame(callback),
    cancel: (handle) => cancelAnimationFrame(handle),
    announce: (message) => AccessibilityInfo.announceForAccessibility(message),
  }))
  useLayoutEffect(() => {
    sheetFocus.committed({ open, key: state.step, reveal: null }, () => {
      const node = findNodeHandle(heading.current)
      if (node) AccessibilityInfo.setAccessibilityFocus(node)
    })
  })
  useLayoutEffect(() => () => sheetFocus.unmounted(), [sheetFocus])

  const done = useRef(false)
  const closed = useRef(onClosed)
  useLayoutEffect(() => { closed.current = onClosed })
  const waiting = useRef(false)
  const [report] = useState(() => () => {
    if (!waiting.current) return
    waiting.current = false
    const removed = done.current
    done.current = false
    closed.current?.(removed)
  })
  const shown = useRef(false)
  useEffect(() => {
    if (open) { shown.current = true; return }
    if (!shown.current) return
    shown.current = false
    waiting.current = true
    // On iOS, Modal's onDismiss says when it is really gone. One that closed before it ever appeared says nothing.
    const timer = setTimeout(report, Platform.OS === 'ios' ? 1000 : 0)
    return () => clearTimeout(timer)
  }, [open, report])

  const announced = useRef<number | null>(null)
  const question = state.step === 'question' ? state.question : null
  const wrong = state.step === 'question' && state.wrong
  useEffect(() => {
    if (!question || !wrong || announced.current === question.id) return
    announced.current = question.id
    AccessibilityInfo.announceForAccessibility(`That isn’t right, so nothing happened. Try this one: ${question.text.replace('+', 'plus')}`)
  }, [question, wrong])

  const cancel = () => flow.cancel()
  useEffect(() => {
    if (Platform.OS !== 'web' || !open) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') flow.cancel() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [flow, open])

  const cancelButton = <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} style={styles.quiet} />

  function body() {
    switch (state.step) {
      case 'idle': return null
      case 'reading': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">One moment…</Text>
        <ActivityIndicator color={theme.colors.ink} />
        {cancelButton}
      </>
      case 'question': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Grown-ups only</Text>
        <Text tone="muted">A grown-up answers this first. Nothing has changed yet.</Text>
        <Text variant="title" style={styles.center} accessibilityLabel={state.question.text.replace('+', 'plus')}>{state.question.text}</Text>
        {/* Always laid out, shown only after a wrong answer, so the choices never move (announced above, not live). */}
        <Text style={[styles.wrong, !state.wrong && styles.reserved]} accessibilityElementsHidden={!state.wrong}
          importantForAccessibility={state.wrong ? 'auto' : 'no-hide-descendants'}>That isn’t right, so nothing happened. Try this one.</Text>
        <View style={styles.choices}>
          {state.question.choices.map((choice, slot) => {
            const questionId = state.question.id
            return <View key={`answer-${slot}`} style={styles.choiceSlot}>
              <Button label={String(choice)} target="adult" variant="secondary" style={styles.choice} onPress={() => flow.answer(questionId, choice)} />
            </View>
          })}
        </View>
        {cancelButton}
      </>
      case 'decide': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">{text.question}</Text>
        {action !== 'remove-unreadable' && <View style={styles.facts}>
          <Text><Text style={styles.strong}>Drawing: </Text>{state.title}</Text>
          {state.kept ? <Text><Text style={styles.strong}>Goes to: </Text>Recently Deleted</Text> : null}
        </View>}
        <Text tone="muted">{isRecoveryDecision(action) ? text.effect : `${text.effect} ${recentlyDeletedNote(state.kept)}`}</Text>
        <Button label={text.action} target="adult" variant={action === 'restore-marks' ? 'secondary' : undefined}
          onPress={() => void flow.decide().then((result) => { done.current = result })} />
        {cancelButton}
      </>
      case 'working': return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">{text.working}</Text>
        <ActivityIndicator color={theme.colors.ink} />
      </>
      case 'problem': {
        const problem = removalProblemText(action, state.problem)
        return <>
          <Text ref={heading} variant="heading" accessibilityRole="header">{problem.title}</Text>
          <Text tone="muted">{problem.detail}</Text>
          <Button label="Go back" target="adult" onPress={cancel} />
        </>
      }
    }
  }

  return (
    <Modal visible={open} transparent animationType={reduceMotion ? 'none' : 'fade'} presentationStyle="overFullScreen" supportedOrientations={orientations}
      onRequestClose={cancel} onShow={() => sheetFocus.shown()}
      onDismiss={Platform.OS === 'ios' ? report : undefined}>
      <View style={[styles.backdrop, { paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }]}>
        <View collapsable={false} style={styles.sheet} accessibilityViewIsModal onAccessibilityEscape={cancel}>
          {open ? <KeepsakeEscape onEscape={cancel} /> : null}
          <ScrollView contentContainerStyle={styles.content}>{body()}</ScrollView>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(23,32,51,0.45)', justifyContent: 'center', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 560, maxHeight: '100%', padding: theme.space.md },
  content: { gap: theme.space.md, padding: theme.space.xl, borderRadius: theme.radius.sheet, backgroundColor: theme.colors.background },
  center: { textAlign: 'center' },
  wrong: { color: theme.colors.ink, fontFamily: theme.fontFamily[800], textAlign: 'center' },
  reserved: { opacity: 0 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, justifyContent: 'center' },
  choiceSlot: { flexBasis: 96, minWidth: 96, flexGrow: 1 },
  choice: { alignSelf: 'stretch' },
  quiet: { borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis },
  facts: { gap: theme.space.xs },
  strong: { fontFamily: theme.fontFamily[800] },
})
