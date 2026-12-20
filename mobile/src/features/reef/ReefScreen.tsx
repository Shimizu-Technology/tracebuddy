import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { blankPictureId } from '../../data/blankPage'
import { readDrawing } from '../../data/drawingLibrary'
import { isRecordReadError, libraryClearCount } from '../../data/previousWork'
import { matchesReefSource, readReefScene, reefSlotIndexes, reefSource, sameReefSlots, saveReefSlot } from '../../data/reefScene'
import type { ReefSlot, ReefSlots, ReefSource } from '../../data/reefScene'
import { readOfflinePictureLine } from '../../data/usePictureLine'
import { reefPaperEnabled } from '../../devKit'
import { Button } from '../../ui/Button'
import { LockIcon } from '../../ui/icons'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { Tile } from '../../ui/Tile'
import { hasVisibleInk } from './inkCoverage'
import { offerPaperEntry } from './paperEntry'
import type { PaperGesture } from './paperReviewModel'
import { PaperHold } from './PaperHold'
import { ReefArtwork, SwimmingDrawing } from './ReefArtwork'
import { ReefFishPrompt, ReefRipple, ReefRock, ReefTurtle, ReefWater } from './ReefIllustration'
import { reefAppearance, reefLayout } from './reefModel'
import type { ReefAppearance } from './reefModel'
import { takeReefOffer } from './reefVisit'
import type { ReefVisitSource } from './reefVisit'

type Proposal = { source: ReefVisitSource; appearance: ReefAppearance; swap?: ReefSlots }
type ReefView =
  | { kind: 'loading' | 'error' }
  | {
    kind: 'scene'; drawings: ReefSlots<ReefAppearance>; returned?: boolean; unreadable?: boolean
    entrance?: ReefSlot; proposal?: Proposal
  }
type Approval = { source: ReefVisitSource; appearance: ReefAppearance; swap?: { slot: ReefSlot; expected: ReefSlots } }

const swapLabels = ['Swap the swimmer', 'Swap the rock friend'] as const
// Same words as the swap buttons, so VoiceOver users can match them.
const artworkLabels = ['The swimmer, your drawing', 'The rock friend, your drawing'] as const
const emptyScene = { kind: 'scene', drawings: [null, null] } as const

async function readAppearance(source: ReefSource | null, isCurrent: () => boolean) {
  if (!source || !isCurrent()) return null
  try {
    const drawing = await readDrawing(source.sessionId)
    if (!drawing || !isCurrent() || !matchesReefSource(source, reefSource(drawing))) return null
    const appearance = await reefAppearance(drawing, hasVisibleInk, readOfflinePictureLine)
    return appearance && isCurrent() ? { drawing, appearance } : null
  } catch (error) {
    if (!isRecordReadError(error)) throw error
    return null
  }
}

