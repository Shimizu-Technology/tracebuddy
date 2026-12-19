import { StyleSheet } from 'react-native'
import type { StyleProp, ViewStyle } from 'react-native'

import type { SavedPracticeSession } from '../../../practiceStorageModel'
import { EyeIcon, EyeSlashIcon } from '../../ui/icons'
import { theme } from '../../ui/theme'
import { guideName } from './guideVisibility'
import { ToolButton } from './ToolButton'

/** Shows or hides the guide. The word stays the same and the icon says which way it is. */
export function GuideSwitch({ session, disabled, onPress, style }: {
  session: SavedPracticeSession; disabled: boolean; onPress: () => void; style?: StyleProp<ViewStyle>
}) {
  const hidden = session.guideHidden === true
  return (
    <ToolButton glyph={hidden ? EyeSlashIcon : EyeIcon} label={guideName(session)} checked={!hidden}
      accessibilityHint={hidden ? 'Shows it again, just as it was.' : 'Hides it. Your coloring stays.'}
      haptic onPress={onPress} disabled={disabled} style={[style, hidden && styles.hidden]} />
  )
}

const styles = StyleSheet.create({
  hidden: { backgroundColor: theme.pastels.peach },
})
