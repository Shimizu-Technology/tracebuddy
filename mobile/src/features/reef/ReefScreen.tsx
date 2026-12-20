import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { readDrawing } from '../../data/drawingLibrary'
import { libraryClearCount } from '../../data/previousWork'
import { readOfflinePictureLine } from '../../data/usePictureLine'
import { Button } from '../../ui/Button'
import { PageHeader } from '../../ui/PageHeader'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { Tile } from '../../ui/Tile'
import { hasVisibleInk } from './inkCoverage'
import { ReefArtwork, SwimmingDrawing } from './ReefArtwork'
import { ReefFishPrompt, ReefTurtle, ReefWater } from './ReefIllustration'
import { matchesReefDrawing, matchesReefSource, reefAppearance, reefLayout } from './reefModel'
import type { ReefAppearance } from './reefModel'
import { forgetReefDrawing, reefOccupant, selectReefDrawing, takeReefOffer } from './reefVisit'
import type { ReefVisitSource } from './reefVisit'

type ReefView =
  | { kind: 'loading' | 'error' }
  | { kind: 'empty'; returned?: true }
  | { kind: 'preview' | 'swimming'; appearance: ReefAppearance }

function leaveReef() {
  if (router.canGoBack()) router.back()
  else router.replace('/drawings')
}

function drawFish() {
  router.replace({ pathname: '/draw/[id]', params: { id: 'fish', level: 'simple' } })
}

export default function ReefScreen() {
  const { offer } = useLocalSearchParams<{ offer?: string }>()
  const navigation = useNavigation()
  const window = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const layout = reefLayout(window.width - insets.left - insets.right, window.height - insets.top - insets.bottom, window.fontScale)
  const [view, setView] = useState<ReefView>({ kind: 'loading' })
  const [attempt, setAttempt] = useState<{ approved?: ReefAppearance }>({})
  const request = useRef<{ token: string | undefined; source: ReefVisitSource | undefined } | undefined>(undefined)

  useFocusEffect(useCallback(() => {
    if (!request.current || request.current.token !== offer) {
      request.current = { token: offer, source: takeReefOffer(offer) }
    }
    let active = true
    const isCurrent = () => active && navigation.isFocused()
    const incoming = request.current.source
    const source = incoming ?? reefOccupant()
    const { approved } = attempt
    setView({ kind: source ? 'loading' : 'empty' })

    function unavailable() {
      if (!source) return
      forgetReefDrawing(source)
      if (request.current) request.current.source = undefined
      setView({ kind: 'empty', returned: true })
    }

    async function load() {
      if (!source) return
      if (source.clearCount !== libraryClearCount()) return unavailable()
      const saved = await readDrawing(source.sessionId)
      if (!isCurrent()) return
      const matches = incoming ? matchesReefSource : matchesReefDrawing
      if (!saved || !matches(source, saved) || source.clearCount !== libraryClearCount()) {
        unavailable()
        return
      }
      // p5.03 (#125) can compare an occupant's sent revision here before applying Update or Keep.
      const appearance = await reefAppearance(saved, hasVisibleInk, readOfflinePictureLine)
      if (!isCurrent()) return
      if (!appearance || source.clearCount !== libraryClearCount()) {
        unavailable()
        return
      }

      if (incoming) {
        if ((appearance.needsPreview || approved) && JSON.stringify(approved) !== JSON.stringify(appearance)) {
          // A second read before adding keeps an older preview from approving a changed appearance.
          setView({ kind: 'preview', appearance })
          return
        }
        if (!selectReefDrawing(incoming)) {
          unavailable()
          return
        }
        if (request.current) request.current.source = undefined
      }
      setView({ kind: 'swimming', appearance })
    }

    void load().catch(() => { if (isCurrent()) setView({ kind: 'error' }) })
    return () => { active = false }
  }, [attempt, navigation, offer]))

  return (
    <SafeAreaView style={styles.page}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <PageHeader title="The reef" stacked={layout.stackedHeader} onBack={leaveReef} />
        <View style={[styles.content, { width: layout.contentWidth }]}>
          {view.kind === 'preview' ? (
            <>
              <Text variant="heading" accessibilityRole="header" style={styles.center}>See what will swim</Text>
              <View style={[styles.scene, { height: layout.sceneHeight }]} accessible accessibilityLabel="Preview of your drawing">
                <ReefArtwork appearance={view.appearance} side={layout.artworkSide} />
              </View>
              <Button label="Send to the reef" onPress={() => setAttempt({ approved: view.appearance })} />
              <Button label="Cancel" variant="quiet" onPress={leaveReef} />
            </>
          ) : view.kind === 'loading' ? (
            <View style={styles.state} accessibilityRole="progressbar" accessibilityLabel="Opening the reef">
              <ActivityIndicator color={theme.colors.ink} />
              <Text tone="muted">Opening the reef…</Text>
            </View>
          ) : view.kind === 'error' ? (
            <View style={styles.state}>
              <Text variant="heading" accessibilityLiveRegion="polite" style={styles.center}>The reef couldn’t open</Text>
              <Button label="Try again" onPress={() => setAttempt({})} />
              <Button label="Go back" variant="quiet" onPress={leaveReef} />
            </View>
          ) : (
            <>
              <View style={[styles.scene, { height: layout.sceneHeight }]} accessible
                accessibilityLabel={view.kind === 'swimming' ? 'Your drawing in the reef' : 'A turtle in the reef'}>
                <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
                  <ReefWater />
                  <View style={view.kind === 'empty' ? styles.turtleEmpty : styles.turtleCorner}>
                    {view.kind === 'empty' ? <ReefTurtle width={154} height={108} /> : <ReefTurtle width={78} height={55} />}
                  </View>
                </View>
                {view.kind === 'swimming' && (
                  <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                    <SwimmingDrawing appearance={view.appearance} side={layout.artworkSide} distance={layout.swimDistance} />
                  </View>
                )}
              </View>
              {view.kind === 'empty' && (
                <>
                  {view.returned && (
                    <Text accessibilityLiveRegion="polite" style={styles.center}>Your fish swam back to My drawings.</Text>
                  )}
                  <Tile label="Draw a fish" image={<ReefFishPrompt />} pastel="butter" onPress={drawFish} />
                </>
              )}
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
  scene: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: theme.radius.tile, backgroundColor: theme.pastels.sky },
  turtleEmpty: { position: 'absolute', left: '50%', top: '50%', transform: [{ translateX: -77 }, { translateY: -54 }] },
  turtleCorner: { position: 'absolute', left: theme.space.md, bottom: theme.space.md },
  state: { gap: theme.space.md, alignItems: 'center', padding: theme.space.lg },
  center: { textAlign: 'center' },
})
