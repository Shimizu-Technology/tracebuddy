import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { paramsForSource } from '../../data/catalog'
import { keepDrawingImages } from '../../data/drawingImageFiles'
import { copyDrawing, deleteDrawingVersion, isLibraryReplayRepairError, isWorthKeeping, readDrawing, readDrawingToDelete } from '../../data/drawingLibrary'
import { checkSpace } from '../../data/libraryRecoveryText'
import { drawingImageUris } from '../../data/practiceImageCleanup'
import { drawingTitle } from '../../data/practiceSource'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { HoldButton } from '../../ui/HoldButton'
import { CameraIcon, CopyIcon, PaintBrushIcon, PencilSimpleIcon, TrashIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { usePhotoExport } from '../draw/usePhotoExport'
import { photoHandoff } from '../paper/usePhotoLease'
import { PhotoSaveButton } from '../photos/PhotoSaveButton'
import { AddPhotoPostcard } from '../reef/PostcardSource'
import { createDrawingMenuChange } from './drawingMenuChange'
import { singleItemReadStatus, singleItemViewState } from './drawingsModel'
import type { SingleItemStatus } from './drawingsModel'
import type { RemovalProblem, RemovalTarget } from './removalFlow'
import { RemovalSheet } from './RemovalSheet'
import { useRemovalCheck } from './useRemovalCheck'
import { usePaperCopy } from './usePaperCopy'

function leaveMenu() {
  if (router.canGoBack()) router.back()
  else router.replace('/drawings')
}

type LoadedDrawing = { requestKey: string; session: SavedPracticeSession | null; status: Exclude<SingleItemStatus, 'loading'> }

export default function DrawingMenu() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>()
  const [reloadToken, setReloadToken] = useState(0)
  const requestKey = `${sessionId}:${reloadToken}`
  const [loaded, setLoaded] = useState<LoadedDrawing>()
  // The loaded drawing counts only for the id and attempt it was read for: a new requested id shows loading, never the old one.
  const current = loaded?.requestKey === requestKey ? loaded : undefined
  const status: SingleItemStatus = current ? current.status : 'loading'
  const session = current?.session ?? null
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  // Copy and Delete disarm Save to Photos at once and end a flow a queued hold already started (drawingMenuChange).
  const [menu] = useState(() => createDrawingMenuChange({
    setBusy,
    setClosing,
    failed: (threw) => Alert.alert('Could not update drawing', threw ? `${checkSpace}.` : 'Try again in a moment.'),
  }))
  const paperCopyBusy = useRef(false)
  const { open: openPaperCopy, busy: copyingPaper, returnFocus: paperCopyFocus, modal: paperCopyModal } = usePaperCopy(
    session?.paperPhoto ? session.sessionId : undefined,
    { navigation: 'replace', enabled: Boolean(session?.paperPhoto) && !busy && !closing, onMissingBack: leaveMenu },
  )
  useLayoutEffect(() => { paperCopyBusy.current = copyingPaper }, [copyingPaper])
  const { hold: photoSaveHold, saving, returnFocus, captureView, end } = usePhotoExport(session, {
    enabled: !busy && !closing && !copyingPaper,
    canStart: () => menu.canStartPhotos() && !paperCopyBusy.current,
  })
  useLayoutEffect(() => { menu.attachPhotos(end) }, [end, menu])

  useEffect(() => {
    let active = true
    void readDrawing(sessionId).then((value) => {
      if (!active) return
      setLoaded({ requestKey, session: value, status: singleItemReadStatus({ ok: true, session: value }) })
    }).catch((error: unknown) => {
      if (!active) return
      setLoaded({ requestKey, session: null, status: singleItemReadStatus({ ok: false, error }) })
    })
    return () => { active = false }
  }, [requestKey, sessionId])

  useEffect(() => {
    if (!session) return undefined
    const release = keepDrawingImages(drawingImageUris(session))
    return () => { void release() }
  }, [session])

  usePreventRemove(busy, () => undefined)
  // Delete's own sheet closes first, so the menu never goes away under it.
  const removal = useRemovalCheck(requestKey)
  const [removalShown, setRemovalShown] = useState(false)
  useEffect(() => { if (closing && !busy && !removalShown) leaveMenu() }, [busy, closing, removalShown])

  const change = (action: () => Promise<boolean>) => menu.change(action)

  /** Reads what is there now, with marks an open page hasn't saved yet. Only exactly that can then be deleted. */
  async function readRemoval(): Promise<RemovalTarget | null> {
    const found = await readDrawingToDelete(sessionId)
    if (!found) {
      setReloadToken((token) => token + 1)
      return null
    }
    return {
      title: drawingTitle(found.session),
      kept: isWorthKeeping(found.session, 'delete'),
      async remove(isCurrent) {
        let problem: RemovalProblem = 'failed'
        const done = await menu.change(async () => {
          const outcome = await deleteDrawingVersion(sessionId, found.version, isCurrent)
          if (outcome === 'changed') problem = 'changed'
          return outcome === 'deleted'
        }, (_threw, error) => { if (isLibraryReplayRepairError(error) && error.reason === 'insufficient-space') problem = 'full' })
        return done ? 'done' : problem
      },
    }
  }

  if (status !== 'ready' || !session) {
    const view = singleItemViewState(status, 'drawing')
    return (
      <ScrollView contentContainerStyle={styles.state}>
        {view.kind === 'loading' ? (
          <View style={styles.stateGroup} accessibilityRole="progressbar" accessibilityLabel={view.label}>
            <ActivityIndicator color={theme.colors.ink} />
            <Text tone="muted">{view.label}</Text>
          </View>
        ) : view.kind !== 'ready' ? (
          <View style={styles.stateGroup}>
            <Text variant="heading" style={styles.center} accessibilityLiveRegion="polite">{view.title}</Text>
            <Text tone="muted" style={styles.center}>{view.detail}</Text>
            <View style={styles.stateActions}>
              {view.canRetry && <Button label="Try again" target="adult" onPress={() => setReloadToken((token) => token + 1)} />}
              <Button label="Go back" target="adult" variant={view.canRetry ? 'secondary' : 'primary'} onPress={leaveMenu} />
            </View>
          </View>
        ) : null}
      </ScrollView>
    )
  }

  return (
    <View style={styles.page}>
      {captureView}
      {paperCopyModal}
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="heading" accessibilityRole="header">{drawingTitle(session)}</Text>
        {/* A paper keepsake is a photo: it can be decorated as a separate copy or traced again. */}
        {session.paperPhoto ? <>
          <CanvasButton ref={paperCopyFocus} glyph={PaintBrushIcon} label="Decorate a copy" showLabel
            accessibilityHint="Opens a separate editable copy of this photo."
            disabled={busy || saving || copyingPaper} style={styles.option}
            onPress={() => { end(); openPaperCopy() }} />
          <CanvasButton glyph={CameraIcon} label="Trace again" showLabel disabled={busy || saving || copyingPaper} style={styles.option}
            onPress={() => {
              photoHandoff.handOff(session.source.uploadedImage?.uri)
              router.replace({ pathname: '/paper/[id]', params: paramsForSource(session.source) })
            }} />
        </> : <>
          <CanvasButton glyph={CopyIcon} label="Copy" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => void change(() => copyDrawing(session))} />
          <CanvasButton glyph={PencilSimpleIcon} label="Start fresh" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => {
              photoHandoff.handOff(session.source.uploadedImage?.uri)
              router.replace({ pathname: '/draw/[id]', params: { id: session.source.drawingId, sessionId, fresh: '1' } })
            }} />
        </>}
        <PhotoSaveButton ref={returnFocus} hold={photoSaveHold} busy={saving} disabled={busy || closing || copyingPaper} style={styles.option} />
        <AddPhotoPostcard session={session} onOpen={end} disabled={busy || saving || closing || copyingPaper} />
        <HoldButton glyph={TrashIcon} label="Delete" opensCheck disabled={busy || saving || closing || copyingPaper}
          onConfirm={() => { setRemovalShown(true); removal.open(readRemoval) }} />
      </ScrollView>
      <RemovalSheet check={removal} action="delete" onClosed={() => setRemovalShown(false)} />
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { padding: theme.space.lg, paddingTop: theme.space.xl, gap: theme.space.xs },
  state: { flexGrow: 1, padding: theme.space.lg, paddingTop: theme.space.xl, justifyContent: 'center', alignItems: 'center' },
  stateGroup: { alignItems: 'center', gap: theme.space.md },
  stateActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: theme.space.sm },
  center: { textAlign: 'center' },
  option: { backgroundColor: theme.colors.background, justifyContent: 'flex-start' },
})
