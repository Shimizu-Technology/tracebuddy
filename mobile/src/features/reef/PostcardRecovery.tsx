import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { readDrawing } from '../../data/drawingLibrary'
import { currentLocalWork, onLocalClear } from '../../data/localClearAdmission'
import { postcardBlocked } from '../../data/paperQuarantine'
import { changeReefPostcard, isReefPicture, keptReef, openPostcardSlot, postcardsLocked, postcardsOutsideReef, readReefFolder, readReefScene, reefSlotIndexes, reefSlotLabels, removeReefLeftovers, slotPostcard } from '../../data/reefScene'
import type { PostcardOutsideReef, ReefFolder } from '../../data/reefScene'
import type { ReefSlot } from '../../data/reefScene'
import type { Scene } from '../../data/reefSceneRecord'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { reefCutoutEnabled, reefEnabled, reefPaperEnabled, traceBuddy2Enabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PostcardArtwork } from './PostcardArtwork'
import { ReefAdultAction } from './ReefAdultAction'

const cutoutHidden = (card: ReefPostcard) => card.kind === 'cutout' && !reefCutoutEnabled

const outsideReason: Record<PostcardOutsideReef['reason'], { note: string; detail: string }> = {
  deleted: { note: 'Its drawing is in Recently Deleted.', detail: 'This postcard will be gone from TraceBuddy. Its drawing stays in Recently Deleted.' },
  missing: { note: 'Its drawing is no longer on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  unreadable: { note: 'Its drawing can’t be opened on this device.', detail: 'This postcard will be gone from TraceBuddy.' },
  // Its own copy is missing while another can't be read: the drawing could be in that copy, or gone (#248).
  unknown: { note: 'TraceBuddy can’t tell where its drawing is.', detail: 'This postcard will be gone from TraceBuddy.' },
  'reef-off': { note: 'The reef isn’t in this version of TraceBuddy.', detail: 'This postcard will be gone from TraceBuddy.' },
}

/**
 * Where a grown-up clears everything in this build (#248, round 11). The 1.x screen opens this list too, but has no Grown-ups:
 * there the button is Clear local work on the home screen. Each says the exact button label.
 */
const clearAllPlace = traceBuddy2Enabled ? 'Clear all local work in Grown-ups' : 'Clear local work on the home screen'
const keptMessage = `Reef postcards this version of TraceBuddy can’t open are still on this device. ${clearAllPlace} removes them.`

/** A PNG counts as a picture, and anything else (a staging folder, a temporary scene, any other file) as a file (#248). */
function counted(names: readonly string[]) {
  const pictures = names.filter(isReefPicture).length
  const files = names.length - pictures
  const picturePart = pictures === 1 ? '1 picture' : `${pictures} pictures`
  const filePart = (other: string) => files === 1 ? `1 ${other}file` : `${files} ${other}files`
  const phrase = pictures && files ? `${picturePart} and ${filePart('other ')}` : pictures ? picturePart : filePart('')
  const one = names.length === 1
  return { phrase: `${phrase} from the reef ${one ? 'is' : 'are'} still on this device.`, them: one ? 'it' : 'them', files }
}

/** For entries Remove leftover files may delete. */
function leftoverMessage(names: readonly string[]) {
  const { phrase, them } = counted(names)
  return `${phrase} Remove ${them}?`
}

/** For entries no rule lets TraceBuddy remove one by one: a name it doesn’t recognise. */
function unlistedMessage(names: readonly string[]) {
  const { phrase, them } = counted(names)
  return `${phrase} Only ${clearAllPlace} removes ${them}.`
}

/**
 * Every postcard the reef can't offer, whatever this build's reef and paper flags (#248), and any reef file no source names,
 * with Remove leftover files. Nothing here deletes on its own: only a grown-up's Remove postcard for good or Remove leftover
 * files does. `revision` changes whenever the parent reloads, for example after a drawing is restored, so this reads the reef
 * again. `onCount` is above zero whenever this shows anything, so the parent can hide its empty space.
 */
export function PostcardRecovery({ onCount, revision = 0 }: { onCount: (count: number) => void; revision?: number }) {
  const [loaded, setLoaded] = useState<{ attempt: number; revision: number; scene: Scene; outside: PostcardOutsideReef[]; folder: ReefFolder }>()
  const [selected, select] = useState<{ id: string; slot?: ReefSlot }>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  // Kids double-tap (#248, round 10): one change at a time. A second confirm while a write runs does nothing.
  const working = useRef(false)
  const [attempt, setAttempt] = useState(0)
  // A list read before the last reload or change isn't shown.
  const fresh = loaded?.attempt === attempt && loaded.revision === revision ? loaded : undefined
  const scene = fresh?.scene
  const outside = fresh?.outside ?? []
  const folder = fresh?.folder
  const leftovers = folder?.state === 'readable' ? folder.leftovers : []
  const unlisted = folder?.state === 'readable' ? folder.kept : []
  // A source this build can't read: a newer or damaged scene, or a setting it doesn't own. Its files stay until Clear all.
  const kept = folder?.state === 'kept' || Boolean(scene && keptReef(scene))
  // Invariant I3 (#248): every postcard change writes the reef, and no write passes while a source can't be read. Its postcards
  // are still listed, with the Clear all guidance and no control that would always fail.
  const locked = kept || Boolean(scene && postcardsLocked(scene))
  // What this shows: one row per postcard, or one for a scene that can't open, plus a line each for leftovers, entries only
  // Clear all removes, kept files or a failed read, and an error.
  const count = scene?.unreadable ? 1 : (scene?.paper?.recovery.length ?? 0) + outside.length
    + (kept || folder?.state === 'unknown' ? 1 : (leftovers.length ? 1 : 0) + (unlisted.length ? 1 : 0)) + (error ? 1 : 0)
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
    if (working.current) return
    working.current = true
    const isLocal = currentLocalWork()
    setBusy(true)
    const saved = await changeReefPostcard(expected, slot, action, isCurrent).catch(() => false)
    working.current = false
    setBusy(false)
    // The adult's approval only guards the write. Showing what happened needs only the same local work.
    if (!isLocal()) return
    setError(!saved)
    setAttempt((value) => value + 1)
  }

  async function removeLeftovers(listed: readonly string[], isCurrent: () => boolean) {
    if (working.current) return
    working.current = true
    const isLocal = currentLocalWork()
    setBusy(true)
    const removed = await removeReefLeftovers(listed, isCurrent).catch(() => false)
    working.current = false
    setBusy(false)
    if (!isLocal()) return
    // An approval that ended while the folder was read removed nothing, and that isn't an error: the list is read again.
    setError(!removed && isCurrent())
    setAttempt((value) => value + 1)
  }

  // Files this build can't read stay until Clear all (#248). A grown-up can remove leftover files one list at a time.
  const files = kept ? <Text accessibilityLiveRegion="polite">{keptMessage}</Text>
    // A failed read: reading again can fix it.
    : folder?.state === 'unknown' ? <View style={styles.section}>
      <Text accessibilityLiveRegion="polite">Reef files on this device couldn’t be checked.</Text>
      <Button label="Try again" target="adult" variant="secondary" onPress={() => setAttempt((value) => value + 1)} />
    </View>
    : leftovers.length || unlisted.length ? <>
      {leftovers.length > 0 && <View style={styles.row}>
        <Text accessibilityLiveRegion="polite">{leftoverMessage(leftovers)}</Text>
        <ReefAdultAction label="Remove leftover files" disabled={busy}
          detail={counted(leftovers).files ? 'These files will be gone from TraceBuddy.' : 'These pictures will be gone from TraceBuddy.'}
          onConfirm={(current) => void removeLeftovers(leftovers, current)} />
      </View>}
      {unlisted.length > 0 && <Text accessibilityLiveRegion="polite">{unlistedMessage(unlisted)}</Text>}
    </>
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
    {outside.map(({ slot, card, reason }, index) => <View key={card.id} style={styles.row}>
      <PostcardArtwork card={card} side={112} hidden
        placeholder={cutoutHidden(card) ? `Paper drawing cutout ${index + 1}` : undefined} />
      <Text tone="muted">{outsideReason[reason].note}</Text>
      {!locked && <ReefAdultAction label="Remove postcard for good" detail={outsideReason[reason].detail} disabled={busy}
        onConfirm={(current) => void change(scene, slot, { kind: 'detach', id: card.id }, current)} />}
    </View>)}
    {scene.paper?.recovery.map((card, index) => {
      const restoring = selected?.id === card.id
      const slot = restoring ? selected.slot : undefined
      const full = openPostcardSlot(scene) === undefined
      const label = cutoutHidden(card) ? `Paper drawing cutout ${outside.length + index + 1}` : undefined
      return <View key={card.id} style={styles.row}>
        <PostcardArtwork card={card} side={112} placeholder={label} />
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
        </> : !locked && <>
          {/* A blocked postcard (reef or paper off, or quarantined) can only be removed, never brought back into view (#248). */}
          {!cutoutHidden(card) && !postcardBlocked(card, reefPaperEnabled) && <Button label="Restore postcard" target="adult" variant="secondary" disabled={busy} onPress={() => {
            setError(false)
            select({ id: card.id, slot: openPostcardSlot(scene) })
          }} />}
          <ReefAdultAction label="Remove postcard for good" detail={label ? `${label} will be gone from TraceBuddy.` : 'This postcard will be gone from TraceBuddy.'} disabled={busy}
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
