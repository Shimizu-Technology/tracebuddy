import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, Platform, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { router, useFocusEffect } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { SafeAreaView } from 'react-native-safe-area-context'

import { readArtistLevel, writeArtistLevel } from '../../data/artistLevel'
import type { ArtLevel } from '../../data/catalog'
import { pickDrawingBackup } from '../../data/drawingBackup'
import { localClearState, runLocalClear, subscribeLocalClear } from '../../data/localClear'
import { hasStoredPostcards } from '../../data/reefScene'
import { backupContents, backupProblem, backupTransfer, drawingCount, restoreTransfer } from '../transfers/backupTransfer'
import type { PickedDrawingBackup } from '../transfers/backupTransfer'
import { drawingBackupApproval, transferHold, useNativeTransfer } from '../transfers/useNativeTransfer'
import { Button } from '../../ui/Button'
import { HoldButton } from '../../ui/HoldButton'
import { LockIcon } from '../../ui/icons'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { reefEnabled, reefPaperEnabled } from '../../devKit'
import { LegacyReefRepair } from '../reef/LegacyReefRepair'
import { paperReviewAvailable } from '../reef/paperReviewNative'
import { ArtistChoice } from './ArtistChoice'
import { ClearLocalWork, LocalClearProgress } from './ClearLocalWork'
import { grownUpPrivacyNotes, privacyNotesHeading } from './privacyNotes'
import { useClearConfirmation } from './useClearConfirmation'

