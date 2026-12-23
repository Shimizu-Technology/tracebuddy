import { Image } from 'expo-image'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'

import type { ReefPostcard } from '../../data/reefPostcardRecord'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { usePostcardPixels } from './usePostcardPixels'

export const blockedPostcardLabel = 'A paper drawing'

/** A blocked card gets a placeholder, never the file. */
export function PostcardArtwork({ card, side, hidden = false, placeholder = blockedPostcardLabel }: { card: ReefPostcard; side: number; hidden?: boolean; placeholder?: string }) {
  const { id, checksum, kind } = card
  const key = id + checksum + (kind ?? 'postcard')
  const { blocked, uri } = usePostcardPixels(card, hidden)
  const [broken, setBroken] = useState<string>()

  const style = { width: side, height: side }
  if (blocked) return <View style={[style, styles.placeholder]} accessible accessibilityRole="image" accessibilityLabel={placeholder}>
    <Text tone="muted" variant={side < 120 ? 'small' : 'label'} style={styles.center}>{placeholder}</Text>
  </View>

  if (!uri || broken === key) return <View style={style}>
    {uri !== undefined && <Text accessibilityLiveRegion="polite">{`This ${kind ?? 'postcard'} couldn’t open.`}</Text>}
  </View>

  return <Image key={key} source={{ uri }} contentFit="contain" cachePolicy="none" style={style}
    accessible accessibilityRole="image" accessibilityLabel={kind === 'cutout' ? 'Paper drawing cutout' : 'Paper postcard'}
    onError={() => setBroken(key)} />
}

const styles = StyleSheet.create({
  placeholder: {
    alignItems: 'center', justifyContent: 'center', padding: theme.space.sm,
    borderRadius: theme.radius.tile, borderWidth: 2, borderStyle: 'dashed', borderColor: theme.colors.muted, backgroundColor: theme.colors.surface,
  },
  center: { textAlign: 'center' },
})
