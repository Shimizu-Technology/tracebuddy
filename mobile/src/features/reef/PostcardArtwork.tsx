import { Image } from 'expo-image'
import { useEffect, useState } from 'react'
import { View } from 'react-native'

import { paperReviewModule } from '../../../modules/tracebuddy-ar/src/TraceBuddyPaperReview'
import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { Text } from '../../ui/Text'

export function PostcardArtwork({ card, side }: { card: ReefPostcard; side: number }) {
  const { id, checksum } = card
  const key = id + checksum
  const [loaded, setLoaded] = useState<{ key: string; uri: string | null }>()
  useEffect(() => {
    let active = true
    const api = paperReviewModule
    if (api?.readPostcardURL) void api.readPostcardURL(id, checksum)
      .then((uri) => { if (active) setLoaded({ key, uri }) })
      .catch(() => { if (active) setLoaded({ key, uri: null }) })
    return () => { active = false }
  }, [checksum, id, key])

  const current = loaded?.key === key ? loaded : undefined
  const style = { width: side, height: side }
  if (!current?.uri) return <View style={style}>
    {current && <Text accessibilityLiveRegion="polite">This postcard couldn’t open.</Text>}
  </View>

  return <Image key={key} source={{ uri: current.uri }} contentFit="contain" cachePolicy="none" style={style}
    accessible accessibilityRole="image" accessibilityLabel="Paper postcard"
    onError={() => setLoaded((before) => before?.key === key ? { key, uri: null } : before)} />
}
