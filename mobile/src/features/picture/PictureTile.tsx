import { router } from 'expo-router'
import { StyleSheet, View } from 'react-native'

import { paramsForPicture } from '../../data/catalog'
import type { Picture } from '../../data/catalog'
import { Icon } from '../../ui/Icon'
import { HeartIcon } from '../../ui/icons'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { PictureOpening } from '../home/homeModel'
import type { Favorites } from '../home/useFavorites'
import { PictureArt } from './PictureArt'
import { picturePastel } from './picturePastel'

type Props = {
  picture: Picture
  width: number
  favorites: Pick<Favorites, 'isFavorite' | 'canChange' | 'setFavorite'>
  /** Whether the household's style is confirmed, so the tile opens the right version. Defaults to ready. */
  opening?: PictureOpening
}

export function PictureTile({ picture, width, favorites, opening = 'ready' }: Props) {
  const favorite = favorites.isFavorite(picture.id)
  // Long-press and the VoiceOver action exist only once this visit's saved list is known. Each asks for the
  // opposite of the heart the person can see, so a repeat or a late tap can't flip it back.
  const canChange = favorite !== undefined && favorites.canChange(picture.id)
  const change = () => { if (favorite !== undefined) favorites.setFavorite(picture.id, !favorite) }
  return (
    <PressTarget
      style={[styles.tile, { width, backgroundColor: theme.pastels[picturePastel[picture.category]] }]}
      accessibilityLabel={favorite ? `${picture.name}, favorite` : picture.name}
      accessibilityHint={canChange ? 'Long-press to change favorite' : undefined}
      accessibilityActions={canChange ? [{ name: 'favorite', label: favorite ? 'Remove favorite' : 'Add favorite' }] : []}
      onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === 'favorite') change() }}
      onLongPress={canChange ? change : undefined}
      // While the style is being checked again a tap waits in place (it would open the old style); after a
      // failed check the tile is disabled beside Try again.
      disabled={opening === 'blocked'}
      onPress={() => { if (opening === 'ready') router.push({ pathname: '/picture/[id]', params: paramsForPicture(picture) }) }}
    >
      <PictureArt picture={picture} />
      {favorite && <View style={styles.favoriteMark}><Icon glyph={HeartIcon} /></View>}
      <Text variant="body" style={styles.bold}>{picture.name}</Text>
    </PressTarget>
  )
}

const styles = StyleSheet.create({
  tile: { position: 'relative', borderRadius: theme.radius.tile, padding: theme.space.md, gap: theme.space.sm, minHeight: theme.target.child },
  favoriteMark: { position: 'absolute', top: theme.space.md, right: theme.space.md, backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.full, padding: theme.space.xs },
  bold: { fontFamily: theme.fontFamily[800] },
})
