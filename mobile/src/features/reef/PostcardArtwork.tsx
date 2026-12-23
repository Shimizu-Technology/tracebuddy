import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'

import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import { postcardBlocked } from '../../data/paperQuarantine'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { reefCutoutEnabled, reefPaperEnabled } from '../../devKit'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

export const blockedPostcardLabel = 'A paper drawing'

/** The only place a postcard's pixels are read. Paper off or a quarantined version gets a placeholder, never the file (#248). */
/** `hidden`: the postcard's drawing is in Recently Deleted, so its picture stays hidden too. */
export function PostcardArtwork({ card, side, hidden = false, placeholder = blockedPostcardLabel }: { card: ReefPostcard; side: number; hidden?: boolean; placeholder?: string }) {
  const { id, checksum, kind } = card
  const key = id + checksum + (kind ?? 'postcard')
  const blocked = hidden || (kind === 'cutout' && !reefCutoutEnabled) || postcardBlocked(card, reefPaperEnabled)
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>()
  useEffect(() => {
    if (blocked) return
    let active = true
    const api = paperReviewModule
    const request = kind === 'cutout' ? api?.readCutoutURL?.(id, checksum) : api?.readPostcardURL?.(id, checksum)
    if (request) void request
      .then((uri) => { if (active) setLoaded({ key, uri }) })
      .catch(() => { if (active) setLoaded({ key, uri: null }) })
    return () => { active = false }
  }, [blocked, checksum, id, key, kind])

  const style = { width: side, height: side }
  if (blocked) return <View style={[style, styles.placeholder]} accessible accessibilityRole="image" accessibilityLabel={placeholder}>
    <Text tone="muted" variant={side < 120 ? 'small' : 'label'} style={styles.center}>{placeholder}</Text>
  </View>

  const current = loaded?.key === key ? loaded : undefined
  if (!current?.uri) return <View style={style}>
    {current && <Text accessibilityLiveRegion="polite">{`This ${kind ?? 'postcard'} couldn’t open.`}</Text>}
  </View>

  return <Image key={key} source={{ uri: current.uri }} contentFit="contain" cachePolicy="none" style={style}
    accessible accessibilityRole="image" accessibilityLabel={kind === 'cutout' ? 'Paper drawing cutout' : 'Paper postcard'}
    onError={() => setLoaded((before) => before?.key === key ? { key, uri: null } : before)} />
}

const styles = StyleSheet.create({
  placeholder: {
    alignItems: 'center', justifyContent: 'center', padding: theme.space.sm,
    borderRadius: theme.radius.tile, borderWidth: 2, borderStyle: 'dashed', borderColor: theme.colors.muted, backgroundColor: theme.colors.surface,
  },
  center: { textAlign: 'center' },
})
