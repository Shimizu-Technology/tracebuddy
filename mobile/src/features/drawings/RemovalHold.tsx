import { Platform, Pressable } from 'react-native'
import type { PressableProps } from 'react-native'

/**
 * The 1.x buttons that open the grown-up check: a deliberate hold, or the activate action that VoiceOver, TalkBack, Switch
 * Control and keyboards use. A tap does nothing. On the web, where a keyboard can't hold a button, a click opens it.
 */
export function RemovalHold({ onOpen, disabled, ...props }: Omit<PressableProps, 'onPress' | 'onLongPress'> & { onOpen: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      {...props}
      disabled={disabled}
      accessibilityState={{ disabled: Boolean(disabled) }}
      accessibilityHint="Opens a question for grown-ups."
      accessibilityActions={disabled ? [] : [{ name: 'activate' }]}
      onAccessibilityAction={({ nativeEvent }) => { if (!disabled && nativeEvent.actionName === 'activate') onOpen() }}
      delayLongPress={1500}
      onLongPress={onOpen}
      onPress={() => { if (Platform.OS === 'web') onOpen() }}
    />
  )
}
