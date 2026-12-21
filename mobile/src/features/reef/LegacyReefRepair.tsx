import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { readDamagedLegacyReef, resetDamagedLegacyReef } from '../../data/nativeStorage'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { ReefAdultAction } from './ReefAdultAction'

export function LegacyReefRepair({ disabled }: { disabled: boolean }) {
  const [damaged, setDamaged] = useState<string | null>(null)
  const [status, setStatus] = useState<'resetting' | 'ready' | 'failed'>()

  useFocusEffect(useCallback(() => {
    let active = true
    void readDamagedLegacyReef().then((record) => { if (active) setDamaged(record) }).catch(() => undefined)
    return () => { active = false }
  }, []))

  async function reset(expected: string, current: () => boolean) {
    if (!current()) return
    setStatus('resetting')
    const saved = await resetDamagedLegacyReef(expected, current).catch(() => false)
    if (saved) setDamaged(null)
    setStatus(saved ? 'ready' : current() ? 'failed' : undefined)
  }

  if (status === 'ready') return <Text accessibilityLiveRegion="polite">The reef is ready to start again.</Text>
  if (damaged === null) return null
  return <View style={styles.repair}>
    <Text variant="heading" accessibilityRole="header">Reef</Text>
    <Text>The reef couldn’t open.</Text>
    {status === 'failed' && <Text accessibilityLiveRegion="polite">The reef couldn’t be reset. Try again.</Text>}
    <ReefAdultAction label="Start a new reef" detail="This clears the old reef. Your drawings stay in My drawings."
      disabled={disabled || status === 'resetting'} onConfirm={(current) => { void reset(damaged, current) }} />
  </View>
}

const styles = StyleSheet.create({ repair: { gap: theme.space.sm } })