export default function ReefScreen() {
  const { offer } = useLocalSearchParams<{ offer?: string }>()
  const navigation = useNavigation()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const layout = reefLayout(window.width - insets.left - insets.right, window.height - insets.top - insets.bottom, window.fontScale)
  const [view, setView] = useState<ReefView>({ kind: 'loading' })
  const [attempt, setAttempt] = useState<{ approval?: Approval }>({})
  const [greet, setGreet] = useState(false)
  const request = useRef<{ offer: string; source: ReefVisitSource } | undefined>(undefined)

  const leave = () => {
    request.current = undefined
    if (router.canGoBack()) router.back()
    else router.replace('/drawings')
  }

  useFocusEffect(useCallback(() => {
    const source = takeReefOffer(offer)
    request.current = offer && source ? { offer, source } : undefined
    return () => { request.current = undefined }
  }, [offer]))

  useFocusEffect(useCallback(() => {
    let active = true
    const incoming = request.current?.offer === offer ? request.current : undefined
    const clearCount = libraryClearCount()
    const isFocused = () => active && navigation.isFocused()
    const isCurrent = () => isFocused() && clearCount === libraryClearCount()
    setView({ kind: 'loading' })
    setGreet(false)

    function mayShowScene() {
      if (!isFocused()) return false
      if (isCurrent()) return true
      request.current = undefined
      setView({ ...emptyScene, returned: true })
      return false
    }

    async function load() {
      const { slots, unreadable } = await readReefScene()
      if (!mayShowScene()) return
      // Each position resolves its sent revision. p5.03 can supply an older appearance or explicitly update it here.
      const [first, second] = await Promise.all(slots.map((source) => readAppearance(source, isCurrent)))
      if (!mayShowScene()) return
      const scene = {
        kind: 'scene',
        drawings: [first?.appearance ?? null, second?.appearance ?? null],
        unreadable,
        returned: Boolean((slots[0] && !first) || (slots[1] && !second)),
      } as const

      if (!incoming || request.current !== incoming) return setView(scene)
      const { source } = incoming
      const offerIsCurrent = () => isCurrent() && request.current === incoming && source.clearCount === clearCount
      const offered = await readAppearance(source, offerIsCurrent)
      if (!mayShowScene() || request.current !== incoming) return
      if (!offered) {
        request.current = undefined
        setView({ ...scene, returned: true })
        return
      }

      const existing = reefSlotIndexes.find((slot) => slots[slot]?.sessionId === source.sessionId)
      if (existing !== undefined && scene.drawings[existing]) {
        request.current = undefined
        setView(scene)
        return
      }
      // A missing source leaves its seat usable; p5.04 can use the position when reconciling a recovery.
      const destination = existing ?? reefSlotIndexes.find((slot) => !scene.drawings[slot])
      const proposal = { source, appearance: offered.appearance, swap: destination === undefined ? slots : undefined }
      const approval = attempt.approval?.source === source ? attempt.approval : undefined
      const samePreview = JSON.stringify(approval?.appearance) === JSON.stringify(offered.appearance)
      const swap = approval?.swap
      // Consent is tied to both the offered appearance and the slots that were displayed.
      const target = swap
        ? proposal.swap && sameReefSlots(swap.expected, slots) ? swap.slot : undefined
        : destination
      if (target === undefined || ((offered.appearance.needsPreview || approval) && !samePreview)) {
        setView({ ...scene, proposal })
        return
      }
      if (!await saveReefSlot(target, slots, offered.drawing, offerIsCurrent)) {
        if (mayShowScene() && request.current === incoming) setView({ kind: 'error' })
        return
      }
      if (!mayShowScene() || request.current !== incoming) return
      request.current = undefined
      setView({
        ...scene,
        drawings: target === 0 ? [offered.appearance, scene.drawings[1]] : [scene.drawings[0], offered.appearance],
        entrance: target,
        unreadable: false,
      })
    }

    void load().catch(() => { if (mayShowScene()) setView({ kind: 'error' }) })
    return () => { active = false }
  }, [attempt, navigation, offer]))

  // The private paper trial (#128): only a grown-up's hold opens it, once.
  function openPaper(gesture: PaperGesture) {
    const entry = offerPaperEntry(gesture)
    if (entry) router.push({ pathname: '/reef-paper', params: { entry } })
  }

  const hasDrawing = view.kind === 'scene' && view.drawings.some(Boolean)
  const proposal = view.kind === 'scene' ? view.proposal : undefined

  return (
    <SafeAreaView style={styles.page}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <PageHeader title="The reef" stacked={layout.stackedHeader} onBack={leave} />
        <View style={[styles.content, { width: layout.contentWidth }]}>
          {view.kind === 'loading' ? (
            <View style={styles.state} accessibilityRole="progressbar" accessibilityLabel="Opening the reef">
              <ActivityIndicator color={theme.colors.ink} />
              <Text tone="muted">Opening the reef…</Text>
            </View>
          ) : view.kind === 'error' ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>The reef couldn’t open</Text>
              <Button label="Try again" onPress={() => setAttempt({})} />
              <Button label="Go back" variant="quiet" onPress={leave} />
            </View>
          ) : view.kind === 'scene' && (
            <>
              <View style={[styles.scene, { height: layout.sceneHeight }]}
                accessible={!hasDrawing} accessibilityLabel={hasDrawing ? undefined : 'A turtle in the reef'}>
                <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
                  <ReefWater />
                  <View style={hasDrawing ? styles.turtleCorner : styles.turtleEmpty}>
                    {hasDrawing ? <ReefTurtle width={78} height={55} /> : <ReefTurtle width={154} height={108} />}
                  </View>
                </View>
                {hasDrawing && reefSlotIndexes.map((slot) => {
                  const appearance = view.drawings[slot]
                  const onRock = slot === 1
                  return (
                    <View key={slot} style={[styles.slot, onRock && styles.rockSlot]}>
                      {onRock && (
                        <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.rock}>
                          <ReefRock />
                        </View>
                      )}
                      {appearance ? (
                        <View accessible accessibilityLabel={artworkLabels[slot]}>
                          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                            <SwimmingDrawing appearance={appearance} side={layout.friendSide} distance={layout.greetDistance}
                              entrance={view.entrance === slot} onRock={onRock}
                              greet={!view.proposal && ((greet && !view.drawings[1 - slot]) || (!onRock && view.entrance === 1))} />
                          </View>
                        </View>
                      ) : !view.proposal && (
                        <Pressable accessibilityRole="button" accessibilityLabel="Tap the ripple"
                          accessibilityHint="Shows the Draw a friend button" accessibilityState={{ expanded: greet }}
                          style={styles.ripple} onPress={() => setGreet(true)}>
                          <ReefRipple />
                        </Pressable>
                      )}
                    </View>
                  )
                })}
              </View>
              {view.returned && <Text accessibilityLiveRegion="polite" style={styles.center}>Your fish swam away.</Text>}
              {view.unreadable && <Text accessibilityLiveRegion="polite" style={styles.center}>We couldn’t open your reef.</Text>}
              {proposal ? (
                <>
                  <Text variant="heading" accessibilityRole="header" style={styles.center}>
                    {proposal.swap ? 'Which friend should swap?' : 'See what will swim'}
                  </Text>
                  <View style={[styles.scene, { height: layout.sceneHeight }]} accessible accessibilityLabel="Preview of your drawing">
                    <ReefArtwork appearance={proposal.appearance} side={layout.artworkSide} />
                  </View>
                  {reefSlotIndexes.map((slot) => {
                    const { swap, source, appearance } = proposal
                    return swap && <Button key={slot} label={swapLabels[slot]} variant="secondary"
                      onPress={() => setAttempt({ approval: { source, appearance, swap: { slot, expected: swap } } })} />
                  })}
                  {!proposal.swap && <Button label="Send to the reef"
                    onPress={() => setAttempt({ approval: { source: proposal.source, appearance: proposal.appearance } })} />}
                  <Button label="Cancel" variant="quiet" onPress={leave} />
                </>
              ) : !hasDrawing ? (
                <Tile label="Draw a fish" image={<ReefFishPrompt />} pastel="butter"
                  onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } })} />
              ) : greet && (
                <Button label="Draw a friend" onPress={() => router.replace({ pathname: '/draw/[id]', params: { id: blankPictureId } })} />
              )}
              {reefPaperEnabled && !proposal && <PaperHold label="Add a paper drawing" glyph={LockIcon} onGesture={openPaper} />}
            </>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
  scroll: { flexGrow: 1, paddingBottom: theme.space.lg, gap: theme.space.sm },
  content: { alignSelf: 'center', gap: theme.space.md },
  scene: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: theme.radius.tile, backgroundColor: theme.pastels.sky },
  slot: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'center' },
  rockSlot: { justifyContent: 'flex-end', paddingBottom: 24 },
  rock: { position: 'absolute', width: '82%', bottom: 4 },
  ripple: { minHeight: theme.target.child, minWidth: theme.target.child, alignItems: 'center', justifyContent: 'center' },
  turtleEmpty: { position: 'absolute', left: '50%', top: '50%', transform: [{ translateX: -77 }, { translateY: -54 }] },
  turtleCorner: { position: 'absolute', left: theme.space.md, bottom: theme.space.md },
  state: { gap: theme.space.md, alignItems: 'center', padding: theme.space.lg },
  center: { textAlign: 'center' },
})
