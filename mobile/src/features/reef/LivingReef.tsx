import { StyleSheet, View } from 'react-native'

import { PostcardArtwork } from './PostcardArtwork'
import { ReefArtwork } from './ReefArtwork'
import type { LivingReefProps } from './reefResident'
import { ReefWater } from './ReefIllustration'

/** Where there is no Skia, the reef is a still picture. The apps use LivingReef.native.tsx. */
export function LivingReef({ width, height, side, residents }: LivingReefProps) {
  return (
    <View pointerEvents="none" style={{ width, height }}>
      <View style={StyleSheet.absoluteFill}><ReefWater /></View>
      {residents.slice(-2).map((resident, slot) => (
        <View key={resident.id} style={{
          position: 'absolute', top: (height - side) / 2,
          left: width * (slot === 0 ? 0.28 : 0.72) - side / 2,
        }}>
          {resident.kind === 'drawing' ? <ReefArtwork appearance={resident.appearance} side={side} />
            : <PostcardArtwork card={resident.card} side={side} />}
        </View>
      ))}
    </View>
  )
}
