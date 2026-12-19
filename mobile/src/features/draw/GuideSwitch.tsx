import { StyleSheet } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { Icon } from '../../ui/Icon'
import { EyeIcon, EyeSlashIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { guideName } from './guideVisibility'

/**
 * Shows or hides the guide. The word stays the same and the icon says which way it is, so the button never changes size
 * or moves. Its text stops growing where it would widen the button and push the other tools out of a 390 pt row.
 */
export function GuideSwitch({ session, disabled, onPress }: { session: SavedPracticeSession; disabled: boolean; onPress: () => void }) {
  const name = guideName(session)
  const hidden = session.guideHidden === true
  return (
    <PressTarget accessibilityLabel={name} accessibilityHint={hidden ? 'Shows it again, just as it was.' : 'Hides it. Your coloring stays.'}
      checked={!hidden} haptic onPress={onPress} disabled={disabled} style={[styles.button, hidden && styles.hidden]}>
      <Icon glyph={hidden ? EyeSlashIcon : EyeIcon} />
      <Text variant="small" numberOfLines={1} maxFontSizeMultiplier={1.15}>{name}</Text>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  button: {
    width: theme.target.child, height: theme.target.child, borderRadius: theme.radius.full,
    alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.surface,
  },
  hidden: { backgroundColor: theme.pastels.peach },
})
