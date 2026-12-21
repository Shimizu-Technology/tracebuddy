import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AccessibilityInfo, AppState, StyleSheet, View } from 'react-native'

import { createGrownUpQuestion } from '../../../../shared/approvalItem'
import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { Button } from '../../ui/Button'
import { LockIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { isDeliberate } from './paperReviewModel'
import { PaperHold } from './PaperHold'

export function ReefAdultAction({ label, detail, disabled, onConfirm }: {
  label: string
  detail: string
  disabled?: boolean
  onConfirm: (isCurrent: () => boolean) => void
}) {
  const [question, setQuestion] = useState<ReturnType<typeof createGrownUpQuestion>>()
  const [wrong, setWrong] = useState(false)
  const armed = useRef<ReturnType<typeof createGrownUpQuestion> | undefined>(undefined)
  const focus = useRef(false)
  const questionId = useRef(0)
  const foreground = useRef(0)
  const clear = useCallback(() => {
    armed.current = undefined
    setQuestion(undefined)
    setWrong(false)
  }, [])
  useFocusEffect(useCallback(() => {
    focus.current = true
    const cancel = onLocalClear(clear)
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') return
      foreground.current += 1
      clear()
    })
    return () => {
      focus.current = false
      foreground.current += 1
      cancel()
      app.remove()
      clear()
    }
  }, [clear]))
  useLayoutEffect(() => {
    if (!disabled) return
    armed.current = undefined
    queueMicrotask(clear)
  }, [clear, disabled])
  useEffect(() => {
    if (question && !disabled) {
      const cue = wrong ? 'That isn’t right. Try this one.' : 'Grown-ups only.'
      AccessibilityInfo.announceForAccessibility(cue + ' ' + question.text.replace('+', 'plus'))
    }
  }, [disabled, question, wrong])

  const ask = (missed: boolean) => {
    const next = createGrownUpQuestion(++questionId.current)
    armed.current = next
    setQuestion(next)
    setWrong(missed)
  }
  if (!question || disabled) return <PaperHold label={label} glyph={LockIcon} disabled={disabled}
    onGesture={(gesture) => { if (focus.current && isDeliberate(gesture) && !armed.current) ask(false) }} />

  return <View style={styles.check}>
    <Text variant="heading" accessibilityRole="header">Grown-ups only</Text>
    <Text>{detail}</Text>
    <Text accessibilityLiveRegion="polite" accessibilityLabel={question.text.replace('+', 'plus')}>{question.text}</Text>
    {wrong && <Text accessibilityLiveRegion="polite">That isn’t right. Try this one.</Text>}
    <View style={styles.answers}>
      {question.choices.map((choice) => <Button key={choice} label={String(choice)} target="adult" variant="secondary" onPress={() => {
        if (!focus.current || armed.current !== question) return
        if (choice !== question.answer) return ask(true)
        const isLocal = currentLocalWork()
        const lifetime = foreground.current
        clear()
        onConfirm(() => focus.current && isLocal() && foreground.current === lifetime && AppState.currentState === 'active')
      }} />)}
    </View>
    <Button label="Cancel" target="adult" variant="quiet" onPress={clear} />
  </View>
}

const styles = StyleSheet.create({
  check: { gap: theme.space.sm },
  answers: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
})
