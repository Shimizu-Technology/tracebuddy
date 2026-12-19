import { StyleSheet, View } from 'react-native'

import { brushSizes } from '../../../practiceStorageModel'
import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { PressTarget } from '../../ui/PressTarget'
import { theme } from '../../ui/theme'

/** The four brush sizes, as dots in the color being used. */
export function BrushSizes({ session, disabled, floating, onSize }: {
  session: SavedPracticeSession
  disabled?: boolean
  /** Over the picture, opened from the Size tool, instead of in the toolbar. */
  floating?: boolean
  onSize: (size: number) => void
}) {
  return (
    <View style={[styles.sizes, floating && styles.floating]}>
      {brushSizes.map(({ label, value }, index) => (
        <PressTarget key={value} disabled={disabled} onPress={() => onSize(value)}
          accessibilityLabel={`${label} brush size`}
          selected={session.markerWidth === value}
          style={[styles.size, session.markerWidth === value && styles.selected]}>
          <SizeDot diameter={theme.crayon.sizeDots[index]} color={session.markerColor} />
        </PressTarget>
      ))}
    </View>
  )
}

export function SizeDot({ diameter, color }: { diameter: number; color: string }) {
  return <View style={[styles.dot, { width: diameter, height: diameter, backgroundColor: color }]} />
}

const styles = StyleSheet.create({
  sizes: { flexDirection: 'row', alignSelf: 'center', borderRadius: theme.radius.full, backgroundColor: theme.colors.surface },
  floating: { borderRadius: theme.radius.tile, ...theme.floatingShadow },
  size: { width: theme.target.child, height: theme.target.child, borderRadius: theme.radius.full, alignItems: 'center', justifyContent: 'center' },
  selected: { backgroundColor: theme.pastels.peach },
  dot: { borderRadius: theme.radius.full, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.crayon.shading },
})
