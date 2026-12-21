import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { ActivityIndicator, Image, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { paramsForSource } from '../../data/catalog'
import { keepDrawingImages } from '../../data/drawingImageFiles'
import { readDrawing } from '../../data/drawingLibrary'
import { currentDrawingImageUri } from '../../data/drawingPhotos'
import type { PaperKeepsake } from '../../data/paperKeepsakeModel'
import { drawingImageUris } from '../../data/practiceImageCleanup'
import { drawingTitle } from '../../data/practiceSource'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { PaintBrushIcon, XIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { usePhotoExport } from '../draw/usePhotoExport'
import { PhotoSaveButton } from '../photos/PhotoSaveButton'
import { paperTheme } from '../paper/paperTheme'
import { photoHandoff } from '../paper/usePhotoLease'
import { resolveKeepsakeRead, singleItemViewState } from './drawingsModel'
import type { SingleItemStatus } from './drawingsModel'
import { AddPhotoPostcard } from '../reef/PostcardSource'
import { usePaperCopy } from './usePaperCopy'

function leaveKeepsake() {
  if (router.canGoBack()) router.back()
  else router.replace('/drawings')
}

type LoadedKeepsake = { requestKey: string; session: PaperKeepsake | null; status: Exclude<SingleItemStatus, 'loading'> }

/** A photo of a drawing made On paper, shown whole, with Trace again and Save to Photos. */
export default function PaperKeepsakeScreen() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>()
  const [reloadToken, setReloadToken] = useState(0)
  const requestKey = `${sessionId}:${reloadToken}`
  // The loaded photo counts only for the id and attempt it was read for: a new requested id shows loading, never the old one.
  const [loaded, setLoaded] = useState<LoadedKeepsake>()

  useEffect(() => {
    let active = true
    void readDrawing(sessionId).then((saved) => {
      if (!active) return
      const resolved = resolveKeepsakeRead({ ok: true, session: saved })
      if (resolved.kind === 'ready') setLoaded({ requestKey, session: resolved.session, status: 'ready' })
      else if (resolved.kind === 'redirect') router.replace(resolved.href)
      else setLoaded({ requestKey, session: null, status: resolved.status })
    }).catch((error: unknown) => {
      if (!active) return
      const resolved = resolveKeepsakeRead({ ok: false, error })
      if (resolved.kind === 'status') setLoaded({ requestKey, session: null, status: resolved.status })
    })
    return () => { active = false }
  }, [requestKey, sessionId])

  const current = loaded?.requestKey === requestKey ? loaded : undefined
  const status: SingleItemStatus = current ? current.status : 'loading'
  const session = current?.session ?? null

  if (status === 'ready' && session) return <Keepsake session={session} />
  const view = singleItemViewState(status, 'photo')
  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.centered}>
      {view.kind === 'loading' ? (
        <View style={styles.statusGroup} accessibilityRole="progressbar" accessibilityLabel={view.label}>
          <ActivityIndicator color={paperTheme.colors.onCamera} />
          <Text style={[styles.onDark, styles.center]}>{view.label}</Text>
          <Button label="Go back" target="adult" variant="secondary" onPress={leaveKeepsake} />
        </View>
      ) : view.kind !== 'ready' ? (
        <View style={styles.statusGroup}>
          <Text variant="heading" style={[styles.onDark, styles.center]} accessibilityLiveRegion="polite">{view.title}</Text>
          <Text style={[styles.onDark, styles.center]}>{view.detail}</Text>
          <View style={styles.stateActions}>
            {view.canRetry && <Button label="Try again" onPress={() => setReloadToken((token) => token + 1)} />}
            <Button label="Go back" target="adult" variant={view.canRetry ? 'secondary' : 'primary'} onPress={leaveKeepsake} />
          </View>
        </View>
      ) : null}
    </ScrollView>
  )
}

