import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { changeReefPostcard, openPostcardSlot, readReefScene, reefSlotIndexes, reefSlotLabels } from '../../data/reefScene'
import type { ReefSlot } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import { reefCutoutEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PostcardArtwork } from './PostcardArtwork'
import { ReefAdultAction } from './ReefAdultAction'

export function PostcardRecovery({ onCount }: { onCount: (count: number) => void }) {
  const [loaded, setLoaded] = useState<{ attempt: number; scene: Scene }>()
  const [selected, select] = useState<{ id: string; slot?: ReefSlot }>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const scene = loaded?.attempt === attempt ? loaded.scene : undefined

  useFocusEffect(useCallback(() => {
    let active = true
    const isLocal = currentLocalWork()
    select(undefined)
    setLoaded(undefined)
    const cleared = onLocalClear(() => { select(undefined); setLoaded(undefined); onCount(0) })
    void readReefScene().then((found) => {
      if (active && isLocal()) {
        setLoaded({ attempt, scene: found })
        onCount(found.paper?.recovery.length ?? 0)
      }
    })
    return () => { active = false; cleared() }
  }, [attempt, onCount]))

  async function change(expected: Scene, slot: ReefSlot, action: { kind: 'restore' | 'erase'; id: string }, isCurrent: () => boolean) {
    setBusy(true)
    const saved = await changeReefPostcard(expected, slot, action, isCurrent).catch(() => false)
    setBusy(false)
    if (!isCurrent()) return
    setError(!saved)
    setAttempt((value) => value + 1)
  }

  if (!scene) return null
  if (scene.unreadable) return <View style={styles.section}>
    <Text accessibilityLiveRegion="polite">Reef paper art couldn’t open.</Text>
    <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
  </View>
  if (!scene.paper?.recovery.length && !error) return null

  return <View style={styles.section}>
    <Text variant="heading" accessibilityRole="header">Reef paper art</Text>
    {error && <Text accessibilityLiveRegion="polite">The reef changed or couldn’t save. Try again.</Text>}
    {scene.paper?.recovery.map((card) => {
      const label = card.kind ?? 'postcard'
      const canRestore = label === 'postcard' || reefCutoutEnabled
      const restoring = selected?.id === card.id
      const slot = restoring ? selected.slot : undefined
      const full = openPostcardSlot(scene) === undefined
      return <View key={card.id} style={styles.row}>
        <PostcardArtwork card={card} side={112} />
        {restoring ? <>
          {full && <>
            <Text>Choose a reef place to swap.</Text>
            {reefSlotIndexes.map((index) => {
              const oldCard = scene.paper?.postcards[index]
              return <View key={index} style={styles.place}>
                {oldCard && <PostcardArtwork card={oldCard} side={80} />}
                <Button label={reefSlotLabels[index]} target="adult"
                  disabled={busy} accessibilityLabel={slot === index ? reefSlotLabels[index] + ', selected' : reefSlotLabels[index]}
                  variant={slot === index ? 'primary' : 'secondary'} onPress={() => select({ id: card.id, slot: index })} />
              </View>
            })}
          </>}
          {slot !== undefined && <ReefAdultAction key={slot} label={`Restore ${label}`} disabled={busy}
            detail={scene.paper?.postcards[slot] ? 'The previous paper art will go to Recently Deleted.' : `Bring this ${label} back to the reef.`}
            onConfirm={(current) => void change(scene, slot, { kind: 'restore', id: card.id }, current)} />}
          <Button label="Cancel" target="adult" variant="quiet" onPress={() => select(undefined)} />
        </> : <>
          <Button label={`Restore ${label}`} target="adult" variant="secondary" disabled={busy || !canRestore} onPress={() => {
            setError(false)
            select({ id: card.id, slot: openPostcardSlot(scene) })
          }} />
          <ReefAdultAction label={`Remove ${label} for good`} detail={`This ${label} will be gone from TraceBuddy.`} disabled={busy}
            onConfirm={(current) => void change(scene, 0, { kind: 'erase', id: card.id }, current)} />
        </>}
      </View>
    })}
  </View>
}

const styles = StyleSheet.create({
  place: { gap: theme.space.sm },
  section: { gap: theme.space.md },
  row: { gap: theme.space.sm, padding: theme.space.md, borderRadius: theme.radius.tile, backgroundColor: theme.colors.surface },
})
