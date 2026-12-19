import { drawingTitle } from '../../data/practiceSource'
import { useEffect, useLayoutEffect, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { paramsForSource } from '../../data/catalog'
import { copyDrawing, deleteDrawing, readDrawing } from '../../data/drawingLibrary'
import { checkSpace } from '../../data/libraryRecoveryText'
import { CanvasButton } from '../../ui/CanvasButton'
import { HoldButton } from '../../ui/HoldButton'
import { CameraIcon, CopyIcon, PencilSimpleIcon, TrashIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { usePhotoExport } from '../draw/usePhotoExport'
import { PhotoSaveButton } from '../photos/PhotoSaveButton'
import { createDrawingMenuChange } from './drawingMenuChange'

export default function DrawingMenu() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>()
  // The loaded drawing counts only for the id it was read for: a new requested id shows loading, never the old one.
  const [loaded, setLoaded] = useState<{ id: string; session: SavedPracticeSession | null }>()
  const session = loaded?.id === sessionId ? loaded.session : undefined
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  // Copy and Delete disarm Save to Photos at once and end a flow a queued hold already started (drawingMenuChange).
  const [menu] = useState(() => createDrawingMenuChange({
    setBusy,
    setClosing,
    failed: (threw) => Alert.alert('Could not update drawing', threw ? `${checkSpace}.` : 'Try again in a moment.'),
  }))
  const { hold: photoSaveHold, saving, returnFocus, captureView, end } = usePhotoExport(session, { enabled: !busy && !closing, canStart: menu.canStartPhotos })
  useLayoutEffect(() => { menu.attachPhotos(end) }, [end, menu])

  useEffect(() => {
    let active = true
    void readDrawing(sessionId).then((value) => { if (active) setLoaded({ id: sessionId, session: value }) })
      .catch(() => { if (active) setLoaded({ id: sessionId, session: null }) })
    return () => { active = false }
  }, [sessionId])

  usePreventRemove(busy, () => undefined)
  useEffect(() => { if (closing && !busy) router.back() }, [busy, closing])

  const change = (action: () => Promise<boolean>) => menu.change(action)

  if (!session) return <View style={styles.content}>
    {session === undefined ? <ActivityIndicator color={theme.colors.ink} /> : <Text>This drawing is unavailable.</Text>}
  </View>

  return (
    <View style={styles.page}>
      {captureView}
      <ScrollView contentContainerStyle={styles.content}>
        <Text variant="heading" accessibilityRole="header">{drawingTitle(session)}</Text>
        {/* A paper keepsake is a photo: it can be traced again, not copied or redrawn. */}
        {session.paperPhoto ? (
          <CanvasButton glyph={CameraIcon} label="Trace again" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => router.replace({ pathname: '/paper/[id]', params: paramsForSource(session.source) })} />
        ) : <>
          <CanvasButton glyph={CopyIcon} label="Copy" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => void change(() => copyDrawing(session))} />
          <CanvasButton glyph={PencilSimpleIcon} label="Start fresh" showLabel disabled={busy || saving} style={styles.option}
            onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: session.source.drawingId, sessionId, fresh: '1' } })} />
        </>}
        <PhotoSaveButton ref={returnFocus} hold={photoSaveHold} busy={saving} disabled={busy || closing} style={styles.option} />
        <HoldButton glyph={TrashIcon} label="Delete" disabled={busy || saving} onConfirm={() => void change(() => deleteDrawing(sessionId))} />
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { padding: theme.space.lg, paddingTop: theme.space.xl, gap: theme.space.xs },
  option: { backgroundColor: theme.colors.background, justifyContent: 'flex-start' },
})
