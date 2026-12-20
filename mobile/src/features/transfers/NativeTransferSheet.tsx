import { useLayoutEffect, useRef, useState } from 'react'
import type { ComponentRef, Ref } from 'react'
import { AccessibilityInfo, ActivityIndicator, Modal, ScrollView, StyleSheet, View, findNodeHandle } from 'react-native'
import type { ModalProps, Text as NativeText } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import type { TransferApproval, TransferView } from '../../../../shared/transferApproval'
import KeepsakeEscape from '../../../KeepsakeEscape'
import { createSheetFocus } from '../photos/sheetFocus'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

const orientations: ModalProps['supportedOrientations'] = ['portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right']

export function NativeTransferSheet({ state, approval, surfaceRef, ready, onDismiss }: {
  state: TransferView; approval: TransferApproval; surfaceRef: Ref<ComponentRef<typeof View>>; ready: boolean; onDismiss: () => void
}) {
  const heading = useRef<ComponentRef<typeof NativeText>>(null)
  const [focus] = useState(() => createSheetFocus({
    frame: requestAnimationFrame,
    cancel: cancelAnimationFrame,
    announce: AccessibilityInfo.announceForAccessibility,
  }))
  const open = state.step !== 'idle'
  const title = state.step === 'challenge' ? 'Grown-ups only' : open ? state.step === 'decide' ? state.decision.title : state.title : ''
  useLayoutEffect(() => {
    focus.committed({ open, key: title, reveal: null }, () => {
      const tag = findNodeHandle(heading.current)
      if (tag) AccessibilityInfo.setAccessibilityFocus(tag)
    })
  }, [focus, open, title])
  useLayoutEffect(() => () => focus.unmounted(), [focus])

  const close = () => { if (state.step !== 'idle') approval.cancel(state.id) }
  return <Modal visible={open} onRequestClose={close} onDismiss={onDismiss} onShow={focus.shown}
    supportedOrientations={orientations} animationType="none">
    <SafeAreaView style={styles.page} accessibilityViewIsModal onAccessibilityEscape={close}>
      {open && <KeepsakeEscape onEscape={close} />}
      <ScrollView contentContainerStyle={styles.scroll}>
        {open && <View ref={surfaceRef} collapsable={false} style={styles.card}>
          <Text ref={heading} variant="heading" accessibilityRole="header">{title}</Text>
          {state.step === 'challenge' && <>
            <Text tone="muted">Ask a grown-up to answer before continuing.</Text>
            <Text variant="title" accessibilityLabel={state.question.text.replace('+', 'plus')}>{state.question.text}</Text>
            <View style={styles.choices}>
              {state.question.choices.map((value) => <Button key={value} label={String(value)} variant="secondary" target="adult" disabled={!ready}
                onPress={() => { void approval.answer(state.id, value) }} />)}
            </View>
          </>}
          {state.step === 'decide' && <>
            <Text>{state.decision.detail}</Text>
            <Button label={state.decision.confirmLabel} target="adult" disabled={!ready}
              onPress={() => { void approval.confirm(state.id, state.decision.item) }} />
          </>}
          {state.step === 'notice' && <Text>{state.detail}</Text>}
          {(state.step === 'preparing' || state.step === 'working') && <ActivityIndicator color={theme.colors.ink} />}
          {state.step === 'working' && state.exit
            ? <>
              <Text accessibilityLiveRegion="polite">{state.exit.detail}</Text>
              <Button label={state.exit.label} target="adult" variant="secondary" onPress={close} />
            </>
            : !(state.step === 'working' && state.committed) &&
            <Button label={state.step === 'notice' ? 'Close' : 'Cancel'} target="adult" variant="secondary" onPress={close} />}
        </View>}
      </ScrollView>
    </SafeAreaView>
  </Modal>
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  scroll: { flexGrow: 1, justifyContent: 'center', padding: theme.space.lg },
  card: { width: '100%', maxWidth: 540, alignSelf: 'center', gap: theme.space.md },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm },
})
