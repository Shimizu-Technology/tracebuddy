import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { readDrawing } from '../../data/drawingLibrary'
import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { postcardBlocked } from '../../data/paperQuarantine'
import { changeReefPostcard, keptReef, openPostcardSlot, postcardsOutsideReef, readReefScene, reefSlotIndexes, reefSlotLabels, slotPostcard } from '../../data/reefScene'
import type { PostcardOutsideReef } from '../../data/reefScene'
import type { ReefSlot } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import { reefEnabled, reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PostcardArtwork } from './PostcardArtwork'
import { ReefAdultAction } from './ReefAdultAction'
import { usePostcardCleanup } from './usePostcardCleanup'

const outsideReason: Record<PostcardOutsideReef['reason'], { note: string; detail: string }> = {
  deleted: { note: 'Its drawing is in Recently Deleted.', detail: 'This postcard will be gone from TraceBuddy. Its drawing stays in Recently Deleted.' },
  missing: { note: 'Its drawing is no longer on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  unreadable: { note: 'Its drawing can’t be opened on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  'reef-off': { note: 'The reef isn’t in this version of TraceBuddy.', detail: 'This postcard will be gone from TraceBuddy.' },
}

const keptMessage = 'Reef postcards this version of TraceBuddy can’t open are still on this device. Clear all local work in Grown-ups removes them.'

/**
 * Every postcard the reef can't offer, whatever this build's reef and paper flags (#248). `revision` changes whenever the
 * parent reloads, for example after a drawing is restored, so this reads the reef again. `onCount` is above zero whenever
 * this shows anything, so the parent can hide its empty space.
 */
export function PostcardRecovery({ onCount, revision = 0 }: { onCount: (count: number) => void; revision?: number }) {
  const [loaded, setLoaded] = useState<{ attempt: number; revision: number; scene: Scene; outside: PostcardOutsideReef[] }>()
  const [selected, select] = useState<{ id: string; slot?: ReefSlot }>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // A removed postcard's file is gone only once cleanup confirms it. The hook reads that from storage on each visit.
  const { state: cleanup, check: checkCleanup, retry: retryCleanup } = usePostcardCleanup()
  // A list read before the last reload or change isn't shown.
  const fresh = loaded?.attempt === attempt && loaded.revision === revision ? loaded : undefined
  const scene = fresh?.scene
  const outside = fresh?.outside ?? []
  // What this shows: one row per postcard, or one for a scene that can't open, plus a line for an error or cleanup.
  const count = (scene?.unreadable ? 1 : (scene?.paper?.recovery.length ?? 0) + outside.length) + (error || cleanup !== 'idle' ? 1 : 0)
  useEffect(() => { if (scene) onCount(count) }, [count, onCount, scene])

  useFocusEffect(useCallback(() => {
    let active = true
    const isLocal = currentLocalWork()
    select(undefined)
    setLoaded(undefined)
    const cleared = onLocalClear(() => { select(undefined); setLoaded(undefined); onCount(0) })
    void (async () => {
      const found = await readReefScene()
      const listed = await postcardsOutsideReef(found, reefEnabled, readDrawing).catch(() => [])
      if (active && isLocal()) setLoaded({ attempt, revision, scene: found, outside: listed })
    })()
    // Each visit retries a postcard file an earlier removal left behind.
    void checkCleanup()
    return () => { active = false; cleared() }
  }, [attempt, checkCleanup, onCount, revision]))

  async function change(expected: Scene, slot: ReefSlot, action: { kind: 'restore' | 'erase' | 'detach'; id: string }, isCurrent: () => boolean) {
    const isLocal = currentLocalWork()
    setBusy(true)
    const run = () => changeReefPostcard(expected, slot, action, isCurrent).catch(() => false)
    const saved = action.kind === 'restore' ? await run() : await checkCleanup(run)
    setBusy(false)
    // The adult's approval only guards the write. Showing what happened needs only the same local work.
    if (!isLocal()) return
    setError(!saved)
    setAttempt((value) => value + 1)
  }

  // 'kept': without a reef pointer, a newer or damaged scene's folder stays. TraceBuddy won't remove it on its own (#248).
  const cleanupStatus = cleanup === 'removing' ? <Text accessibilityLiveRegion="polite">Removing…</Text>
    : cleanup === 'pending' ? <View style={styles.section}>
      <Text accessibilityLiveRegion="polite">A postcard is still on this device. TraceBuddy will try again.</Text>
      <Button label="Try again" target="adult" variant="secondary" disabled={busy} onPress={() => void retryCleanup()} />
    </View>
    : cleanup === 'kept' ? <Text accessibilityLiveRegion="polite">{keptMessage}</Text>
    : null

  if (!scene) return cleanupStatus
  // A newer or damaged scene, or files cleanup leaves alone: a retry can't change that, so only Clear all is offered (#248).
  if (keptReef(scene) || (scene.unreadable && cleanup === 'kept')) return <Text accessibilityLiveRegion="polite">{keptMessage}</Text>
  if (scene.unreadable) return <View style={styles.section}>
    <Text accessibilityLiveRegion="polite">Reef postcards couldn’t open.</Text>
    {/* One Try again: reading the reef again also checks cleanup again. */}
    {cleanup === 'removing' && <Text accessibilityLiveRegion="polite">Removing…</Text>}
    {cleanup === 'pending' && <Text accessibilityLiveRegion="polite">A postcard is still on this device.</Text>}
    <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
  </View>
  if (!scene.paper?.recovery.length && !outside.length && !error) return cleanupStatus

  return <View style={styles.section}>
    <Text variant="heading" accessibilityRole="header">Reef postcards</Text>
    {error && <Text accessibilityLiveRegion="polite">The reef changed or couldn’t save. Try again.</Text>}
    {cleanupStatus}
    {outside.map(({ slot, card, reason }) => <View key={card.id} style={styles.row}>
      <PostcardArtwork card={card} side={112} hidden />
      <Text tone="muted">{outsideReason[reason].note}</Text>
      <ReefAdultAction label="Remove postcard for good" detail={outsideReason[reason].detail} disabled={busy}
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
            detail={slotPostcard(scene, slot) ? 'The old postcard will go to Recently Deleted.' : 'Bring this postcard back to the reef.'}
            onConfirm={(current) => void change(scene, slot, { kind: 'restore', id: card.id }, current)} />}
          <Button label="Cancel" target="adult" variant="quiet" onPress={() => select(undefined)} />
        </> : <>
          {/* A blocked postcard (reef or paper off, or quarantined) can only be removed, never brought back into view (#248). */}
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
