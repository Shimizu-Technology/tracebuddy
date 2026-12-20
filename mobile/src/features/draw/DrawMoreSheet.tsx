import { useEffect, useRef, useState } from 'react'
import Slider from '@react-native-community/slider'
import { router } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { Platform, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'

import type { PictureParams } from '../../data/catalog'
import { CanvasButton } from '../../ui/CanvasButton'
import { HoldButton } from '../../ui/HoldButton'
import { CameraIcon, CornersOutIcon, TrashIcon } from '../../ui/icons'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { RemovalSheet } from '../drawings/RemovalSheet'
import { useRemovalCheck } from '../drawings/useRemovalCheck'
import { useDrawMore } from './drawMoreState'
import { alertSaveFailure } from './saveFeedback'

type Destination = 'back' | PictureParams

export default function DrawMoreSheet() {
  const { more } = useDrawMore()
  const { fontScale } = useWindowDimensions()
  const wide = Platform.OS === 'ios' && Platform.isPad && fontScale < theme.layout.stackedHeaderFontScale
  const [opacity, setOpacity] = useState(() => more?.guideOpacity ?? 0.24)
  // `more` is a snapshot from when the sheet opened, so the sheet itself notices when the guide has come back.
  const [guideHint, setGuideHint] = useState(() => more?.guideHint)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [destination, setDestination] = useState<Destination | null>(null)
  const removal = useRemovalCheck(`start-over-${more?.sessionId}`, more?.endStartOver)
  // Until the grown-up check is over, nothing else here may act on the page it holds, and the sheet stays.
  const locked = busy || removal.state.step !== 'idle'

  // Keep the sheet in place until a save or clear has settled. Navigate
  // after releasing the guard so a dismissal cannot accidentally pop Draw.
  usePreventRemove(locked, () => undefined)
  useEffect(() => {
    if (locked || !destination) return
    if (destination === 'back') router.back()
    else router.replace({ pathname: '/paper/[id]', params: destination })
  }, [destination, locked])

  async function act(action: () => Promise<Destination | null>) {
    if (pending.current || locked) return
    pending.current = true
    setBusy(true)
    try {
      setDestination(await action())
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  if (!more) return null
  const { onOpacity, onPaper } = more

  // A failed save keeps the sheet open with one Try again that repeats this action. A drawing deleted or changed
  // elsewhere closes the sheet so the drawing's own screen can leave or offer a copy.
  function tracePaper() {
    if (!onPaper) return
    void act(async () => {
      const result = await onPaper()
      if (result.next === 'paper') return result.params
      if (result.next === 'retry') alertSaveFailure(tracePaper)
      return result.next === 'close' ? 'back' : null
    })
  }

  function changeOpacity(next: number) {
    if (next !== opacity) setGuideHint(undefined)
    setOpacity(next)
    onOpacity?.(next)
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <RemovalSheet check={removal} action="start-over" onClosed={(done) => { if (done) setDestination('back') }} />
      {more.onOpacity && more.guideOpacity !== undefined && (
        <View style={styles.guide}>
          <Text variant="body" style={styles.label}>Guide strength</Text>
          {guideHint && <Text variant="label" tone="muted">{guideHint}</Text>}
          <Slider
            accessibilityLabel="Guide strength" accessibilityHint={guideHint}
            accessibilityValue={{ min: 8, max: 66, now: Math.round(opacity * 100) }}
            minimumValue={8} maximumValue={66} step={1} value={opacity * 100}
            disabled={locked} onValueChange={(value) => changeOpacity(value / 100)}
            minimumTrackTintColor={theme.colors.coral} maximumTrackTintColor={theme.colors.hairline}
            style={styles.slider}
          />
        </View>
      )}
      <View style={[styles.actions, wide && styles.wideActions]}>
        <CanvasButton glyph={CornersOutIcon} label="Fit to screen" showLabel disabled={locked}
          onPress={() => { more.onFit(); router.back() }} style={[styles.option, wide && styles.wideOption]} />
        {more.onPaper && (
          <CanvasButton glyph={CameraIcon} label="Trace on paper instead" showLabel disabled={locked}
            onPress={tracePaper} style={[styles.option, wide && styles.wideOption]} />
        )}
      </View>
      <HoldButton label="Start over" glyph={TrashIcon} opensCheck disabled={locked || destination !== null} onConfirm={() => removal.open(more.startOver)} />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { gap: theme.space.xs, padding: theme.space.lg, paddingTop: theme.space.xl },
  guide: { gap: theme.space.xs },
  label: { fontFamily: theme.fontFamily[800] },
  slider: { minHeight: theme.target.child },
  actions: { gap: theme.space.xs },
  wideActions: { flexDirection: 'row' },
  wideOption: { flex: 1 },
  option: { backgroundColor: theme.colors.background, justifyContent: 'flex-start' },
})
