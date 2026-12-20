import { createContext, useContext } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { PictureParams } from '../../data/catalog'
import type { RemovalTarget } from '../drawings/removalFlow'

export type DrawMoreActions = {
  /** The drawing these actions belong to. */
  sessionId: string
  guideOpacity?: number
  /** Says what moving the strength will do while the guide is hidden. */
  guideHint?: string
  onOpacity?: (opacity: number) => void
  onFit: () => void
  /** `paper`: saved, open paper tracing. `stay`: keep the sheet open (nothing happened). `close`: the drawing needs its own screen. */
  onPaper?: () => Promise<{ next: 'paper'; params: PictureParams } | { next: 'stay' | 'close' | 'retry' }>
  /** Holds the page still for the grown-up check and says what Start over would take away. `endStartOver` lets go of it. */
  startOver: () => Promise<RemovalTarget>
  endStartOver: () => void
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
