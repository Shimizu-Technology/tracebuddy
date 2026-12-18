import { StyleSheet, View } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import { Button } from '../../ui/Button'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'

type Props = {
  message: string
  /** While true the notice stays where it is with a disabled button of the same size, so focus and layout don't jump. */
  retrying: boolean
  onRetry: () => void
  card?: boolean
  style?: StyleProp<ViewStyle>
}

// Something could not be read. Says so plainly and offers Try again in place.
export function RetryNotice({ message, retrying, onRetry, card, style }: Props) {
  return (
    <View style={[styles.notice, card && styles.card, style]}>
      <Text variant="body" accessibilityLiveRegion="polite" style={card && styles.bold}>{message}</Text>
      {/* The button keeps its size while it says Trying again, so nothing around it moves. */}
      <Button label={retrying ? 'Trying again' : 'Try again'} reserveLabel="Trying again" target="adult" variant="secondary"
        disabled={retrying} onPress={onRetry} />
    </View>
  )
}

const styles = StyleSheet.create({
  notice: { gap: theme.space.sm, alignItems: 'flex-start' },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius.tile, padding: theme.space.md, ...theme.floatingShadow },
  bold: { fontFamily: theme.fontFamily[800] },
})
