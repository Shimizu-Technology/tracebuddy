import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { router } from 'expo-router'

import { CanvasButton } from './CanvasButton'
import { CaretLeftIcon } from './icons'
import { Text } from './Text'
import { theme } from './theme'

export function PageHeader({ title, centered, stacked, floating, trailing, onBack }: {
  title: string
  centered?: boolean
  stacked?: boolean
  /** Over a picture that fills the screen: the title gets its own background, and touches beside it go through. */
  floating?: boolean
  trailing?: ReactNode
  onBack?: () => void
}) {
  return (
    <View pointerEvents={floating ? 'box-none' : 'auto'} style={[styles.row, stacked && styles.stacked]}>
      <CanvasButton glyph={CaretLeftIcon} label="Back" onPress={onBack ?? (() => router.back())} />
      <Text accessibilityRole="header" variant={centered ? 'heading' : 'title'}
        style={[styles.title, centered && styles.centered, stacked && styles.stackedTitle, floating && styles.floatingTitle]}>{title}</Text>
      {trailing}
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, paddingHorizontal: theme.space.lg, paddingBottom: theme.space.sm },
  title: { flex: 1, fontFamily: theme.fontFamily[800] },
  stacked: { flexDirection: 'column', alignItems: 'flex-start' },
  stackedTitle: { flex: 0 },
  floatingTitle: {
    flex: 0, flexShrink: 1, paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm,
    borderRadius: theme.radius.tile, overflow: 'hidden', backgroundColor: theme.colors.surface,
  },
  centered: { textAlign: 'center' },
})
