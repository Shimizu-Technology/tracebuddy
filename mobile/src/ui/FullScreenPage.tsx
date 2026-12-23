import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { theme } from './theme'

/**
 * A page shown over the app. Its views are not inside the app's safe area provider on iOS, so SafeAreaView adds no space
 * there and the title sits under the clock. The insets themselves still come through.
 */
export function FullScreenPage({ children }: { children: ReactNode }) {
  const { top, bottom, left, right } = useSafeAreaInsets()
  return <View style={[styles.page, { paddingTop: top, paddingBottom: bottom, paddingLeft: left, paddingRight: right }]}>{children}</View>
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: theme.colors.background },
})
