import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { View } from 'react-native'

import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { reefCutoutEnabled } from '../../devKit'
import { Text } from '../../ui/Text'

export function PostcardArtwork({ card, side }: { card: ReefPostcard; side: number }) {
  const { id, checksum, kind } = card
  const hidden = kind === 'cutout' && !reefCutoutEnabled
  const key = id + checksum + (kind ?? 'postcard')
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>()
  useEffect(() => {
    let active = true
    const api = paperReviewModule
    const request = hidden ? undefined : kind === 'cutout' ? api?.readCutoutURL?.(id, checksum) : api?.readPostcardURL?.(id, checksum)
    if (request) void request
      .then((uri) => { if (active) setLoaded({ key, uri }) })
      .catch(() => { if (active) setLoaded({ key, uri: null }) })
    return () => { active = false }
  }, [checksum, hidden, id, key, kind])

  const current = loaded?.key === key ? loaded : undefined
  const style = { width: side, height: side }
  if (hidden) return <View style={style}><Text>Cutout unavailable</Text></View>
  if (!current?.uri) return <View style={style}>
    {current && <Text accessibilityLiveRegion="polite">{`This ${kind ?? 'postcard'} couldn’t open.`}</Text>}
  </View>

  return <Image key={key} source={{ uri: current.uri }} contentFit="contain" cachePolicy="none" style={style}
    accessible accessibilityRole="image" accessibilityLabel={kind === 'cutout' ? 'Paper drawing cutout' : 'Paper postcard'}
    onError={() => setLoaded((before) => before?.key === key ? { key, uri: null } : before)} />
}
