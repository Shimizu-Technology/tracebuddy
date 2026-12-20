import { useEffect, useRef } from 'react'
import type { ComponentRef } from 'react'
import { AccessibilityInfo, ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, View, findNodeHandle } from 'react-native'
import type { ModalProps, Text as NativeText } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import KeepsakeEscape from '../../../KeepsakeEscape'
import { paperCopyErrorView } from '../../data/paperCopyModel'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import type { PaperCopyFlowState } from './paperCopyFlow'

const orientations: ModalProps['supportedOrientations'] = [
  'portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right',
]

type Props = {
  state: PaperCopyFlowState
  onConfirm: () => void
  onRetry: () => void
  onCancel: () => void
  /** Called when the original photo is missing and the grown-up taps Go back. */
  onMissingBack?: () => void
  onDismissed?: () => void
}

/** Confirmation, loading, and recovery sheet for opening a separate editable copy of a paper photo. */
export function PaperCopyModal({ state, onConfirm, onRetry, onCancel, onMissingBack, onDismissed }: Props) {
  const insets = useSafeAreaInsets()
  const reduceMotion = useReduceMotion()
  const heading = useRef<ComponentRef<typeof NativeText>>(null)
  const open = state.step !== 'idle'
  const wasOpen = useRef(false)
  const latestCancel = useRef(onCancel)
  useEffect(() => { latestCancel.current = onCancel })

  const focusHeading = () => {
    const node = findNodeHandle(heading.current)
    if (node) AccessibilityInfo.setAccessibilityFocus(node)
  }

  useEffect(() => {
    if (!open) {
      if (wasOpen.current && Platform.OS !== 'ios') {
        const frame = requestAnimationFrame(() => onDismissed?.())
        wasOpen.current = false
        return () => cancelAnimationFrame(frame)
      }
      wasOpen.current = false
      return undefined
    }
    wasOpen.current = true
    const frame = requestAnimationFrame(focusHeading)
    return () => cancelAnimationFrame(frame)
  }, [open, state.step, onDismissed])

  useEffect(() => {
    if (Platform.OS !== 'web' || !open) return undefined
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') latestCancel.current() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  function body() {
    if (state.step === 'idle') return null
    if (state.step === 'confirm') {
      return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Decorate a copy?</Text>
        <Text tone="muted">Opens a separate drawing with this photo. Your original photo stays untouched.</Text>
        <View style={styles.actions}>
          <Button label="Decorate a copy" target="adult" onPress={onConfirm} />
          <Button label="Cancel" target="adult" variant="quiet" onPress={onCancel} style={styles.quiet} />
        </View>
      </>
    }
    if (state.step === 'preparing') {
      return <>
        <Text ref={heading} variant="heading" accessibilityRole="header">Getting your copy ready…</Text>
        <View style={styles.progress} accessibilityRole="progressbar" accessibilityLabel="Getting your copy ready">
          <ActivityIndicator color={theme.colors.ink} />
        </View>
        <Button label="Cancel" target="adult" variant="quiet" onPress={onCancel} style={styles.quiet} />
      </>
    }
    const view = paperCopyErrorView(state.reason)
    return <>
      <Text ref={heading} variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">{view.title}</Text>
      <Text tone="muted">{view.detail}</Text>
      <View style={styles.actions}>
        {view.canRetry ? (
          <>
            <Button label="Try again" target="adult" onPress={onRetry} />
            <Button label="Cancel" target="adult" variant="quiet" onPress={onCancel} style={styles.quiet} />
          </>
        ) : (
          <Button label="Go back" target="adult" onPress={onMissingBack ?? onCancel} />
        )}
      </View>
    </>
  }

  return (
    <Modal
      visible={open}
      transparent
      animationType={reduceMotion ? 'none' : 'fade'}
      presentationStyle="overFullScreen"
      supportedOrientations={orientations}
      onRequestClose={onCancel}
      onShow={focusHeading}
      onDismiss={Platform.OS === 'ios' ? onDismissed : undefined}
    >
      <View style={[styles.backdrop, {
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }]}>
        <Pressable style={StyleSheet.absoluteFill} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" onPress={onCancel} />
        <View style={styles.sheet} accessibilityViewIsModal onAccessibilityEscape={onCancel}>
          {open ? <KeepsakeEscape onEscape={onCancel} /> : null}
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {body()}
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(23,32,51,0.45)', justifyContent: 'center', alignItems: 'center' },
  sheet: { width: '100%', maxWidth: 520, maxHeight: '100%', padding: theme.space.md },
  content: {
    gap: theme.space.md, padding: theme.space.xl, borderRadius: theme.radius.sheet, backgroundColor: theme.colors.background,
  },
  progress: { alignItems: 'center', paddingVertical: theme.space.sm },
  actions: { gap: theme.space.sm },
  quiet: { borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis },
})
