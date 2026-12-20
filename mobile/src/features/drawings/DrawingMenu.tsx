import { useEffect, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { paramsForSource } from '../../data/catalog'
import { keepDrawingImages } from '../../data/drawingImageFiles'
import { copyDrawing, deleteDrawing, readDrawing } from '../../data/drawingLibrary'
import { checkSpace } from '../../data/libraryRecoveryText'
import { drawingImageUris } from '../../data/practiceImageCleanup'
import { drawingTitle } from '../../data/practiceSource'
import { isUnreadableDrawingRecordError } from '../../data/previousWorkRecord'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { HoldButton } from '../../ui/HoldButton'
import { CameraIcon, CopyIcon, DownloadSimpleIcon, PencilSimpleIcon, TrashIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { usePhotoExport } from '../draw/usePhotoExport'
import { photoHandoff } from '../paper/usePhotoLease'
import { singleItemViewState } from './drawingsModel'
import type { SingleItemStatus } from './drawingsModel'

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
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  const working = useRef(false)
  const { saveToPhotos, saving, captureView } = usePhotoExport()

  useEffect(() => {
    let active = true
    void readDrawing(sessionId).then((value) => {
      if (!active) return
      setLoaded({ requestKey, session: value, status: value ? 'ready' : 'missing' })
    }).catch((error: unknown) => {
      if (!active) return
      setLoaded({ requestKey, session: null, status: isUnreadableDrawingRecordError(error) ? 'unreadable' : 'failed' })
    })
    return () => { active = false }
  }, [requestKey, sessionId])

  const current = loaded?.requestKey === requestKey ? loaded : undefined
  const status: SingleItemStatus = current ? current.status : 'loading'
  const session = current?.session ?? null

  useEffect(() => {
    if (!session) return undefined
    const release = keepDrawingImages(drawingImageUris(session))
    return () => { void release() }
  }, [session])

  usePreventRemove(busy, () => undefined)
  useEffect(() => { if (closing && !busy) leaveMenu() }, [busy, closing])

  async function change(action: () => Promise<boolean>) {
    if (working.current) return
    working.current = true
    setBusy(true)
    try {
      if (await action()) setClosing(true)
      else Alert.alert('Could not update drawing', 'Try again in a moment.')
    } catch {
      Alert.alert('Could not update drawing', `${checkSpace}.`)
    } finally {
      working.current = false
      setBusy(false)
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
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="heading" accessibilityRole="header">{drawingTitle(session)}</Text>
        {/* A paper keepsake is a photo: it can be traced again, not copied or redrawn. */}
        {session.paperPhoto ? (
          <CanvasButton glyph={CameraIcon} label="Trace again" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => {
              photoHandoff.handOff(session.source.uploadedImage?.uri)
              router.replace({ pathname: '/paper/[id]', params: paramsForSource(session.source) })
            }} />
        ) : <>
          <CanvasButton glyph={CopyIcon} label="Copy" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => void change(() => copyDrawing(session))} />
          <CanvasButton glyph={PencilSimpleIcon} label="Start fresh" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: session.source.drawingId, sessionId, fresh: '1' } })} />
        </>}
        <CanvasButton glyph={DownloadSimpleIcon} label={saving ? 'Saving…' : 'Save to Photos'} showLabel disabled={busy || saving} style={styles.option}
          onPress={() => void saveToPhotos(session)} />
        <HoldButton glyph={TrashIcon} label="Delete" disabled={busy || saving} onConfirm={() => void change(() => deleteDrawing(sessionId))} />
      </ScrollView>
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
