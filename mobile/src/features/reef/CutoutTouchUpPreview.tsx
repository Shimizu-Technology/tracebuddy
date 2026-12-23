import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { TraceBuddyPaperReviewView } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { cutoutGridSize, cutoutRegionAt } from './cutoutTouchUpModel'
import { readImageFrame } from './paperReviewContract'
import type { PaperImageFrame } from './paperReviewContract'
import type { PaperReviewFlow, PaperReviewState } from './paperReviewModel'

type Props = {
  state: PaperReviewState & { step: 'approved' }
  flow: PaperReviewFlow | null
  width: number
  height: number
  onReviewState: (event: { nativeEvent: unknown }) => void
}

const regionActions = [{ name: 'increment' }, { name: 'decrement' }]
const columns = 'ABCDEFGHIJKL'

export function CutoutTouchUpPreview({ state, flow, width, height, onReviewState }: Props) {
  const [frame, setFrame] = useState<PaperImageFrame | null>(null)
  const [region, setRegion] = useState<number | null>(null)
  const [original, setOriginal] = useState(false)
  const { touchUp, requestId, crop, resultRevision } = state
  const editing = touchUp.checkpoint !== null
  const page = frame?.requestId === requestId ? frame : null
  const row = Math.floor((region ?? 0) / cutoutGridSize)
  const column = (region ?? 0) % cutoutGridSize
  const cellWidth = (page?.width ?? 0) / cutoutGridSize
  const cellHeight = (page?.height ?? 0) / cutoutGridSize
  const changeRegion = (axis: 'row' | 'column', action: string) => {
    if (action !== 'increment' && action !== 'decrement') return
    const next = (value: number) => Math.max(0, Math.min(cutoutGridSize - 1, value + (action === 'increment' ? 1 : -1)))
    setRegion(axis === 'row' ? next(row) * cutoutGridSize + column : row * cutoutGridSize + next(column))
  }
  const adjust = (edit: 1 | 2 | 3) => {
    if (region !== null && flow?.editCutoutRegion(region, edit)) setOriginal(false)
  }
  return <>
    <View style={[styles.preview, { width, height }]} accessible={!editing} accessibilityRole="image"
      accessibilityLabel="Cutout preview">
      <TraceBuddyPaperReviewView requestId={requestId} revision={crop.revision} part="cutout"
        resultRevision={resultRevision} alignToPage={editing} style={StyleSheet.absoluteFill}
        onReviewState={onReviewState} onImageFrame={({ nativeEvent }) => {
          const image = readImageFrame(nativeEvent)
          if (image?.requestId === requestId) setFrame(image)
        }} />
      {editing && original && <TraceBuddyPaperReviewView requestId={requestId} revision={crop.revision} part="page"
        style={StyleSheet.absoluteFill} />}
      {editing && page && (
        <Pressable accessible={false} importantForAccessibility="no" style={{
          position: 'absolute', left: page.x, top: page.y, width: page.width, height: page.height,
        }} onPress={({ nativeEvent }) => {
          setRegion(cutoutRegionAt(nativeEvent.locationX / page.width, nativeEvent.locationY / page.height))
        }}>
          {region !== null && <View pointerEvents="none" style={[styles.selection, {
            left: column * cellWidth, top: row * cellHeight, width: cellWidth, height: cellHeight,
          }]} />}
        </Pressable>
      )}
    </View>
    {editing ? <>
      <Text>Tap a small part of the drawing to select it. Show the photo to find missing marks.</Text>
      <Button label={original ? 'Show cutout' : 'Show photo'} reserveLabel="Show cutout" target="adult"
        variant="secondary" onPress={() => setOriginal((shown) => !shown)} />
      <View style={styles.actions}>
        <Text accessible accessibilityRole="adjustable" accessibilityLabel="Region row, top to bottom"
          accessibilityValue={{ min: 1, max: cutoutGridSize, now: row + 1 }}
          accessibilityActions={regionActions} onAccessibilityAction={({ nativeEvent }) => changeRegion('row', nativeEvent.actionName)}>
          Row {row + 1}
        </Text>
        <Text accessible accessibilityRole="adjustable" accessibilityLabel="Region column, left to right"
          accessibilityValue={{ text: columns[column] }}
          accessibilityActions={regionActions} onAccessibilityAction={({ nativeEvent }) => changeRegion('column', nativeEvent.actionName)}>
          Column {columns[column]}
        </Text>
      </View>
      <Text accessibilityLiveRegion="polite">{touchUp.pending ? 'Updating the cutout…'
        : region === null ? 'Choose a region.'
          : `Region ${columns[column]}${row + 1}. ${['Automatic', 'Kept', 'Removed', 'Photo pixels kept'][touchUp.regions[region] ?? 0]}.`}</Text>
      <View style={styles.actions}>
        <Button label="Keep region" target="adult" disabled={region === null || touchUp.pending} onPress={() => adjust(1)} />
        <Button label="Remove region" target="adult" variant="secondary" disabled={region === null || touchUp.pending} onPress={() => adjust(2)} />
      </View>
      <Button label="Keep photo pixels" target="adult" variant="quiet" disabled={region === null || touchUp.pending}
        accessibilityHint="Keeps this square of the photo, including any paper behind the mark."
        onPress={() => adjust(3)} />
      <View style={styles.actions}>
        <Button label="Undo" target="adult" variant="secondary" disabled={!touchUp.undo.length || touchUp.pending}
          onPress={() => { if (flow?.undoTouchUp()) setOriginal(false) }} />
        <Button label="Done touching up" target="adult" disabled={touchUp.pending} onPress={() => flow?.finishTouchUp()} />
      </View>
      <Button label="Cancel touch-up" target="adult" variant="quiet" disabled={touchUp.pending} onPress={() => flow?.finishTouchUp(true)} />
    </> : (state.resultPreview || state.resultIssue === 'empty') && !touchUp.pending && (
      <Button label="Touch up cutout" target="adult" variant="secondary" disabled={state.saving} onPress={() => {
        setOriginal(false)
        setRegion(0)
        flow?.openTouchUp()
      }} />
    )}
  </>
}

const styles = StyleSheet.create({
  preview: { alignSelf: 'center', borderRadius: 16, overflow: 'hidden', backgroundColor: '#CDECF2' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 },
  selection: { position: 'absolute', borderWidth: 2, borderColor: '#06485B', backgroundColor: '#A5E6F055' },
})
