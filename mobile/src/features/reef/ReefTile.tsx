import { router } from 'expo-router'
import { Pressable, StyleSheet, View } from 'react-native'

import { reefEnabled } from '../../devKit'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { ReefTurtle } from './ReefIllustration'

export function ReefTile() {
  if (!reefEnabled) return null
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="The reef" onPress={() => router.push('/reef')} style={styles.tile}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <ReefTurtle width={82} height={58} />
      </View>
      <Text variant="heading" style={styles.label}>The reef</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  tile: {
    minHeight: theme.target.child,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.space.md,
    paddingHorizontal: theme.space.lg,
    paddingVertical: theme.space.sm,
    borderRadius: theme.radius.tile,
    backgroundColor: theme.pastels.sky,
  },
  label: { flexShrink: 1, fontFamily: theme.fontFamily[800] },
})
