import { Image } from 'expo-image'

import type { ReefPostcard } from '../../data/reefPostcardRecord'

export function PostcardArtwork({ card, side }: { card: ReefPostcard; side: number }) {
  return <Image source={{ uri: 'data:image/png;base64,' + card.png }} contentFit="contain" cachePolicy="none"
    style={{ width: side, height: side }} accessible accessibilityRole="image" accessibilityLabel="Paper postcard" />
}