function Keepsake({ session }: { session: PaperKeepsake }) {
  const insets = useSafeAreaInsets()
  const [failed, setFailed] = useState(false)
  const [imageAttempt, setImageAttempt] = useState(0)
  const paperCopyBusy = useRef(false)
  const { open: openPaperCopy, busy: copyingPaper, returnFocus: paperCopyFocus, modal: paperCopyModal } = usePaperCopy(
    session.sessionId,
    { navigation: 'push', enabled: !failed, onMissingBack: leaveKeepsake },
  )
  useLayoutEffect(() => { paperCopyBusy.current = copyingPaper }, [copyingPaper])
  const { hold: photoSaveHold, saving, returnFocus, captureView, end: endPhotos } = usePhotoExport(session, {
    enabled: !failed && !copyingPaper,
    canStart: () => !paperCopyBusy.current,
  })
  const { width, height, fontScale } = useWindowDimensions()
  // Held sideways, the buttons move beside the photo so it keeps the full height.
  const wide = width > height
  const stackedHeader = fontScale >= theme.layout.stackedHeaderFontScale && width < theme.layout.threeColumns
  const title = drawingTitle(session)
  const photoUri = currentDrawingImageUri(session.paperPhoto.uri)

  // Hold the photo and its picture's files while they're on screen.
  useEffect(() => {
    const release = keepDrawingImages(drawingImageUris(session))
    return () => { void release() }
  }, [session])

  function traceAgain() {
    photoHandoff.handOff(session.source.uploadedImage?.uri)
    router.push({ pathname: '/paper/[id]', params: paramsForSource(session.source) })
  }

  return (
    <View style={[styles.page, wide && styles.wide, {
      paddingTop: insets.top + theme.space.sm,
      paddingBottom: insets.bottom + theme.space.md,
      paddingLeft: insets.left + theme.space.lg,
      paddingRight: insets.right + theme.space.lg,
    }]}>
      {captureView}
      {paperCopyModal}
      {wide ? null : (
        <View style={[styles.header, stackedHeader && styles.stackedHeader]}>
          <CanvasButton glyph={XIcon} label="Close" onPress={leaveKeepsake} style={styles.close} />
          <Text variant="heading" accessibilityRole="header" numberOfLines={stackedHeader ? 3 : 2}
            style={[styles.onDark, stackedHeader ? styles.stackedTitle : styles.title]}>{title}</Text>
          {!stackedHeader && <View style={styles.close} />}
        </View>
      )}
      <View style={[styles.photo, !wide && styles.photoUpright]}>
        {failed ? (
          <View style={styles.statusGroup}>
            <Text variant="heading" style={[styles.onDark, styles.center]} accessibilityLiveRegion="polite">This photo couldn’t open.</Text>
            <Text style={[styles.onDark, styles.center]}>Try again, trace this picture again, or go back.</Text>
            <Button label="Try again" target="adult" variant="secondary"
              onPress={() => { setFailed(false); setImageAttempt((attempt) => attempt + 1) }} />
          </View>
        ) : (
          <Image key={`${photoUri}-${imageAttempt}`} source={{ uri: photoUri }} resizeMode="contain" style={StyleSheet.absoluteFill}
            accessible accessibilityRole="image" accessibilityLabel={`Photo of your drawing: ${title}`} onError={() => setFailed(true)} />
        )}
      </View>
      {/* Held sideways, the 240 pt column scrolls so every control stays reachable at large text sizes. */}
      <ScrollView alwaysBounceVertical={false} style={wide ? styles.side : styles.below} contentContainerStyle={wide ? styles.sideContent : styles.actions}>
        {wide ? <>
          <CanvasButton glyph={XIcon} label="Close" onPress={leaveKeepsake} style={styles.close} />
          <Text variant="heading" accessibilityRole="header" numberOfLines={3} style={[styles.onDark, styles.sideTitle]}>{title}</Text>
        </> : null}
        <PhotoSaveButton ref={returnFocus} hold={photoSaveHold} busy={saving} disabled={failed || copyingPaper} style={!wide && styles.action} />
        <CanvasButton ref={paperCopyFocus} glyph={PaintBrushIcon} label="Decorate a copy" showLabel
          accessibilityHint="Opens a separate editable copy of this photo."
          disabled={failed || saving || copyingPaper} onPress={() => { endPhotos(); openPaperCopy() }} style={!wide && styles.action} />
        <AddPhotoPostcard session={session} onOpen={endPhotos} disabled={failed || saving || copyingPaper} />
        <Button label="Trace again" haptic accessibilityHint="Opens this picture on paper"
          disabled={saving || copyingPaper} onPress={traceAgain} style={!wide && styles.action} />
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: paperTheme.colors.backdrop, gap: theme.space.md },
  wide: { flexDirection: 'row' },
  side: { width: paperTheme.size.sideColumn, flexGrow: 0 },
  sideContent: { flexGrow: 1, justifyContent: 'center', gap: theme.space.md },
  sideTitle: { textAlignVertical: 'center' },
  centered: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: theme.space.xl },
  statusGroup: { alignItems: 'center', justifyContent: 'center', gap: theme.space.md, maxWidth: paperTheme.size.cardMaxWidth },
  stateActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: theme.space.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.space.md },
  stackedHeader: { flexDirection: 'column', alignItems: 'flex-start', gap: theme.space.sm },
  stackedTitle: { textAlign: 'left' },
  close: { width: theme.target.child },
  title: { flex: 1, textAlign: 'center' },
  onDark: { color: paperTheme.colors.onCamera },
  center: { textAlign: 'center' },
  photo: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  photoUpright: { minHeight: paperTheme.size.reviewPhotoMin },
  below: { flexGrow: 0, flexShrink: 1, alignSelf: 'center', width: '100%', maxWidth: paperTheme.size.cardMaxWidth },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.md },
  action: { flexGrow: 1 },
})
