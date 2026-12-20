import { createContext, useContext } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { PictureParams } from '../../data/catalog'

export type DrawMoreActions = {
  guideOpacity?: number
  /** Says what moving the strength will do while the guide is hidden. */
  guideHint?: string
  onOpacity?: (opacity: number) => void
  onFit: () => void
  /** `paper`: saved, open paper tracing. `stay`: keep the sheet open (nothing happened). `close`: the drawing needs its own screen. */
  onPaper?: () => Promise<{ next: 'paper'; params: PictureParams } | { next: 'stay' | 'close' | 'retry' }>
  onClear: () => Promise<boolean>
}

export const DrawMoreContext = createContext<{
  more: DrawMoreActions | null
  setMore: Dispatch<SetStateAction<DrawMoreActions | null>>
} | null>(null)

export function useDrawMore() {
  const state = useContext(DrawMoreContext)
  if (!state) throw new Error('Drawing tools need the draw controls provider')
  return state
}