export default function GrownUpsScreen() {
  const [level, setLevel] = useState<ArtLevel | null>(null)
  // Postcards an earlier build stored, which can be in device backups even with the reef off (#248).
  const [postcards, setPostcards] = useState<false | 'pictures' | 'files'>(false)
  const [unlocked, setUnlocked] = useState(false)
  const [fileChoice, setFileChoice] = useState<'choosing' | 'settling' | null>(null)
  const [selection, setSelection] = useState<PickedDrawingBackup | null>(null)
  const [fileProblem, setFileProblem] = useState('')
  const pickSequence = useRef(0)
  const pickerOpen = useRef(false)
  const mounted = useRef(false)
  const clearState = useSyncExternalStore(subscribeLocalClear, localClearState)
  const clearing = clearState.phase === 'clearing'
  const { dialog, opener: clearOpener, open: openClear, cancel: cancelClear } = useClearConfirmation(() => {
    discardSelection()
    void runLocalClear('clear')
  })
  const transfer = useNativeTransfer(unlocked ? 'drawing backups' : null, drawingBackupApproval)
  usePreventRemove(transfer.finishing || clearing || dialog !== null, cancelClear)
  const transferBusy = transfer.finishing || transfer.restoring || clearing
  const transferDisabled = fileChoice !== null || transferBusy
  const { width, height } = useWindowDimensions()

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useFocusEffect(useCallback(() => {
    let active = true
    void readArtistLevel().then((value) => { if (active) setLevel(value) }).catch(() => undefined)
    void hasStoredPostcards().then((value) => { if (active) setPostcards(value) }).catch(() => undefined)
    return () => {
      active = false
      pickSequence.current += 1
      if (pickerOpen.current) setFileChoice('settling')
      setSelection(null)
      setFileProblem('')
      setUnlocked(false)
      cancelClear()
    }
  }, [cancelClear]))

  async function pick(value: ArtLevel) {
    try {
      await writeArtistLevel(value)
      setLevel(value)
    } catch {
      Alert.alert('Could not save your choice', 'Try choosing an artist again.')
    }
  }

  async function chooseFile() {
    if (!unlocked || pickerOpen.current || transferBusy) return
    pickerOpen.current = true
    const id = ++pickSequence.current
    const isCurrent = () => mounted.current && id === pickSequence.current
    setFileChoice('choosing')
    setFileProblem('')
    setSelection(null)
    try {
      // Android's document picker backgrounds TraceBuddy. It can only populate an unapproved selection.
      // A fresh hold and grown-up decision are required after returning before any library write can start.
      const picked = await pickDrawingBackup(isCurrent)
      if (isCurrent()) setSelection(picked)
    } catch (error) {
      if (isCurrent()) setFileProblem(backupProblem('restore', error).detail)
    } finally {
      pickerOpen.current = false
      if (mounted.current) setFileChoice(null)
    }
  }

  function discardSelection() {
    pickSequence.current += 1
    setSelection(null)
    if (pickerOpen.current) setFileChoice('settling')
  }

  return (
    <SafeAreaView style={styles.page}>
      <PageHeader title="Grown-ups" onBack={dialog ? cancelClear : undefined} />
      <ScrollView contentContainerStyle={styles.content}>
        {clearing ? <LocalClearProgress /> : dialog ? <ClearLocalWork {...dialog} /> : unlocked ? <>
          {clearState.result === 'not-started' && <Text accessibilityLiveRegion="polite">
            Clear all couldn’t start. Your work is still here. Check that there’s space on this device, then try again.
          </Text>}
          <ArtistChoice level={level} onPick={(value) => void pick(value)} />
          {reefEnabled && <LegacyReefRepair disabled={transferDisabled} />}
          <View style={styles.section}>
            <Text variant="heading" accessibilityRole="header">Recently Deleted</Text>
            <Text tone="muted">Bring back a drawing that was deleted or started over, or remove it for good.</Text>
            <Button label="Open Recently Deleted" target="adult" variant="secondary" disabled={transferDisabled}
              onPress={() => router.push('/recently-deleted')} />
          </View>
          {Platform.OS !== 'web' && (
            <View style={styles.backup}>
              <Text variant="heading" accessibilityRole="header">Drawing backups</Text>
              <Text tone="muted">{backupContents} Choose a file to review before restoring it.</Text>
              <Button label="Back up drawings" target="adult" disabled={transferDisabled}
                {...transferHold('Back up drawings', (tag) => transfer.start(tag, backupTransfer({
                  width: Math.max(1, width - 20), height: Math.max(430, height - 280),
                })), !transferDisabled)} />
              <Text tone="muted">Hold to back up</Text>
              {selection && <Text>{selection.name} · {selection.date} · {drawingCount(selection.backup.drawings.length)}</Text>}
              <Button label={selection ? 'Review restore' : 'Choose backup file'} target="adult" variant="secondary" disabled={transferDisabled}
                {...(selection ? transferHold('Review restore', (tag) => {
                  if (transfer.start(tag, restoreTransfer(selection))) setSelection(null)
                }, !transferDisabled) : { onPress: () => { void chooseFile() } })} />
              {selection && <Text tone="muted">Hold to review the restore</Text>}
              {transfer.restoring && <Text accessibilityLiveRegion="polite">A restore is still running. You can back up or restore drawings when it finishes.</Text>}
              {fileChoice === 'choosing' && <Text accessibilityLiveRegion="polite">Getting the backup ready. Choose a file, or cancel to go back.</Text>}
              {fileChoice === 'settling' && <Text accessibilityLiveRegion="polite">Finishing the file choice…</Text>}
              {(fileChoice === 'choosing' || selection) && <Button label={fileChoice === 'choosing' ? 'Cancel file choice' : 'Clear selection'} target="adult"
                variant="quiet" onPress={discardSelection} />}
              {fileProblem ? <Text accessibilityLiveRegion="polite">{fileProblem}</Text> : null}
            </View>
          )}
          {Platform.OS !== 'web' && (
            <View style={styles.section}>
              <Text variant="heading" accessibilityRole="header">{privacyNotesHeading}</Text>
              {grownUpPrivacyNotes({ reef: reefEnabled, paper: reefPaperEnabled && paperReviewAvailable(), postcards }).map((note) => <Text key={note} tone="muted">{note}</Text>)}
            </View>
          )}
          <View style={styles.section}>
            <Button ref={clearOpener} label="Clear all local work" target="adult" variant="secondary" onPress={openClear} />
          </View>
        </> : <HoldButton label="Open grown-up settings" glyph={LockIcon} parentGate onConfirm={() => setUnlocked(true)} />}
      </ScrollView>
      {transfer.sheet}
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.space.lg, width: '100%', maxWidth: theme.sample.maxContentWidth, alignSelf: 'center', gap: theme.space.xl },
  section: { gap: theme.space.md },
  backup: { gap: theme.space.md, paddingBottom: theme.space.xl },
})
