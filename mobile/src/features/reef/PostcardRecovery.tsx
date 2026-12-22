import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { readDrawing } from '../../data/drawingLibrary'
import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { postcardBlocked } from '../../data/paperQuarantine'
import { changeReefPostcard, keptReef, openPostcardSlot, postcardsOutsideReef, readReefFolder, readReefScene, reefSlotIndexes, reefSlotLabels, removeReefLeftovers, slotPostcard } from '../../data/reefScene'
import type { PostcardOutsideReef, ReefFolder } from '../../data/reefScene'
import type { ReefSlot } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import { reefEnabled, reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PostcardArtwork } from './PostcardArtwork'
import { ReefAdultAction } from './ReefAdultAction'

const outsideReason: Record<PostcardOutsideReef['reason'], { note: string; detail: string }> = {
  deleted: { note: 'Its drawing is in Recently Deleted.', detail: 'This postcard will be gone from TraceBuddy. Its drawing stays in Recently Deleted.' },
  missing: { note: 'Its drawing is no longer on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  unreadable: { note: 'Its drawing can’t be opened on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  // Its own copy is missing while another can't be read: the drawing could be in that copy, or gone (#248).
  unknown: { note: 'TraceBuddy can’t tell where its drawing is.', detail: 'This postcard will be gone from TraceBuddy.' },
  'reef-off': { note: 'The reef isn’t in this version of TraceBuddy.', detail: 'This postcard will be gone from TraceBuddy.' },
}

const keptMessage = 'Reef postcards this version of TraceBuddy can’t open are still on this device. Clear all local work in Grown-ups removes them.'

function leftoverMessage(count: number) {
  return count === 1 ? '1 picture from the reef is still on this device. Remove it?'
    : `${count} pictures from the reef are still on this device. Remove them?`
}

/**
 * Every postcard the reef can't offer, whatever this build's reef and paper flags (#248), and any reef file the scene
 * doesn't name, with Remove leftover pictures. Nothing here deletes on its own: only a grown-up's Remove postcard for good
 * or Remove leftover pictures does. `revision` changes whenever the parent reloads, for example after a drawing is
 * restored, so this reads the reef again. `onCount` is above zero whenever this shows anything, so the parent can hide
 * its empty space.
 */
export function PostcardRecovery({ onCount, revision = 0 }: { onCount: (count: number) => void; revision?: number }) {
  const [loaded, setLoaded] = useState<{ attempt: number; revision: number; scene: Scene; outside: PostcardOutsideReef[]; folder: ReefFolder }>()
  const [selected, select] = useState<{ id: string; slot?: ReefSlot }>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // A list read before the last reload or change isn't shown.
  const fresh = loaded?.attempt === attempt && loaded.revision === revision ? loaded : undefined
  const scene = fresh?.scene
  const outside = fresh?.outside ?? []
  const folder = fresh?.folder
  const leftovers = folder?.state === 'readable' ? folder.leftovers : []
  // The folder holds files this build leaves to Clear all: a newer or damaged scene, or a setting it doesn't own.
  const kept = folder?.state === 'kept' || Boolean(scene && keptReef(scene))
  // What this shows: one row per postcard, or one for a scene that can't open, plus a line for leftovers, kept files or an error.
  const count = scene?.unreadable ? 1 : (scene?.paper?.recovery.length ?? 0) + outside.length
    + (leftovers.length || kept || folder?.state === 'unknown' ? 1 : 0) + (error ? 1 : 0)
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
      const files = await readReefFolder()
      if (active && isLocal()) setLoaded({ attempt, revision, scene: found, outside: listed, folder: files })
    })()
    return () => { active = false; cleared() }
  }, [attempt, onCount, revision]))

  async function change(expected: Scene, slot: ReefSlot, action: { kind: 'restore' | 'erase' | 'detach'; id: string }, isCurrent: () => boolean) {
    const isLocal = currentLocalWork()
    setBusy(true)
    const saved = await changeReefPostcard(expected, slot, action, isCurrent).catch(() => false)
    setBusy(false)
    // The adult's approval only guards the write. Showing what happened needs only the same local work.
    if (!isLocal()) return
    setError(!saved)
    setAttempt((value) => value + 1)
  }

  async function removeLeftovers(listed: readonly string[], isCurrent: () => boolean) {
    const isLocal = currentLocalWork()
    setBusy(true)
    const removed = await removeReefLeftovers(listed, isCurrent).catch(() => false)
    setBusy(false)
    if (!isLocal()) return
    // An approval that ended while the folder was read removed nothing, and that isn't an error: the list is read again.
    setError(!removed && isCurrent())
    setAttempt((value) => value + 1)
  }

  // Files this build can't read stay until Clear all (#248). A grown-up can remove leftover pictures one list at a time.
  const files = kept ? <Text accessibilityLiveRegion="polite">{keptMessage}</Text>
    : leftovers.length ? <View style={styles.row}>
      <Text accessibilityLiveRegion="polite">{leftoverMessage(leftovers.length)}</Text>
      <ReefAdultAction label="Remove leftover pictures" detail="These pictures will be gone from TraceBuddy." disabled={busy}
        onConfirm={(current) => void removeLeftovers(leftovers, current)} />
    </View>
    // A failed read: reading again can fix it.
    : folder?.state === 'unknown' ? <View style={styles.section}>
      <Text accessibilityLiveRegion="polite">Reef pictures on this device couldn’t be checked.</Text>
      <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
    </View>
    : null

  if (!scene) return null
  if (scene.unreadable && kept) return files
  if (scene.unreadable) return <View style={styles.section}>
    <Text accessibilityLiveRegion="polite">Reef postcards couldn’t open.</Text>
    {/* Try again only reads again: nothing here waits to be deleted. */}
    <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
  </View>
  if (!scene.paper?.recovery.length && !outside.length && !error && !files) return null

  return <View style={styles.section}>
    <Text variant="heading" accessibilityRole="header">Reef postcards</Text>
    {error && <Text accessibilityLiveRegion="polite">The reef changed or couldn’t save. Try again.</Text>}
    {files}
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
