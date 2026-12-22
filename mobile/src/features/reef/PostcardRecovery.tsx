import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { postcardBlocked } from '../../data/paperQuarantine'
import { changeReefPostcard, finishPostcardCleanup, openPostcardSlot, readReefScene, reefSlotIndexes, reefSlotLabels } from '../../data/reefScene'
import type { ReefSlot } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import { reefPaperEnabled } from '../../devKit'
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
  // A removed postcard's file is gone only once cleanup confirms it (#248). Until then: 'removing', or 'pending' with a retry.
  const [cleanup, setCleanup] = useState<'idle' | 'removing' | 'pending'>('idle')
  const scene = loaded?.attempt === attempt ? loaded.scene : undefined
  // Postcards made from a drawing that is now in Recently Deleted. The reef hides them; a grown-up can still remove one here.
  const hidden = scene && !scene.unreadable ? reefSlotIndexes.flatMap((slot) => {
    const friend = scene.slots[slot]
    return friend?.recoveryKey && !friend.removing && friend.postcard ? [{ slot, card: friend.postcard }] : []
  }) : []
  const count = (scene?.paper?.recovery.length ?? 0) + hidden.length + (cleanup === 'idle' ? 0 : 1)
  useEffect(() => { if (scene) onCount(count) }, [count, onCount, scene])

  useFocusEffect(useCallback(() => {
    let active = true
    const isLocal = currentLocalWork()
    select(undefined)
    setLoaded(undefined)
    const cleared = onLocalClear(() => { select(undefined); setLoaded(undefined); onCount(0) })
    void readReefScene().then((found) => {
      if (active && isLocal()) setLoaded({ attempt, scene: found })
    })
    // Each visit retries a postcard file an earlier removal left behind.
    void finishPostcardCleanup().then((result) => {
      if (active && isLocal()) setCleanup((before) => before === 'removing' ? before : result === 'removed' ? 'idle' : 'pending')
    })
    return () => { active = false; cleared() }
  }, [attempt, onCount]))

  async function change(expected: Scene, slot: ReefSlot, action: { kind: 'restore' | 'erase' | 'detach'; id: string }, isCurrent: () => boolean) {
    setBusy(true)
    const removing = action.kind !== 'restore'
    if (removing) setCleanup('removing')
    const saved = await changeReefPostcard(expected, slot, action, isCurrent).catch(() => false)
    const result = removing ? await finishPostcardCleanup() : 'removed'
    setBusy(false)
    if (!isCurrent()) return
    setError(!saved)
    if (removing) setCleanup(result === 'removed' ? 'idle' : 'pending')
    setAttempt((value) => value + 1)
  }

  async function retryCleanup() {
    const isLocal = currentLocalWork()
    setCleanup('removing')
    const result = await finishPostcardCleanup()
    if (isLocal()) setCleanup(result === 'removed' ? 'idle' : 'pending')
  }

  const cleanupStatus = cleanup === 'removing' ? <Text accessibilityLiveRegion="polite">Removing…</Text>
    : cleanup === 'pending' && <View style={styles.section}>
      <Text accessibilityLiveRegion="polite">A postcard you removed is still on this device. TraceBuddy will try again.</Text>
      <Button label="Try again" target="adult" variant="secondary" disabled={busy} onPress={() => void retryCleanup()} />
    </View>

  if (!scene) return null
  if (scene.unreadable) return <View style={styles.section}>
    <Text accessibilityLiveRegion="polite">Reef postcards couldn’t open.</Text>
    <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
  </View>
  if (!scene.paper?.recovery.length && !hidden.length && !error) return cleanupStatus || null

  return <View style={styles.section}>
    <Text variant="heading" accessibilityRole="header">Reef postcards</Text>
    {error && <Text accessibilityLiveRegion="polite">The reef changed or couldn’t save. Try again.</Text>}
    {cleanupStatus}
    {hidden.map(({ slot, card }) => <View key={card.id} style={styles.row}>
      <PostcardArtwork card={card} side={112} hidden />
      <Text tone="muted">Its drawing is in Recently Deleted.</Text>
      <ReefAdultAction label="Remove postcard for good" detail="This postcard will be gone from TraceBuddy. Its drawing stays in Recently Deleted." disabled={busy}
        onConfirm={(current) => void change(scene, slot, { kind: 'detach', id: card.id }, current)} />
    </View>)}
    {scene.paper?.recovery.map((card) => {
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
          {slot !== undefined && <ReefAdultAction key={slot} label="Restore postcard" disabled={busy}
            detail={scene.paper?.postcards[slot] ? 'The old postcard will go to Recently Deleted.' : 'Bring this postcard back to the reef.'}
            onConfirm={(current) => void change(scene, slot, { kind: 'restore', id: card.id }, current)} />}
          <Button label="Cancel" target="adult" variant="quiet" onPress={() => select(undefined)} />
        </> : <>
          {/* A blocked postcard (paper off or quarantined) can only be removed, never brought back into view (#248). */}
          {!postcardBlocked(card, reefPaperEnabled) && <Button label="Restore postcard" target="adult" variant="secondary" disabled={busy} onPress={() => {
            setError(false)
            select({ id: card.id, slot: openPostcardSlot(scene) })
          }} />}
          <ReefAdultAction label="Remove postcard for good" detail="This postcard will be gone from TraceBuddy." disabled={busy}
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
