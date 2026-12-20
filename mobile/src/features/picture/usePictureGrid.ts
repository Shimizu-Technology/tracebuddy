import { useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { theme } from '../../ui/theme'

// `availableWidth`: the measured width of the list, when something beside it (Home's side rail) takes room.
export function usePictureGrid(availableWidth?: number) {
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const contentWidth = availableWidth ?? width - insets.left - insets.right
  const columns = contentWidth >= theme.layout.fourColumns ? 4 : contentWidth >= theme.layout.threeColumns ? 3 : 2
  const tileWidth = Math.floor((contentWidth - theme.space.lg * 2 - theme.space.md * (columns - 1)) / columns)
  return { contentWidth, fontScale, columns, tileWidth }
}
