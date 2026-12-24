import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AccessibilityInfo, ActivityIndicator, AppState, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { blankPictureId } from '../../data/blankPage'
import { readDrawing } from '../../data/drawingLibrary'
import { isRecordReadError, libraryClearCount } from '../../data/previousWork'
import { changeReefPostcard, keptReef, matchesReefSource, postcardsLocked, readReefFriend, readReefScene, reefSlotIndexes, reefSource, reefWritesLocked, sameReefFriend, sameReefPaper, sameReefSlots, saveHeldReefNotices, saveReefNotices, saveReefSlot, slotPostcard } from '../../data/reefScene'
import type { ReefFriend, ReefSlot, ReefSlots } from '../../data/reefScene'
import { postcardBlocked } from '../../data/paperQuarantine'
import { isReefRecordRefused } from '../../data/reefPostcardRecord'
import type { ReefPaper, ReefPostcard } from '../../data/reefPostcardRecord'
import type { Scene } from '../../data/reefSceneRecord'
import { sameSnapshot } from '../../data/reefSnapshot'
import { readOfflinePictureLine } from '../../data/usePictureLine'
import { reefCutoutEnabled, reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { CanvasButton } from '../../ui/CanvasButton'
import { CaretLeftIcon, CaretRightIcon, LockIcon } from '../../ui/icons'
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
import { ReefFishPrompt, ReefRipple } from './ReefIllustration'
import { appearanceForSnapshot, prepareReefAppearance, reefLayout } from './reefModel'
import type { PreparedReefAppearance, ReefAppearance } from './reefModel'
import type { ReefResident } from './reefResident'
import { takeReefOffer } from './reefVisit'
import type { ReefVisitSource } from './reefVisit'
import { homePlace, places } from './reefWorld'

type Proposal = {
  source: ReefVisitSource; appearance: ReefAppearance; expected: ReefSlots
  paper?: ReefPaper
  action: { kind: 'send' | 'update'; slot: ReefSlot } | { kind: 'swap' }
}
type ReefView =
  | { kind: 'loading' }
  // `unsent`: a send or swap that couldn't be saved (#248, I2). Nothing replays it: the child can choose Send again.
  | { kind: 'error'; unsent?: boolean }
  // A scene this build never replaces (#248): from a newer TraceBuddy, or damaged. Trying again can't change it.
  | { kind: 'kept'; newer: boolean }
  | {
    kind: 'scene'; drawings: ReefSlots<ReefAppearance>; occupied: readonly [boolean, boolean]
    deleted?: boolean; edited?: boolean; updateFailed?: boolean; offerChanged?: boolean; tooLarge?: boolean
    entrance?: ReefSlot; proposal?: Proposal; cards?: ReefSlots<ReefPostcard>; expected?: Scene
    // No postcard change can be saved (I3): a scene file without a pointer this build can't read.
    locked?: boolean
    // No send, swap, update or Keep can be saved either (round 10): the scene has paper, so it saves through that file.
    writesLocked?: boolean
    // A send or swap the lock stopped before anything was tried. The drawing stays in My drawings.
    blocked?: boolean
  }
type Approval = { proposal: Proposal; slot: ReefSlot; adult?: () => boolean }

const swapLabels = ['Swap the swimmer', 'Swap the rock friend'] as const
// Same words as the swap buttons, so VoiceOver users can match them.
const artworkLabels = ['The swimmer, your drawing', 'The rock friend, your drawing'] as const
const emptyScene = { kind: 'scene', drawings: [null, null], occupied: [false, false] } as const
const updateQuestion = 'Your drawing changed. Update your fish?'

const sayPlace = (place: number) => AccessibilityInfo.announceForAccessibility(places[place].name)

function appearanceOf(drawing: Parameters<typeof prepareReefAppearance>[0]) {
  return prepareReefAppearance(drawing, hasVisibleInk, readOfflinePictureLine)
}

async function readFriend(source: ReefFriend | null, isCurrent: () => boolean) {
  if (!source || source.recoveryKey || !isCurrent()) return { drawing: null, unknown: false }
  try {
    const drawing = await readReefFriend(source, readDrawing)
    return drawing === 'ambiguous' ? { drawing: null, unknown: true } : { drawing, unknown: false }
  } catch (error) {
    if (!isRecordReadError(error)) throw error
    return { drawing: null, unknown: true }
  }
}

export default function ReefScreen() {
  const { offer } = useLocalSearchParams<{ offer?: string }>()
  const navigation = useNavigation()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const layout = reefLayout(window.width - insets.left - insets.right, window.height - insets.top - insets.bottom, window.fontScale)
  const [view, setView] = useState<ReefView>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  /** Cutouts that couldn't open in this view. */
  const [unopened, setUnopened] = useState<{ view: ReefView; ids: readonly string[] }>()
  if (unopened && unopened.view !== view) setUnopened(undefined)
  const pendingApproval = useRef<{ attempt: number; approval: Approval } | undefined>(undefined)
  const [postcardProblem, setPostcardProblem] = useState(false)
  const [postcardBusy, setPostcardBusy] = useState(false)
  const [greet, setGreet] = useState(false)
  /** Which part of the sea the window is in, and the last arrow pressed. */
  const [place, setPlace] = useState(homePlace)
  const [go, setGo] = useState<{ direction: 1 | -1 }>()
  const request = useRef<{ offer: string; source: ReefVisitSource } | undefined>(undefined)
  // A send that couldn't be saved (#248, I2). Try again only reads; the child's Send again brings it back. It is kept until a
  // send saves (round 10), so nothing but a successful write or leaving the reef lets it go.
  const unsent = useRef<{ offer: string; source: ReefVisitSource } | undefined>(undefined)
  // Kids double-tap (#248, round 10): each action button acts once per view. The guard opens again when the reef shows its
  // next view, so a second tap before that does nothing.
  const acted = useRef<ReefView | undefined>(undefined)
  const [actedOn, setActedOn] = useState<ReefView>()
  const announcedUpdate = useRef<string | undefined>(undefined)

  const cancelled = useRef(false)
  const foreground = useRef(0)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') foreground.current += 1
    })
    return () => subscription.remove()
  }, [])

  const leave = () => {
    cancelled.current = true
    pendingApproval.current = undefined
    request.current = undefined
    if (router.canGoBack()) router.back()
    else router.replace('/drawings')
  }

  useFocusEffect(useCallback(() => {
    cancelled.current = false
    const source = takeReefOffer(offer)
    request.current = offer && source ? { offer, source } : undefined
    unsent.current = undefined
    return () => { request.current = undefined; unsent.current = undefined; pendingApproval.current = undefined }
  }, [offer]))

  useFocusEffect(useCallback(() => {
    let active = true
    const incoming = request.current?.offer === offer ? request.current : undefined
    const clearCount = libraryClearCount()
    const approval = pendingApproval.current?.attempt === attempt ? pendingApproval.current.approval : undefined
    pendingApproval.current = undefined
    const isFocused = () => active && !cancelled.current && navigation.isFocused()
    const isCurrent = () => isFocused() && clearCount === libraryClearCount()
    setView({ kind: 'loading' })
    setGreet(false)
    setGo(undefined)

    // Invariant I2 (#248): a failure never leaves a write waiting for Try again, which only reads. A send whose save failed is
    // set aside for the child's own Send again; one that failed before saving (the reef couldn't be read) is dropped. The
    // drawing stays in My drawings either way.
    function failed(save = false) {
      unsent.current = save ? request.current ?? incoming : undefined
      request.current = undefined
      setView({ kind: 'error', unsent: Boolean(unsent.current) })
    }

    function mayShowScene() {
      if (!isFocused()) return false
      if (isCurrent()) return true
      request.current = undefined
      setView(emptyScene)
      return false
    }

    async function load() {
      const found = await readReefScene()
      const { slots: stored, paper, unreadable, damagedRecovery } = found
      if (!mayShowScene()) return
      if (unreadable) {
        if (keptReef(found)) {
          request.current = undefined
          return setView({ kind: 'kept', newer: Boolean(found.newer) })
        }
        return failed()
      }
      const [first, second] = await Promise.all([readFriend(stored[0], isCurrent), readFriend(stored[1], isCurrent)])
      if (!mayShowScene()) return
      const friends = [first, second] as const
      const hydrated: [ReefFriend | null, ReefFriend | null] = [...stored]
      // Postcards keep their places and removal with paper off or quarantined; PostcardArtwork then shows a placeholder (#248).
      const cards: [ReefPostcard | null, ReefPostcard | null] = paper ? [...paper.postcards] : [null, null]
      const drawings: [ReefAppearance | null, ReefAppearance | null] = [null, null]
      const occupied: [boolean, boolean] = [Boolean(paper?.postcards[0]), Boolean(paper?.postcards[1])]
      let deleted = false
      let edited = false
      // What this visit notes, per place. A visit never writes the scene (#248): saveReefNotices holds them for this run.
      const notices: [string | undefined, string | undefined] = [undefined, undefined]
      const noticed = (slots: ReefSlots): ReefSlots => [
        slots[0] && notices[0] !== undefined ? { ...slots[0], noticed: notices[0] } : slots[0],
        slots[1] && notices[1] !== undefined ? { ...slots[1], noticed: notices[1] } : slots[1],
      ]
      let edit: { source: ReefVisitSource; prepared: PreparedReefAppearance } | undefined

      for (const slot of reefSlotIndexes) {
        const friend = stored[slot]
        if (!friend) continue
        if (friend.removing) {
          occupied[slot] = true
          continue
        }
        // A hidden friend whose Recently Deleted copy can't be read keeps its place, hidden, with nothing noted (#248).
        if (friend.recoveryKey && damagedRecovery?.includes(friend.recoveryKey)) {
          occupied[slot] = true
          continue
        }
        const { drawing, unknown } = friends[slot]
        occupied[slot] = Boolean(drawing) || unknown
        // A postcard whose drawing is gone or hidden keeps its place until a grown-up removes it (#248, invariant B): the place
        // isn't free for a send, and nothing is noted.
        if (!occupied[slot] && friend.postcard) {
          occupied[slot] = true
          continue
        }
        if (!occupied[slot]) {
          if (friend.noticed !== 'deleted') {
            hydrated[slot] = { ...friend, noticed: 'deleted' }
            notices[slot] = 'deleted'
            deleted = true
          }
          continue
        }

        const revision = drawing && reefSource(drawing, friend.sessionId)
        const unchanged = revision && matchesReefSource(friend, revision)
        const kept = friend.snapshot
        if (kept) drawings[slot] = await appearanceForSnapshot(kept, readOfflinePictureLine, drawing?.source.drawingId)
        // Records from before #261 left out the picture when its outline was hidden, so Fill's colors would be loose patches. The
        // marks the child sent get their picture back, whatever the drawing has had added since.
        const lostPicture = kept && !kept.guideRef && !kept.guideSvg && kept.document.strokes.some(({ kind }) => kind === 'fill')
        if (drawing && (kept ? lostPicture : unchanged)) {
          const prepared = await appearanceOf(kept ? { ...drawing, ...kept.document } : drawing)
          if (prepared.kind === 'ready' && (!kept || prepared.appearance.guideSvg)) {
            drawings[slot] = { ...prepared.appearance, needsPreview: false }
            hydrated[slot] = { ...friend, snapshot: prepared.snapshot }
          }
        }
        if (friend.postcard && drawing) cards[slot] = friend.postcard
        if (friend.postcard || !drawing || unchanged || !revision || friend.noticed === revision.revision || incoming || approval || edit) continue
        const prepared = await appearanceOf(drawing)
        const displayed = drawings[slot]
        if (prepared.kind === 'ready' && displayed && sameSnapshot(displayed, prepared.appearance)) continue
        if (prepared.kind === 'ready') edit = { source: { ...reefSource(drawing), clearCount }, prepared }
        else edited = true
        hydrated[slot] = { ...hydrated[slot]!, noticed: revision.revision }
        notices[slot] = revision.revision
      }

      if (!mayShowScene()) return
      let expected = stored
      if (notices.some((notice) => notice !== undefined)) {
        // If the reef changed meanwhile, keep it usable and try the notice on the next visit.
        const held = await saveReefNotices(stored, noticed(stored), isCurrent).catch(() => false)
        if (!mayShowScene()) return
        if (held) expected = noticed(stored)
        else { deleted = false; edited = false; edit = undefined }
      }
      const locked = postcardsLocked(found)
      const writesLocked = reefWritesLocked(found)
      const newCard = takeNewCard()
      const entrance = reefSlotIndexes.find((slot) => newCard !== undefined && cards[slot]?.id === newCard)
      const scene = { kind: 'scene', drawings, cards, occupied, entrance, deleted, edited, locked, writesLocked, expected: { slots: expected, paper } } as const
      const source = incoming?.source ?? approval?.proposal.source ?? edit?.source
      if (!source || source.clearCount !== clearCount) return setView(scene)
      // I3 (round 10): a locked reef takes no send, swap or update. Nothing is tried, so there is no failure to send again; the
      // guidance shows up front, and the drawing stays in My drawings.
      if (writesLocked) {
        request.current = undefined
        unsent.current = undefined
        return setView({ ...scene, blocked: Boolean(incoming || approval) })
      }

      const offerIsCurrent = () => isCurrent() && (!incoming || request.current === incoming)
      const drawing = await readDrawing(source.sessionId).catch((error: unknown) => {
        if (!isRecordReadError(error)) throw error
        return null
      })
      if (!mayShowScene() || !offerIsCurrent()) return
      if (!drawing || !matchesReefSource(source, reefSource(drawing))) {
        request.current = undefined
        return setView({ ...scene, offerChanged: true })
      }

      const existing = reefSlotIndexes.find((slot) => {
        const friend = expected[slot]
        return friend && !friend.recoveryKey && sameReefFriend(friend, drawing)
      })
      const friend = existing === undefined ? null : expected[existing]
      if (friend && matchesReefSource(friend, reefSource(drawing, friend.sessionId))) {
        request.current = undefined
        return setView(scene)
      }
      const prepared = edit?.prepared ?? await appearanceOf(drawing)
      if (!mayShowScene() || !offerIsCurrent()) return
      if (prepared.kind !== 'ready') {
        request.current = undefined
        if (prepared.kind === 'too-large') return setView({ ...scene, tooLarge: true })
        return setView({ ...scene, edited: existing !== undefined, offerChanged: existing === undefined })
      }

      const { appearance, snapshot } = prepared
      const displayed = existing === undefined ? null : drawings[existing]
      if (displayed && sameSnapshot(displayed, appearance)) {
        request.current = undefined
        return setView(scene)
      }

      const openSlot = reefSlotIndexes.find((slot) => !occupied[slot])
      const action: Proposal['action'] = existing !== undefined ? { kind: 'update', slot: existing }
        : openSlot === undefined ? { kind: 'swap' } : { kind: 'send', slot: openSlot }
      if (action.kind === 'update' && friend) {
        const revision = reefSource(drawing, friend.sessionId).revision
        if (expected[action.slot]?.noticed !== revision) {
          hydrated[action.slot] = { ...hydrated[action.slot]!, noticed: revision }
          notices[action.slot] = revision
          const held = await saveReefNotices(expected, noticed(stored), offerIsCurrent).catch(() => false)
          if (!mayShowScene() || !offerIsCurrent()) return
          if (held) expected = noticed(stored)
        }
      }
      const proposal = { source, appearance, expected, paper, action }
      const consent = approval && approval.proposal.action.kind === action.kind
        && sameReefSlots(approval.proposal.expected, expected)
        && sameReefPaper(approval.proposal.paper, paper)
        // Replacing any postcard needs the grown-up's approval (#248, invariant B). An update keeps its drawing's own postcard.
        && (action.kind === 'update' || !slotPostcard({ slots: expected, paper }, approval.slot) || approval.adult?.())
        && JSON.stringify(approval.proposal.appearance) === JSON.stringify(appearance)
        && (action.kind === 'swap' || approval.slot === action.slot)
      const target = consent ? approval.slot : action.kind === 'send' && !appearance.needsPreview && !approval ? action.slot : undefined
      if (target === undefined) return setView({ ...scene, proposal })

      const adult = approval?.adult
      let refused = false
      const saved = await saveReefSlot(target, expected, drawing, snapshot, () => offerIsCurrent() && (!adult || adult()),
        hydrated, paper, Boolean(adult)).catch((error: unknown) => {
        refused = isReefRecordRefused(error)
        return false
      })
      if (!mayShowScene() || !offerIsCurrent()) return
      // A record that wouldn't read back is refused before anything is written (#248, round 12). Sending again would build
      // the same record, so the reef says so, as it does beside a locked file, and the drawing stays in My drawings.
      if (refused) {
        request.current = undefined
        unsent.current = undefined
        return setView({ ...scene, blocked: true })
      }
      if (!saved) {
        if (action.kind === 'update') setView({ ...scene, updateFailed: true, proposal })
        else failed(true)
        return
      }
      request.current = undefined
      unsent.current = undefined
      drawings[target] = appearance
      occupied[target] = true
      // Read back what was saved, so a postcard removal right after this send expects the current scene (#252), and the
      // place shows what it now holds: an update keeps its drawing's own postcard (#248).
      const after = await readReefScene()
      if (!mayShowScene()) return
      cards[target] = after.unreadable ? null : after.slots[target]?.postcard ?? null
      setView({ ...scene, expected: after.unreadable ? undefined : after, entrance: action.kind === 'update' ? undefined : target })
    }

    void load().catch(() => { if (mayShowScene()) failed() })
    return () => { active = false }
  }, [attempt, navigation, offer]))

  // The private paper trial (#128): only a grown-up's hold opens it, once.
  function openPaper(gesture: PaperGesture) {
    const entry = offerPaperEntry(gesture)
    if (entry) router.push({ pathname: '/reef-paper', params: { entry } })
  }

  const hasDrawing = view.kind === 'scene' && (view.drawings.some(Boolean) || view.cards?.some(Boolean))
  const proposal = view.kind === 'scene' ? view.proposal : undefined
  useEffect(() => {
    if (proposal?.action.kind !== 'update' || cancelled.current || !navigation.isFocused()) return
    const key = JSON.stringify([proposal.source.sessionId, proposal.source.revision])
    if (announcedUpdate.current === key) return
    announcedUpdate.current = key
    AccessibilityInfo.announceForAccessibility(updateQuestion)
  }, [navigation, proposal])

  const full = view.kind === 'scene' && view.occupied.every(Boolean)
  // Screen drawings and approved cutouts swim. A still postcard is a page, so it stays where it is.
  const residents = useMemo(() => view.kind !== 'scene' ? [] : reefSlotIndexes.flatMap((slot): ReefResident[] => {
    const card = view.cards?.[slot]
    if (card && unopened?.view === view && unopened.ids.includes(card.id)) return []
    const appearance = view.drawings[slot]
    const entrance = view.entrance === slot
    if (card) return card.kind === 'cutout' && reefCutoutEnabled && !postcardBlocked(card, reefPaperEnabled) ? [{ kind: 'cutout', id: card.id, slot, card, entrance }] : []
    return appearance ? [{ kind: 'drawing', id: view.expected?.slots[slot]?.sessionId ?? `place-${slot}`, slot, appearance, entrance }] : []
  }), [unopened, view])
  const cutoutFailed = useCallback((id: string) => setUnopened((last) => ({ view, ids: [...last?.view === view ? last.ids : [], id] })), [view])
  const proposed = useMemo((): ReefResident[] => proposal ? [{ kind: 'drawing', id: proposal.source.sessionId, slot: 0, appearance: proposal.appearance, entrance: false }] : [], [proposal])
  const retry = () => setAttempt(attempt + 1)
  const acting = actedOn === view
  const once = (run: () => void) => {
    if (acted.current === view) return
    acted.current = view
    setActedOn(view)
    run()
  }
  // Try again only reads the reef again (I2): nothing that failed is saved by it.
  const readAgain = () => {
    request.current = undefined
    unsent.current = undefined
    retry()
  }
  // The child's own choice to send the drawing that couldn't join. It stays set aside until the send saves (round 10).
  const sendAgain = () => {
    request.current = unsent.current
    retry()
  }
  const approve = (proposal: Proposal, slot: ReefSlot, adult?: () => boolean) => {
    if (adult && !adult()) return
    const clearAtApproval = libraryClearCount()
    const foregroundAtApproval = foreground.current
    const adultIsCurrent = adult && (() => navigation.isFocused() && !cancelled.current && AppState.currentState === 'active'
      && foreground.current === foregroundAtApproval && libraryClearCount() === clearAtApproval)
    pendingApproval.current = { attempt: attempt + 1, approval: { proposal, slot, adult: adultIsCurrent } }
    retry()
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
  const drawFriend = () => router.replace({ pathname: '/draw/[id]', params: { id: blankPictureId } })

  /** The sea and who is in it. `side`: how big a drawing is, and a still postcard. */
  const sea = (scene: Extract<ReefView, { kind: 'scene' }>, width: number, height: number, side: number, friendSide: number, onPage: boolean) => (
    <>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
        <LivingReef width={width} height={height} side={side} residents={residents} onCutoutFailed={cutoutFailed} onPage={onPage} go={go} onPlace={setPlace} onGo={sayPlace}
          greet={greet && !proposal ? reefSlotIndexes.find((slot) => !scene.occupied[slot]) : undefined} />
      </View>
      {hasDrawing && reefSlotIndexes.map((slot) => {
        const card = scene.cards?.[slot]
        const swims = residents.some((resident) => resident.slot === slot)
        return (
          <View key={slot} pointerEvents="box-none" style={styles.slot}>
            {swims ? (
              <View pointerEvents="none" style={styles.swimmer} accessible accessibilityRole="image"
                accessibilityLabel={card ? 'Paper drawing cutout' : artworkLabels[slot]} />
            ) : card ? <PostcardArtwork card={card} side={friendSide} /> : !proposal && (
              <Pressable accessibilityRole="button" accessibilityLabel="Tap the ripple"
                accessibilityHint="Shows the Draw a friend button" accessibilityState={{ expanded: greet }}
                style={styles.ripple} onPress={() => setGreet(true)}>
                <ReefRipple />
              </Pressable>
            )}
          </View>
        )
      })}
    </>
  )

  // The reef fills the screen, and everything else floats over it. A question about a drawing is a page of its own, below.
  if (view.kind === 'scene' && !proposal) {
    const room = { top: insets.top, bottom: insets.bottom + theme.space.sm, left: insets.left, right: insets.right }
    return (
      <View style={styles.world}>
        <View style={styles.sea} accessible={!hasDrawing} accessibilityLabel={hasDrawing ? undefined : 'A turtle in the reef'}>
          {sea(view, window.width, window.height, layout.roamSide, Math.min(layout.friendSide, layout.roamSide * 1.4), false)}
        </View>
        <View pointerEvents="box-none" style={[styles.over, { paddingTop: room.top, paddingLeft: room.left, paddingRight: room.right, paddingBottom: room.bottom }]}>
          <PageHeader title={places[place].name} floating stacked={layout.stackedHeader} onBack={leave} />
          <View pointerEvents="box-none" style={styles.arrows}>
            {place > 0 ? <CanvasButton glyph={CaretLeftIcon} label="Swim left" accessibilityHint={places[place - 1].name} onPress={() => setGo({ direction: -1 })} /> : <View />}
            {place < places.length - 1 && <CanvasButton glyph={CaretRightIcon} label="Swim right" accessibilityHint={places[place + 1].name} onPress={() => setGo({ direction: 1 })} />}
          </View>
          <ScrollView pointerEvents="box-none" style={[styles.panel, { maxHeight: window.height * 0.45, width: Math.min(440, layout.contentWidth) }]} contentContainerStyle={styles.panelContent}>
            {view.deleted && <Text accessibilityLiveRegion="polite" style={styles.note}>Your fish swam away.</Text>}
            {view.edited && <Text accessibilityLiveRegion="polite" style={styles.note}>Your drawing changed. Your fish kept its old look.</Text>}
            {view.updateFailed && <Text accessibilityLiveRegion="polite" style={styles.note}>Your fish couldn’t change. Its old look is safe.</Text>}
            {view.tooLarge && <Text accessibilityLiveRegion="polite" style={styles.note}>This drawing is too big to join the reef.</Text>}
            {view.offerChanged && <Text accessibilityLiveRegion="polite" style={styles.note}>This drawing couldn’t join the reef.</Text>}
            {postcardProblem && <Text accessibilityLiveRegion="polite" style={styles.note}>The reef changed or couldn’t save. Try again.</Text>}
            {!hasDrawing && !full ? (
              <Tile label="Draw a fish" image={<ReefFishPrompt />} pastel="butter"
                onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } })} />
            ) : (full || greet) && <Button label="Draw a friend" onPress={drawFriend} />}
            {/* I3: no postcard control while no postcard change can be saved, and no send while none can be (round 10). */}
            {view.blocked && <Text accessibilityLiveRegion="polite" style={styles.note}>
              This drawing can’t join the reef right now. Your drawing is safe in My drawings.
            </Text>}
            {view.locked && (view.writesLocked || view.cards?.some(Boolean)) && <Text accessibilityLiveRegion="polite" style={styles.note}>
              Some reef files can’t be read by this version of TraceBuddy. Clear all local work in Grown-ups removes them.
            </Text>}
            {!view.locked && view.expected && reefSlotIndexes.map((slot) => {
              const card = view.cards?.[slot]
              const expected = view.expected!
              return card && <ReefAdultAction key={card.id} disabled={postcardBusy}
                label={slot === 0 ? 'Remove the first postcard' : 'Remove the second postcard'}
                detail={expected.paper?.postcards[slot] ? 'This postcard will go to Recently Deleted.' : 'This postcard will go to Recently Deleted. Your drawing stays in My drawings.'}
                onConfirm={(current) => void removePostcard(expected, slot, card.id, current)} />
            })}
            {reefPaperEnabled && !proposal && <PaperHold label="Add a paper drawing" glyph={LockIcon} onGesture={openPaper} />}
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
              {/* The same guidance as Recently Deleted: trying again can't change a kept scene (#248). */}
              <Text tone="muted" style={styles.center}>This version of TraceBuddy keeps it as it is. Clear all local work in Grown-ups removes it.</Text>
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : view.kind === 'error' && view.unsent ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>Your fish couldn’t join the reef</Text>
              <Text tone="muted" style={styles.center}>Your drawing is safe in My drawings.</Text>
              <Button label="Send again" disabled={acting} onPress={() => once(sendAgain)} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : view.kind === 'error' ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>The reef couldn’t open</Text>
              <Button label="Try again" onPress={readAgain} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : proposal && (
            <>
              <View style={[styles.scene, { height: layout.sceneHeight }]}
                accessible={!hasDrawing} accessibilityLabel={hasDrawing ? undefined : 'A turtle in the reef'}>
                {sea(view, layout.contentWidth, layout.sceneHeight, layout.swimmerSide, layout.friendSide, true)}
              </View>
              {view.deleted && <Text accessibilityLiveRegion="polite" style={styles.center}>Your fish swam away.</Text>}
              {view.edited && <Text accessibilityLiveRegion="polite" style={styles.center}>Your drawing changed. Your fish kept its old look.</Text>}
              {view.updateFailed && <Text accessibilityLiveRegion="polite" style={styles.center}>Your fish couldn’t change. Its old look is safe.</Text>}
              {postcardProblem && <Text accessibilityLiveRegion="polite">The reef changed or couldn’t save. Try again.</Text>}
              <Text variant="heading" accessibilityRole="header" style={styles.center}>
                {proposal.action.kind === 'swap' ? 'Which friend should swap?'
                  : proposal.action.kind === 'update' ? updateQuestion : 'See what will swim'}
              </Text>
              <View style={[styles.scene, { height: layout.sceneHeight }]} accessible accessibilityLabel="Preview of your drawing">
                <LivingReef width={layout.contentWidth} height={layout.sceneHeight} side={layout.previewSide} residents={proposed} preview />
              </View>
              {proposal.action.kind === 'swap' ? reefSlotIndexes.map((slot) => (
                slotPostcard({ slots: proposal.expected, paper: proposal.paper }, slot) ? <ReefAdultAction key={slot}
                  label={slot === 0 ? 'Swap the first postcard' : 'Swap the second postcard'}
                  detail="The old postcard will go to Recently Deleted." onConfirm={(current) => approve(proposal, slot, current)} />
                : <Button key={slot} label={swapLabels[slot]} variant="secondary" disabled={acting}
                  onPress={() => once(() => approve(proposal, slot))} />
              )) : (
                <Button label={proposal.action.kind === 'update' ? 'Update' : 'Send to the reef'} disabled={acting}
                  onPress={() => once(() => { if (proposal.action.kind !== 'swap') approve(proposal, proposal.action.slot) })} />
              )}
              {proposal.action.kind === 'update' && <Button label="Keep the old one" variant="secondary" disabled={acting} onPress={() => once(() => {
                request.current = undefined
                setView({ ...view, proposal: undefined })
                // The child's choice: its notice is saved now, so the change isn't offered again after a relaunch (#248).
                void saveHeldReefNotices({ slots: proposal.expected, paper: proposal.paper }, () => navigation.isFocused())
              })} />}
              <Button label="Cancel" variant="quiet" onPress={leave} />
            </>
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
  arrows: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: theme.space.sm },
  panel: { flexGrow: 0, alignSelf: 'center' },
  // The water beside a button is still water.
  panelContent: { gap: theme.space.sm, alignItems: 'center', pointerEvents: 'box-none' },
  note: {
    textAlign: 'center', paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm,
    borderRadius: theme.radius.tile, overflow: 'hidden', backgroundColor: theme.colors.surface,
  },
  scroll: { flexGrow: 1, paddingBottom: theme.space.lg, gap: theme.space.sm },
  content: { alignSelf: 'center', gap: theme.space.md },
  scene: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: theme.radius.tile, backgroundColor: theme.pastels.sky },
  slot: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'center' },
  // Where VoiceOver finds a drawing that swims all over.
  swimmer: { width: '80%', height: '70%' },
  ripple: { minHeight: theme.target.child, minWidth: theme.target.child, alignItems: 'center', justifyContent: 'center' },
  state: { gap: theme.space.md, alignItems: 'center', padding: theme.space.lg },
  center: { textAlign: 'center' },
})
