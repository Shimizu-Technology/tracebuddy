import { useEffect, useState } from 'react'

import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { postcardBlocked } from '../../data/paperQuarantine'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { reefCutoutEnabled, reefPaperEnabled } from '../../devKit'

/**
 * The only place a postcard's pixels are read. Paper off or a quarantined version is never opened (#248). `uri` is undefined
 * while it opens and null when it couldn't. `hidden`: its drawing is in Recently Deleted, so its picture stays hidden too.
 */
export function usePostcardPixels(card: ReefPostcard | undefined, hidden = false): { blocked: boolean; uri?: string | null } {
  const { id, checksum, kind } = card ?? {}
  const key = card && card.id + card.checksum + (kind ?? 'postcard')
  const blocked = !card || hidden || (kind === 'cutout' && !reefCutoutEnabled) || postcardBlocked(card, reefPaperEnabled)
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>()
  useEffect(() => {
    if (blocked || !id || !checksum || !key) return
    let active = true
    const api = paperReviewModule
    const request = kind === 'cutout' ? api?.readCutoutURL?.(id, checksum) : api?.readPostcardURL?.(id, checksum)
    if (request) void request
      .then((uri) => { if (active) setLoaded({ key, uri }) })
      .catch(() => { if (active) setLoaded({ key, uri: null }) })
    return () => { active = false }
  }, [blocked, checksum, id, key, kind])
  return { blocked, uri: !blocked && loaded?.key === key ? loaded?.uri : undefined }
}
