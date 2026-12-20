import { useLayoutEffect, useRef, useState } from 'react'
import type { ComponentRef } from 'react'
import { AccessibilityInfo, ActivityIndicator, AppState, ScrollView, StyleSheet, View, findNodeHandle } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { runLocalClear } from '../../data/localClear'
import { Button } from '../../ui/Button'
import { HoldButton } from '../../ui/HoldButton'
import { LockIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { useClearConfirmation } from './useClearConfirmation'
import type { ClearStep } from './useClearConfirmation'

export function ClearLocalWork({ step, advance, cancel, clear }: {
  step: ClearStep
  advance: () => void
  cancel: () => void
  clear: () => void
}) {
  const heading = useRef<ComponentRef<typeof Text>>(null)
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const tag = findNodeHandle(heading.current)
      if (tag) AccessibilityInfo.setAccessibilityFocus(tag)
    })
    return () => cancelAnimationFrame(frame)
  }, [step])
  useLayoutEffect(() => {
    const sub = AppState.addEventListener('change', (next) => { if (next !== 'active') cancel() })
    return () => sub.remove()
  }, [cancel])

  return <View style={styles.group}>
    <Text ref={heading} variant="heading" accessibilityRole="header">
      {step === 'scope' ? 'Clear all local work?' : 'Clear everything on this device?'}
    </Text>
    {step === 'scope' ? <>
      <Text>This removes drawings, photos, words, setup, preferences, Recently Deleted and repair items, previews, and the reef on this device.</Text>
      <Text>Photos, backups, shares, and prints already handed to the device can’t be pulled back. Device permissions stay the same.</Text>
      <Text>Device backups follow your system settings.</Text>
      <Button label="Continue to clear" target="adult" variant="secondary" onPress={advance} />
    </> : <>
      <Text>You can’t undo this. To keep your work, choose Cancel.</Text>
      <Button label="Clear all" target="adult" onPress={clear} />
    </>}
    <Button label="Cancel" target="adult" variant="quiet" onPress={cancel} />
  </View>
}

export function LocalClearProgress({ checking = false }: { checking?: boolean }) {
  return <View style={styles.group}>
    <ActivityIndicator color={theme.colors.ink} />
    <Text accessibilityRole="header" accessibilityLiveRegion="polite">
      {checking ? 'Checking local work…' : 'Clearing local work…'}
    </Text>
    <Text>Keep TraceBuddy open. If it closes, open it again to finish.</Text>
  </View>
}

export function LocalClearRecovery({ checking }: { checking: boolean }) {
  const [unlocked, setUnlocked] = useState(false)
  const { dialog, opener, open } = useClearConfirmation(() => {
    setUnlocked(false)
    void runLocalClear('clear')
  })
  return <SafeAreaView style={styles.page}>
    <ScrollView contentContainerStyle={styles.content}>
      {checking ? <LocalClearProgress checking /> : dialog ? <ClearLocalWork {...dialog} /> : <View style={styles.group}>
        <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">Local work is on hold</Text>
        <Text>TraceBuddy couldn’t finish checking or clearing this device. Try again to finish. If it keeps happening, a grown-up can clear all local work.</Text>
        <Button label="Try again" target="adult" onPress={() => { setUnlocked(false); void runLocalClear('retry') }} />
        {unlocked
          ? <Button ref={opener} label="Clear all local work" target="adult" variant="secondary" onPress={open} />
          : <HoldButton label="Open grown-up settings" glyph={LockIcon} parentGate onConfirm={() => setUnlocked(true)} />}
      </View>}
    </ScrollView>
  </SafeAreaView>
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.space.lg, width: '100%', maxWidth: theme.sample.maxContentWidth, alignSelf: 'center' },
  group: { gap: theme.space.md },
})
