import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { TraceBuddyPaperReviewView } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { cutoutFineGridSize, cutoutGridSize, cutoutRegionAt, cutoutRegionCount } from './cutoutTouchUpModel'
import { readImageFrame } from './paperReviewContract'
import type { CutoutEdit } from './cutoutTouchUpModel'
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
  const [fine, setFine] = useState(false)
  const [focus, setFocus] = useState<number | null>(null)
  const { touchUp, requestId, crop, resultRevision } = state
  const editing = touchUp.checkpoint !== null
  const page = frame?.requestId === requestId ? frame : null
  const side = fine ? cutoutFineGridSize : cutoutGridSize
  const editIndex = region === null ? null : region + (fine ? cutoutRegionCount : 0)
  const row = Math.floor((region ?? 0) / side)
  const column = (region ?? 0) % side
  const cellWidth = (page?.width ?? 0) / side
  const cellHeight = (page?.height ?? 0) / side
  const zoom = !editing || focus === null || !page ? 1 : Math.max(2, 44 / cellWidth, 44 / cellHeight)
  const offset = (start: number, size: number, point: number, viewport: number) => {
    const far = viewport - (start + size) * zoom
    const near = -start * zoom
    return far > near ? (near + far) / 2 : Math.max(far, Math.min(near, viewport / 2 - point * zoom))
  }
  const focalRow = Math.floor((focus ?? 0) / side)
  const focalColumn = (focus ?? 0) % side
  const left = page && zoom !== 1 ? offset(page.x, page.width, page.x + (focalColumn + 0.5) * cellWidth, width) : 0
  const top = page && zoom !== 1 ? offset(page.y, page.height, page.y + (focalRow + 0.5) * cellHeight, height) : 0
  const changeRegion = (axis: 'row' | 'column', action: string) => {
    if (action !== 'increment' && action !== 'decrement') return
    const next = (value: number) => Math.max(0, Math.min(side - 1, value + (action === 'increment' ? 1 : -1)))
    const chosen = axis === 'row' ? next(row) * side + column : row * side + next(column)
    setRegion(chosen)
    if (focus !== null) setFocus(chosen)
  }
  const changeScale = () => {
    const nextSide = fine ? cutoutGridSize : cutoutFineGridSize
    const next = cutoutRegionAt((column + 0.5) / side, (row + 0.5) / side, nextSide)
    setRegion(next)
    setFocus(next)
    setFine(!fine)
  }
  const adjust = (edit: Exclude<CutoutEdit, 0>) => {
    if (editIndex !== null && flow?.editCutoutRegion(editIndex, edit)) setOriginal(false)
  }
  return <>
    <View style={[styles.preview, { width, height }]} accessible={!editing} accessibilityRole="image"
      accessibilityLabel="Cutout preview">
      <View style={[styles.canvas, { left, top, width, height, transform: [{ scale: zoom }] }]} pointerEvents="none">
        <TraceBuddyPaperReviewView requestId={requestId} revision={crop.revision} part="cutout"
          resultRevision={resultRevision} alignToPage={editing} style={StyleSheet.absoluteFill}
          onReviewState={onReviewState} onImageFrame={({ nativeEvent }) => {
            const image = readImageFrame(nativeEvent)
            if (image?.requestId === requestId) setFrame(image)
          }} />
        {editing && original && <TraceBuddyPaperReviewView requestId={requestId} revision={crop.revision} part="page"
          style={StyleSheet.absoluteFill} />}
      </View>
      {editing && page && (
        <Pressable accessible={false} importantForAccessibility="no" style={{
          position: 'absolute', left: left + page.x * zoom, top: top + page.y * zoom, width: page.width * zoom, height: page.height * zoom,
        }} onPress={({ nativeEvent }) => {
          const chosen = cutoutRegionAt(nativeEvent.locationX / (page.width * zoom), nativeEvent.locationY / (page.height * zoom), side)
          if (chosen === null) return
          setRegion(chosen)
          if (focus === null && Math.min(cellWidth, cellHeight) < 44) setFocus(chosen)
        }}>
          {region !== null && <View pointerEvents="none" style={[styles.selection, {
            left: column * cellWidth * zoom, top: row * cellHeight * zoom, width: cellWidth * zoom, height: cellHeight * zoom,
          }]} />}
        </Pressable>
      )}
    </View>
    {editing ? <>
      <Text>Tap the drawing to pick an area. To lift a shadow around a mark, use Remove paper shade.</Text>
      <Button label={original ? 'Show cutout' : 'Show photo'} reserveLabel="Show cutout" target="adult"
        variant="secondary" onPress={() => setOriginal((shown) => !shown)} />
      <Button label={focus === null ? 'Zoom in' : 'See full page'} reserveLabel="See full page" target="adult" variant="quiet"
        disabled={!page} onPress={() => {
          if (focus !== null && fine) changeScale()
          setFocus(focus === null ? region : null)
        }} />
      <Button label={fine ? 'Larger area' : 'Smaller area'} reserveLabel="Smaller area" target="adult" variant="quiet"
        disabled={!page} onPress={changeScale} />
      <View style={styles.actions}>
        <Text accessible accessibilityRole="adjustable" accessibilityLabel="Region row, top to bottom"
          accessibilityValue={{ text: `Row ${row + 1} of ${side}` }}
          accessibilityActions={regionActions} onAccessibilityAction={({ nativeEvent }) => changeRegion('row', nativeEvent.actionName)}>
          Row {row + 1}
        </Text>
        <Text accessible accessibilityRole="adjustable" accessibilityLabel="Region column, left to right"
          accessibilityValue={{ text: fine ? `Column ${column + 1} of ${side}` : columns[column] }}
          accessibilityActions={regionActions} onAccessibilityAction={({ nativeEvent }) => changeRegion('column', nativeEvent.actionName)}>
          Column {fine ? column + 1 : columns[column]}
        </Text>
      </View>
      <Text accessibilityLiveRegion="polite">{touchUp.pending ? 'Updating the cutout…'
        : state.resultIssue === 'failed' ? 'The cutout couldn’t update. Try Undo or Cancel touch-up again.'
        : editIndex === null ? 'Choose a region.'
          : `${fine ? `Row ${row + 1}, column ${column + 1}` : `Region ${columns[column]}${row + 1}`}. ${['Automatic', 'Kept', 'Removed', 'Photo pixels kept', 'Paper shade removed'][touchUp.regions[editIndex] ?? 0]}.`}</Text>
      <View style={styles.actions}>
        <Button label="Keep region" target="adult" disabled={region === null || touchUp.pending} onPress={() => adjust(1)} />
        <Button label="Remove region" target="adult" variant="secondary" disabled={region === null || touchUp.pending} onPress={() => adjust(2)} />
      </View>
      <Button label="Remove paper shade" target="adult" variant="secondary" disabled={region === null || touchUp.pending}
        accessibilityHint="Lifts paper shade in and around this area where it can be separated from the drawing."
        onPress={() => adjust(4)} />
      <Button label="Keep photo pixels" target="adult" variant="quiet" disabled={region === null || touchUp.pending}
        accessibilityHint="Keeps this square of the photo, including any paper behind the mark."
        onPress={() => adjust(3)} />
      <View style={styles.actions}>
        <Button label="Undo" target="adult" variant="secondary" disabled={!touchUp.undo.length || touchUp.pending}
          onPress={() => { if (flow?.undoTouchUp()) setOriginal(false) }} />
        <Button label="Done touching up" target="adult" disabled={touchUp.pending || state.resultIssue === 'failed'} onPress={() => flow?.finishTouchUp()} />
      </View>
      <Button label="Cancel touch-up" target="adult" variant="quiet" disabled={touchUp.pending} onPress={() => flow?.finishTouchUp(true)} />
    </> : state.resultEditable && (state.resultPreview || state.resultIssue === 'empty') && !touchUp.pending && (
      <Button label="Touch up cutout" target="adult" variant="secondary" disabled={state.saving} onPress={() => {
        setOriginal(false)
        setRegion(0)
        setFocus(null)
        setFine(false)
        flow?.openTouchUp()
      }} />
    )}
  </>
}

const styles = StyleSheet.create({
  preview: { alignSelf: 'center', borderRadius: 16, overflow: 'hidden', backgroundColor: '#CDECF2' },
  canvas: { position: 'absolute', transformOrigin: 'top left' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 },
  selection: { position: 'absolute', borderWidth: 2, borderColor: '#06485B', backgroundColor: '#A5E6F055' },
})
