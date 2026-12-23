export const cutoutGridSize = 12
export const cutoutRegionCount = cutoutGridSize ** 2

export type CutoutEdit = 0 | 1 | 2 | 3
type Change = { region: number; before: CutoutEdit }
type Draft = { regions: readonly CutoutEdit[]; undo: readonly Change[] }

export type CutoutTouchUp = Draft & { checkpoint: Draft | null; pending: boolean }

export const freshCutoutTouchUp = (): CutoutTouchUp => ({
  regions: Array<CutoutEdit>(cutoutRegionCount).fill(0), undo: [], checkpoint: null, pending: false,
})

export function changeCutoutRegion(draft: CutoutTouchUp, region: number, edit: CutoutEdit): CutoutTouchUp | null {
  const before = draft.regions[region]
  if (before === undefined || before === edit) return null
  const regions = [...draft.regions]
  regions[region] = edit
  return { ...draft, regions, undo: [...draft.undo.slice(1 - cutoutRegionCount), { region, before }] }
}

export function undoCutoutRegion(draft: CutoutTouchUp): CutoutTouchUp | null {
  const last = draft.undo.at(-1)
  if (!last) return null
  const regions = [...draft.regions]
  regions[last.region] = last.before
  return { ...draft, regions, undo: draft.undo.slice(0, -1) }
}

export function cutoutRegionAt(x: number, y: number): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1 || y > 1) return null
  const index = (value: number) => Math.min(cutoutGridSize - 1, Math.floor(value * cutoutGridSize))
  return index(y) * cutoutGridSize + index(x)
}
