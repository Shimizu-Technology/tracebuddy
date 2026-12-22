import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, FlatList, StyleSheet, TextInput, View, useWindowDimensions } from 'react-native'
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'

import { continueDrawing } from '../../../finishFindModel'
import { blankPictureId } from '../../data/blankPage'
import { sideFitEnabled } from '../../devKit'
import { catalogPictures, resolvePicture } from '../../data/catalog'
import type { ArtLevel, Picture } from '../../data/catalog'
import { useDrawingLibrary } from '../../data/drawingLibrary'
import { pickDrawingPhoto } from '../../data/drawingPhotos'
import { groupsForPictures } from '../../data/pictureGroups'
import { Icon } from '../../ui/Icon'
import { FishSimpleIcon, ImageIcon, PencilLineIcon, TextAaIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { LessonShelf } from '../learn/LessonShelf'
import { PictureArt } from '../picture/PictureArt'
import { PictureTile } from '../picture/PictureTile'
import { picturePastel } from '../picture/picturePastel'
import { usePictureGrid } from '../picture/usePictureGrid'
import { ArtistChoice } from './ArtistChoice'
import { HomeBar, Wordmark } from './HomeBar'
import { featuredSubjectIds, recentWork, searchSubjects, subjectsFor } from './homeModel'
import { PictureShelf, PictureShelfPlaceholder } from './PictureShelf'
import { RecentWork } from './RecentWork'
import { RetryNotice } from './RetryNotice'
import { useArtistLevel } from './useArtistLevel'
import { useFavorites } from './useFavorites'

type PictureGroup = ReturnType<typeof groupsForPictures>[number]
type GridTile = { kind: 'group'; group: PictureGroup } | { kind: 'picture'; picture: Picture }

const makeYourOwn = [
  { id: 'photo', label: 'My photo', icon: ImageIcon, pastel: theme.pastels.sky },
  { id: 'words', label: 'My words', icon: TextAaIcon, pastel: theme.pastels.butter },
] as const

const resolveSubject = (id: string, level: ArtLevel) => resolvePicture({ id, level })

export default function HomeScreen() {
  const screen = useWindowDimensions()
  const rail = screen.width > screen.height && screen.height < theme.layout.compactLandscapeHeight
  const [listWidth, setListWidth] = useState<number>()
  const { contentWidth, fontScale, columns, tileWidth } = usePictureGrid(listWidth)
  const { lessons } = useLocalSearchParams<{ lessons?: string }>()
  const grid = useRef<FlatList<GridTile>>(null)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const photoPending = useRef(false)
  const homeFocused = useRef(false)
  const photoLease = useRef<(() => Promise<void>) | null>(null)
  const openingBlank = useRef(false)
  // Pictures wait for the stored style. Until this visit's read confirms it, nothing can open in the wrong
  // version: on a return (say from a change in Grown-ups) the pictures keep their place in the last confirmed
  // style (`shown`) while tiles wait, and a failed check disables them beside Try again.
  const artist = useArtistLevel()
  const style = artist.style
  const shown = artist.layoutStyle
  const favorites = useFavorites()
  const { drawings, failed, loadFailed, unreadableCount, blockedBy, refreshing, reload } = useDrawingLibrary()
  // A photo of a paper drawing is finished work, not something to keep going on.
  const recent = recentWork(drawings, failed, (saved) => continueDrawing(saved.filter((drawing) => !drawing.paperPhoto)))

  useEffect(() => () => { void photoLease.current?.() }, [photoLease])

  useFocusEffect(useCallback(() => {
    homeFocused.current = true
    openingBlank.current = false
    void photoLease.current?.()
    photoLease.current = null
    return () => { homeFocused.current = false }
  }, []))

  // The search field sits above the list, so it is in view however far down the list was. A new query
  // starts its results at the top; coming back from a result keeps the query and the scroll.
  const normalizedQuery = query.trim().toLocaleLowerCase()
  useEffect(() => {
    grid.current?.scrollToOffset({ offset: 0, animated: false })
  }, [normalizedQuery])

  useFocusEffect(useCallback(() => {
    if (lessons !== '1') return
    setSearching(false)
    setQuery('')
    grid.current?.scrollToOffset({ offset: 0, animated: false })
    router.setParams({ lessons: undefined })
  }, [lessons]))

  async function choosePhoto() {
    if (photoPending.current) return
    photoPending.current = true
    try {
      const selection = await pickDrawingPhoto()
      if (!selection) return
      const { photo, release } = selection
      if (!homeFocused.current) {
        await release()
        return
      }
      photoLease.current = release
      router.push({ pathname: '/picture/[id]', params: {
        id: 'my-photo', photo: photo.uri,
        ...(photo.width ? { photoWidth: String(photo.width) } : {}),
        ...(photo.height ? { photoHeight: String(photo.height) } : {}),
      } })
    } catch {
      void photoLease.current?.()
      photoLease.current = null
      Alert.alert('Could not open photo', 'Try choosing your photo again.')
    } finally {
      photoPending.current = false
    }
  }

  function openBlankPage() {
    if (openingBlank.current) return
    openingBlank.current = true
    router.push({ pathname: '/draw/[id]', params: { id: blankPictureId } })
  }

  const pictures = shown ? catalogPictures(shown) : []
  // Hearts follow the subject, so a favorite from either style stays on the shelf. `ids` is empty unless
  // favorites were read (or are being checked again), so a failed read never shows a stale shelf.
  const favoritePictures = shown ? subjectsFor(favorites.ids, shown, resolveSubject) : []
  const featuredPictures = shown ? subjectsFor(featuredSubjectIds, shown, resolveSubject) : []
  const shelfWidth = Math.min(tileWidth, theme.layout.favoriteTileWidth)
  const sectionWidth = contentWidth - theme.space.lg * 2
  const tiles: GridTile[] = !shown ? [] : normalizedQuery
    ? searchSubjects(normalizedQuery, pictures, catalogPictures(shown === 'simple' ? 'detailed' : 'simple'))
      .map((picture) => ({ kind: 'picture', picture }))
    : groupsForPictures(pictures).map((group) => ({ kind: 'group', group }))
  const largeText = fontScale >= theme.layout.stackedHeaderFontScale
  const wordmarkInBar = !rail && !largeText && contentWidth >= theme.layout.threeColumns
  const stylePending = artist.reading.status === 'loading' && !shown
  const styleFailed = artist.reading.status === 'failed' || artist.reading.status === 'retrying'
  const favoritesFailed = favorites.status === 'failed' || favorites.status === 'retrying'

  return (
    <SafeAreaView style={[styles.page, rail && styles.sideBySide]}>
      <HomeBar count={drawings?.length} searching={searching} rail={rail} wordmark={wordmarkInBar} onSearch={() => {
        setSearching(!searching)
        if (searching) setQuery('')
      }} />
      <View style={styles.listFrame}>
        {searching && (
          <TextInput
            accessibilityLabel="Search pictures" placeholder="Search pictures" placeholderTextColor={theme.colors.muted}
            value={query} onChangeText={setQuery} autoFocus style={styles.search} returnKeyType="search"
          />
        )}
        <FlatList
          ref={grid}
          key={columns}
          style={styles.listFrame}
          onLayout={({ nativeEvent }) => setListWidth(Math.round(nativeEvent.layout.width))}
          data={tiles}
          keyExtractor={(item) => item.kind === 'group' ? `group-${item.group.id}` : `picture-${item.picture.id}`}
          numColumns={columns}
          keyboardShouldPersistTaps="handled"
          columnWrapperStyle={styles.row}
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            <View style={styles.header}>
              {!wordmarkInBar && <Wordmark />}
              <Text variant="display" accessibilityRole="header" style={contentWidth < theme.layout.threeColumns && styles.phoneTitle}>What do you want to draw?</Text>
              {!normalizedQuery && (
                <PressTarget
                  accessibilityLabel="Just Draw"
                  accessibilityHint="Opens a blank page to draw right away."
                  onPress={openBlankPage}
                  style={[styles.bigCard, styles.justDraw, largeText && styles.bigCardStacked]}
                >
                  <View style={styles.bigBadge}>
                    <Icon glyph={PencilLineIcon} />
                  </View>
                  <View style={styles.bigCardText}>
                    <Text variant="heading" style={styles.bold}>Just Draw</Text>
                    <Text style={styles.bigCardSubtitle}>Blank page</Text>
                  </View>
                </PressTarget>
              )}
              {/* The side-fit trial (#114) only exists in private dev-kit builds. It is the headline of those builds,
                  so it sits right under Just Draw as its sibling. */}
              {sideFitEnabled && !normalizedQuery && (
                <PressTarget
                  accessibilityLabel="Fish from the side, private trial"
                  accessibilityHint="Trace the fish on paper with the phone standing beside it."
                  onPress={() => router.push('/side-fit')}
                  style={[styles.bigCard, styles.sideFit, largeText && styles.bigCardStacked]}
                >
                  <View style={styles.bigBadge}>
                    <Icon glyph={FishSimpleIcon} />
                  </View>
                  <View style={styles.bigCardText}>
                    <Text variant="heading" style={styles.bold}>Fish from the side</Text>
                    <Text style={styles.bigCardSubtitle}>Trace on paper, phone to the side</Text>
                  </View>
                </PressTarget>
              )}
              {styleFailed && (
                <RetryNotice card message={shown ? 'Pictures could not update.' : 'Pictures could not load.'}
                  retrying={artist.reading.status === 'retrying'} onRetry={artist.retry} />
              )}
              {/* Shown with search results too, so a query never hides the way to fix the hearts. */}
              {favoritesFailed && (
                <RetryNotice message="Favorites could not load." retrying={favorites.status === 'retrying'} onRetry={favorites.retry} />
              )}
              {!normalizedQuery && (
                <>
                  {shown && <PictureShelf title="Try a picture" pictures={featuredPictures} width={shelfWidth}
                    favorites={favorites} opening={artist.opening} />}
                  {stylePending && <PictureShelfPlaceholder title="Try a picture" width={shelfWidth} available={sectionWidth} />}
                  {artist.needsChoice && <ArtistChoice level={shown ?? null} onPick={(value) => void artist.choose(value)} />}
                  <RecentWork state={recent} loadFailed={loadFailed} unreadableCount={unreadableCount} blockedBy={blockedBy}
                    retrying={refreshing} onRetry={reload} width={sectionWidth} />
                  <PictureShelf title="Favorites" pictures={favoritePictures} width={shelfWidth} favorites={favorites} opening={artist.opening} />
                  <LessonShelf width={shelfWidth} />
                  <View style={styles.row}>
                    {makeYourOwn.map(({ id, label, icon, pastel }) => (
                      <PressTarget key={id} style={styles.special} accessibilityLabel={label}
                        onPress={id === 'photo' ? () => void choosePhoto() : () => router.push({
                          // Only a confirmed style is passed; otherwise My words reads it, or asks, itself.
                          pathname: '/my-name', params: style ? { level: style } : {},
                        })}>
                        <View style={[styles.specialBadge, { backgroundColor: pastel }]}><Icon glyph={icon} /></View>
                        <Text style={[styles.bold, styles.center]}>{label}</Text>
                      </PressTarget>
                    ))}
                  </View>
                </>
              )}
            </View>
          }
          ListEmptyComponent={normalizedQuery && shown ? <Text tone="muted">No pictures match.</Text> : null}
          renderItem={({ item }) => item.kind === 'picture' ? (
            <PictureTile picture={item.picture} width={tileWidth} favorites={favorites} opening={artist.opening} />
          ) : (
            <PressTarget
              style={[styles.group, {
                width: tileWidth, minHeight: tileWidth + theme.space.xl,
                backgroundColor: theme.pastels[picturePastel[item.group.id]],
              }]}
              accessibilityLabel={item.group.label}
              onPress={() => router.push({ pathname: '/group/[id]', params: { id: item.group.id } })}
            >
              <PictureArt picture={item.group.cover} />
              <Text variant="heading" style={[styles.bold, styles.center]}>{item.group.label}</Text>
            </PressTarget>
          )}
        />
      </View>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  sideBySide: { flexDirection: 'row' },
  listFrame: { flex: 1 },
  list: { paddingHorizontal: theme.space.lg, paddingBottom: theme.space.xl, gap: theme.space.md },
  header: { gap: theme.space.lg },
  bold: { fontFamily: theme.fontFamily[800] },
  phoneTitle: { maxWidth: theme.layout.homeTitleWidth },
  bigCard: {
    minHeight: theme.target.child, flexDirection: 'row', alignItems: 'center', padding: theme.space.md,
    gap: theme.space.md, borderRadius: theme.radius.tile, ...theme.floatingShadow,
  },
  justDraw: { backgroundColor: theme.colors.coral },
  sideFit: { backgroundColor: theme.pastels.mint },
  bigCardStacked: { flexDirection: 'column', alignItems: 'flex-start' },
  bigBadge: {
    width: theme.target.child, height: theme.target.child, borderRadius: theme.space.lg,
    alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.surface,
  },
  bigCardText: { flex: 1, gap: theme.space.xs },
  bigCardSubtitle: { color: theme.colors.ink },
  search: {
    marginHorizontal: theme.space.lg, marginBottom: theme.space.md, minHeight: theme.target.child, borderRadius: theme.radius.tile, paddingHorizontal: theme.space.lg,
    backgroundColor: theme.colors.surface, color: theme.colors.ink, fontSize: theme.type.body.fontSize,
  },
  row: { flexDirection: 'row', gap: theme.space.md },
  center: { textAlign: 'center' },
  group: {
    borderRadius: theme.radius.tile, paddingHorizontal: theme.space.sm, paddingTop: theme.space.sm,
    paddingBottom: theme.space.md, gap: theme.space.sm, justifyContent: 'space-between',
  },
  special: {
    flex: 1, minHeight: theme.target.child, alignItems: 'center', justifyContent: 'center',
    backgroundColor: theme.colors.surface, borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis,
    borderRadius: theme.radius.tile, padding: theme.space.md, gap: theme.space.sm,
  },
  specialBadge: { width: theme.target.child, height: theme.target.child, alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile },
})
