import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { useCallback, useMemo, useRef, useState } from 'react'
import { AccessibilityInfo, ActivityIndicator, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { blankPictureId } from '../../data/blankPage'
import { readDrawing } from '../../data/drawingLibrary'
import { currentLocalWork } from '../../data/localClearAdmission'
import { libraryClearCount } from '../../data/previousWork'
import { joinReefCrew, readReefCrew, reefCrewId, sameCrewDrawing, visitReefCrew } from '../../data/reefCrew'
import type { ReefCrewMember } from '../../data/reefCrew'
import { changeReefPostcard, keptReef, postcardsLocked, readReefFriend, readReefScene, reefSlotIndexes } from '../../data/reefScene'
import type { ReefSlot, ReefSlots } from '../../data/reefScene'
import { postcardBlocked } from '../../data/paperQuarantine'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import type { Scene } from '../../data/reefSceneRecord'
import { readOfflinePictureLine } from '../../data/usePictureLine'
import { reefCutoutEnabled, reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { CaretLeftIcon, CaretRightIcon, LockIcon, MagnifyingGlassMinusIcon, MagnifyingGlassPlusIcon } from '../../ui/icons'
import { FullScreenPage } from '../../ui/FullScreenPage'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { Tile } from '../../ui/Tile'
import { hasVisibleInk } from './inkCoverage'
import { takeNewCard } from './newCard'
import { offerPaperEntry } from './paperEntry'
import type { PaperGesture } from './paperReviewModel'
import { PostcardArtwork } from './PostcardArtwork'
import { ReefAdultAction } from './ReefAdultAction'
import { PaperHold } from './PaperHold'
import { LivingReef } from './LivingReef'
import { ReefFishPrompt } from './ReefIllustration'
import { hasReefMarks, reefAppearance, reefLayout } from './reefModel'
import type { ReefLook, ReefResident } from './reefResident'
import { takeReefOffer } from './reefVisit'
import type { ReefVisitSource } from './reefVisit'
import { homePlace, places } from './reefWorld'

type DrawingResident = Extract<ReefResident, { kind: 'drawing' }>
type ReefView =
  | { kind: 'loading' }
  | { kind: 'error'; unsent?: boolean }
  | { kind: 'kept'; newer: boolean }
  | {
    kind: 'scene'; expected: Scene; members: ReefCrewMember[]
    drawings: ReadonlyMap<string, DrawingResident>; cards: ReefSlots<ReefPostcard>
    loadingDrawings: boolean; cardEntrance?: string; crewReadFailed?: boolean
  }

const sayPlace = (place: number) => AccessibilityInfo.announceForAccessibility(places[place].name)

export default function ReefScreen() {
  const { offer } = useLocalSearchParams<{ offer?: string }>()
  const navigation = useNavigation()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const layout = reefLayout(window.width - insets.left - insets.right, window.height - insets.top - insets.bottom, window.fontScale)
  const [view, setView] = useState<ReefView>({ kind: 'loading' })
  const [refresh, setRefresh] = useState<{ retrySource?: ReefVisitSource }>({})
  const lastRefresh = useRef(refresh)
  const [unopened, setUnopened] = useState<ReadonlySet<string>>(() => new Set())
  const [postcardProblem, setPostcardProblem] = useState(false)
  const [postcardBusy, setPostcardBusy] = useState(false)
  const [look, setLook] = useState<ReefLook>({ place: homePlace, left: homePlace - 1, right: homePlace + 1, far: false })
  const [go, setGo] = useState<{ direction: 1 | -1 }>()
  const [zoom, setZoom] = useState<{ far: boolean }>()
  const unsent = useRef<ReefVisitSource | undefined>(undefined)
  const cancelled = useRef(false)

  const leave = () => {
    cancelled.current = true
    unsent.current = undefined
    if (router.canGoBack()) router.back()
    else router.replace('/drawings')
  }

  useFocusEffect(useCallback(() => {
    let active = true
    cancelled.current = false
    const retrySource = lastRefresh.current === refresh ? undefined : refresh.retrySource
    lastRefresh.current = refresh
    const incoming = takeReefOffer(offer) ?? retrySource
    const clearCount = libraryClearCount()
    const local = currentLocalWork()
    const isFocused = () => active && !cancelled.current && navigation.isFocused()
    const isCurrent = () => isFocused() && local() && clearCount === libraryClearCount()
    setView({ kind: 'loading' })
    setUnopened(new Set())
    setGo(undefined)
    setZoom(undefined)

    function updateScene(update: (scene: Extract<ReefView, { kind: 'scene' }>) => ReefView) {
      if (isCurrent()) setView((scene) => scene.kind === 'scene' ? update(scene) : scene)
    }

    async function load() {
      let entrance: ReefVisitSource | undefined
      if (incoming && incoming.clearCount === clearCount) {
        const saved = await joinReefCrew(incoming, (drawing) => hasReefMarks(drawing, hasVisibleInk), isCurrent)
          .catch(() => ({ kind: 'unavailable' } as const))
        if (!isCurrent()) return
        if (saved.kind === 'unavailable') {
          // I2: only Send again can retry a failed join.
          unsent.current = incoming
          setView({ kind: 'error', unsent: true })
          return
        }
        unsent.current = undefined
        if (saved.kind === 'joined') entrance = incoming
      }

      const found = await readReefScene()
      if (!isCurrent()) return
      const crew = await readReefCrew(found).catch(() => undefined)
      const members = crew?.members ?? []
      if (!isCurrent()) return
      if (found.unreadable && !members.length) {
        setView(keptReef(found) ? { kind: 'kept', newer: Boolean(found.newer) } : { kind: 'error' })
        return
      }

      // With paper off or quarantined, PostcardArtwork shows a placeholder with the same removal control.
      const cards = found.paper?.postcards ?? [null, null]
      const cardEntrance = takeNewCard()
      setView({ kind: 'scene', expected: found, members, cards, cardEntrance, drawings: new Map(), loadingDrawings: true, crewReadFailed: !crew })

      const appearances: Promise<void>[] = []
      const drawingReads = visitReefCrew(members, isCurrent, (member, drawing) => {
        const appearance = reefAppearance(drawing, hasVisibleInk, readOfflinePictureLine).then((appearance) => {
          if (!appearance) return
          const id = reefCrewId(member)
          const resident = { kind: 'drawing', id, appearance, entrance: Boolean(entrance && sameCrewDrawing(member, entrance)) } as const
          updateScene((scene) => ({ ...scene, drawings: new Map(scene.drawings).set(id, resident) }))
        }).catch(() => undefined)
        appearances.push(appearance)
      })
      const attached = reefSlotIndexes.map(async (slot) => {
        const friend = found.slots[slot]
        const card = friend?.postcard
        if (!card || friend.recoveryKey || friend.removing) return
        const drawing = await readReefFriend(friend, readDrawing).catch(() => null)
        if (!drawing || drawing === 'ambiguous') return
        updateScene((scene) => {
          const cards: [ReefPostcard | null, ReefPostcard | null] = [...scene.cards]
          cards[slot] = card
          return { ...scene, cards }
        })
      })
      await drawingReads
      await Promise.all([...attached, ...appearances])
      updateScene((scene) => ({ ...scene, loadingDrawings: false }))
    }

    void load().catch(() => { if (isCurrent()) setView({ kind: 'error' }) }).finally(() => {
      if (isFocused() && !isCurrent()) {
        setView({ kind: 'scene', expected: { slots: [null, null] }, members: [], drawings: new Map(), cards: [null, null], loadingDrawings: false })
      }
    })
    return () => { active = false; unsent.current = undefined }
  }, [refresh, navigation, offer]))

  function openPaper(gesture: PaperGesture) {
    const entry = offerPaperEntry(gesture)
    if (entry) router.push({ pathname: '/reef-paper', params: { entry } })
  }

  const cutoutFailed = useCallback((id: string) => setUnopened((last) => new Set(last).add(id)), [])
  const residents = useMemo(() => {
    if (view.kind !== 'scene') return []
    const drawings = view.members.flatMap((member) => view.drawings.get(reefCrewId(member)) ?? [])
    const cutouts = view.cards.flatMap((card): ReefResident[] =>
      card?.kind === 'cutout' && reefCutoutEnabled && !postcardBlocked(card, reefPaperEnabled) && !unopened.has(card.id)
        ? [{ kind: 'cutout', id: card.id, card, entrance: view.cardEntrance === card.id }] : [])
    return [...drawings, ...cutouts]
  }, [unopened, view])
  const retry = () => setRefresh({})
  const sendAgain = () => {
    if (!unsent.current) return
    const retrySource = unsent.current
    unsent.current = undefined
    setRefresh({ retrySource })
  }
  async function removePostcard(expected: Scene, slot: ReefSlot, id: string, current: () => boolean) {
    setPostcardBusy(true)
    // The postcard goes to Recently Deleted. Nothing is deleted here (#248).
    const removed = await changeReefPostcard(expected, slot, { kind: 'remove', id }, current).catch(() => false)
    setPostcardBusy(false)
    if (!navigation.isFocused()) return
    setPostcardProblem(!removed)
    retry()
  }

  if (view.kind === 'scene') {
    const hasDrawing = view.drawings.size > 0 || view.cards.some(Boolean)
    const locked = postcardsLocked(view.expected)
    return (
      <View style={styles.world}>
        <View style={styles.sea} accessible={!hasDrawing && !view.loadingDrawings}
          accessibilityLabel={!hasDrawing && !view.loadingDrawings ? 'A turtle in the reef' : undefined}>
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
            <LivingReef width={window.width} height={window.height} side={layout.roamSide} residents={residents} crowd={view.members.length + reefSlotIndexes.length}
              onCutoutFailed={cutoutFailed} go={go} zoom={zoom} onLook={setLook} onGo={sayPlace} />
          </View>
          {view.drawings.size > 0 && <View pointerEvents="none" style={StyleSheet.absoluteFill} accessible accessibilityRole="image"
            accessibilityLabel={view.drawings.size === 1 ? 'Your drawing swims in the reef' : `${view.drawings.size} drawings swim in the reef`} />}
          {reefSlotIndexes.map((slot) => {
            const card = view.cards[slot]
            const swims = card && residents.some((resident) => resident.id === card.id)
            return (
              <View key={slot} pointerEvents="box-none" style={styles.slot}>
                {swims ? <View pointerEvents="none" style={styles.swimmer} accessible accessibilityRole="image" accessibilityLabel="Paper drawing cutout" />
                  : card && <PostcardArtwork card={card} side={Math.min(layout.friendSide, layout.roamSide * 1.4)} />}
              </View>
            )
          })}
        </View>
        <View pointerEvents="box-none" style={[styles.over, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: insets.bottom + theme.space.sm }]}>
          <PageHeader title={places[look.place].name} floating stacked={layout.stackedHeader} onBack={leave} trailing={(
            <CanvasButton glyph={look.far ? MagnifyingGlassPlusIcon : MagnifyingGlassMinusIcon} label={look.far ? 'Come closer' : 'See more of the sea'}
              onPress={() => setZoom({ far: !look.far })} style={!layout.stackedHeader && styles.glass} />
          )} />
          <View pointerEvents="box-none" style={styles.arrows}>
            {look.left >= 0 ? <CanvasButton glyph={CaretLeftIcon} label="Swim left" accessibilityHint={places[look.left].name} onPress={() => setGo({ direction: -1 })} /> : <View />}
            {look.right >= 0 && <CanvasButton glyph={CaretRightIcon} label="Swim right" accessibilityHint={places[look.right].name} onPress={() => setGo({ direction: 1 })} />}
          </View>
          <ScrollView pointerEvents="box-none" style={[styles.panel, { maxHeight: window.height * 0.45, width: Math.min(440, layout.contentWidth) }]} contentContainerStyle={styles.panelContent}>
            {view.crewReadFailed && <Text accessibilityLiveRegion="polite" style={styles.note}>The drawings couldn’t open.</Text>}
            {postcardProblem && <Text accessibilityLiveRegion="polite" style={styles.note}>The reef changed or couldn’t save. Try again.</Text>}
            {hasDrawing ? <Button label="Draw a friend" onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: blankPictureId } })} />
              : !view.loadingDrawings && <Tile label="Draw a fish" image={<ReefFishPrompt />} pastel="butter"
                onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } })} />}
            <Button label="Who’s swimming?" variant="secondary" onPress={() => router.push('/reef-crew')} />
            {locked && <Text accessibilityLiveRegion="polite" style={styles.note}>
              Some reef files can’t be read by this version of TraceBuddy. Clear all local work in Grown-ups removes them.
            </Text>}
            {view.expected.unreadable && !locked && <Text accessibilityLiveRegion="polite" style={styles.note}>The paper drawings couldn’t open.</Text>}
            {!locked && !view.expected.unreadable && reefSlotIndexes.map((slot) => {
              const card = view.cards[slot]
              return card && <ReefAdultAction key={card.id} disabled={postcardBusy}
                label={slot === 0 ? 'Remove the first postcard' : 'Remove the second postcard'}
                detail={view.expected.paper?.postcards[slot] ? 'This postcard will go to Recently Deleted.' : 'This postcard will go to Recently Deleted. Your drawing stays in My drawings.'}
                onConfirm={(current) => void removePostcard(view.expected, slot, card.id, current)} />
            })}
            {reefPaperEnabled && <PaperHold label="Add a paper drawing" glyph={LockIcon} onGesture={openPaper} />}
          </ScrollView>
        </View>
      </View>
    )
  }

  return (
    <FullScreenPage>
      <ScrollView contentContainerStyle={styles.scroll}>
        <PageHeader title="The reef" stacked={layout.stackedHeader} onBack={leave} />
        <View style={[styles.content, { width: layout.contentWidth }]}>
          {view.kind === 'loading' ? (
            <View style={styles.state} accessibilityRole="progressbar" accessibilityLabel="Opening the reef">
              <ActivityIndicator color={theme.colors.ink} />
              <Text tone="muted">Opening the reef…</Text>
            </View>
          ) : view.kind === 'kept' ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>
                {view.newer ? 'The reef is from a newer TraceBuddy' : 'The reef record can’t be read'}
              </Text>
              <Text tone="muted" style={styles.center}>This version of TraceBuddy keeps it as it is. Clear all local work in Grown-ups removes it.</Text>
              <Button label="Who’s swimming?" variant="secondary" onPress={() => router.push('/reef-crew')} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : view.unsent ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>Your fish couldn’t join the reef</Text>
              <Text tone="muted" style={styles.center}>Your drawing is safe in My drawings.</Text>
              <Button label="Send again" onPress={sendAgain} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>The reef couldn’t open</Text>
              <Button label="Try again" onPress={retry} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          )}
        </View>
      </ScrollView>
    </FullScreenPage>
  )
}

const styles = StyleSheet.create({
  world: { flex: 1, backgroundColor: theme.pastels.sky },
  sea: { ...StyleSheet.absoluteFill, flexDirection: 'row', alignItems: 'center', overflow: 'hidden' },
  over: { flex: 1 },
  glass: { marginLeft: 'auto' },
  arrows: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: theme.space.sm },
  panel: { flexGrow: 0, alignSelf: 'center' },
  panelContent: { gap: theme.space.sm, alignItems: 'center', pointerEvents: 'box-none' },
  note: {
    textAlign: 'center', paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm,
    borderRadius: theme.radius.tile, overflow: 'hidden', backgroundColor: theme.colors.surface,
  },
  scroll: { flexGrow: 1, paddingBottom: theme.space.lg, gap: theme.space.sm },
  content: { alignSelf: 'center', gap: theme.space.md },
  slot: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'center' },
  swimmer: { width: '80%', height: '70%' },
  state: { gap: theme.space.md, alignItems: 'center', padding: theme.space.lg },
  center: { textAlign: 'center' },
})
