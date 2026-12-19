import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native'
import { Redirect, router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { StackActions } from 'expo-router/build/react-navigation/routers'

import { drawingLessonForPicture } from '../../../../shared/lessons/drawingLessons'
import { blankPictureId } from '../../data/blankPage'
import { isBlankPicture, pictureLevels, resolvePicture } from '../../data/catalog'
import type { ArtLevel, PictureParams } from '../../data/catalog'
import { parseModePreference, serializeModePreference } from '../../data/localSettings'
import { readLocalSetting, writeLocalSetting } from '../../data/nativeStorage'
import { modePreferenceKey } from '../../data/storageKeys'
import { Icon } from '../../ui/Icon'
import { PencilSimpleIcon } from '../../ui/icons'
import { Button } from '../../ui/Button'
import { PressTarget } from '../../ui/PressTarget'
import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import { PictureArt } from './PictureArt'
import { PictureModeIllustration } from './PictureModeIllustration'
import { keepDrawingImages } from '../../data/drawingImageFiles'
import { readPictureLine } from '../../data/usePictureLine'
import { lessonDestination } from '../learn/lessonPractice'
import { photoHandoff } from '../paper/usePhotoLease'
import { picturePastel } from './picturePastel'

const modes = [
  { id: 'camera', label: 'On paper', pastel: theme.pastels.sky },
  { id: 'screen', label: 'On the screen', pastel: theme.pastels.peach },
] as const

export default function PictureSheet() {
  const params = useLocalSearchParams<PictureParams>()
  const navigation = useNavigation()
  const [level, setLevel] = useState<ArtLevel | undefined>(params.level)
  const [lastMode, setLastMode] = useState<'camera' | 'screen'>()
  const navigating = useRef(false)
  const focused = useRef(false)
  const { height, fontScale } = useWindowDimensions()
  const picture = resolvePicture({ ...params, level })
  const lesson = picture && drawingLessonForPicture(picture.id, picture.level)
  const levels = picture?.level ? pictureLevels(picture.id) : []
  const photoUri = picture?.uploadedImage?.uri

  // Start reading the guide while the sheet is open so Draw and Paper open straight to it.
  const line = picture?.line
  useEffect(() => {
    if (line?.kind === 'asset') void readPictureLine(line)
  }, [line])

  useEffect(() => {
    if (!photoUri) return
    const release = keepDrawingImages([photoUri])
    return () => { void release() }
  }, [photoUri])

  useFocusEffect(useCallback(() => {
    focused.current = true
    navigating.current = false
    return () => { focused.current = false }
  }, []))

  useEffect(() => {
    let active = true
    void readLocalSetting(modePreferenceKey).then((raw) => {
      if (raw && active) setLastMode(parseModePreference(raw, false) === 'screen' ? 'screen' : 'camera')
    }).catch(() => undefined)
    return () => { active = false }
  }, [])

  async function openMode(mode: typeof modes[number]['id']) {
    if (!picture || navigating.current) return
    navigating.current = true
    const next = { ...params, level: picture.level }
    try {
      await writeLocalSetting(modePreferenceKey, () => serializeModePreference(mode), () => true)
      setLastMode(mode)
    } catch {
      Alert.alert('Could not remember this choice', 'You can still open the picture.')
    }
    if (!focused.current) return
    if (mode === 'camera') {
      // On paper takes the sheet's place so closing it returns to the picture picker.
      photoHandoff.handOff(photoUri)
      navigation.dispatch(StackActions.replace('paper', { screen: '[id]', params: next }))
    } else router.replace({ pathname: '/draw/[id]', params: next })
  }

  if (isBlankPicture(picture)) return <Redirect href={{ pathname: '/draw/[id]', params: { id: blankPictureId } }} />
  if (!picture) return (
    <View style={styles.content}>
      <Text variant="heading">This picture could not open.</Text>
      <Button label="Back" onPress={() => router.back()} />
    </View>
  )

  const stacked = fontScale >= theme.layout.stackedHeaderFontScale
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={[styles.preview, { width: Math.min(theme.layout.picturePreviewMax, height * (lesson ? 0.19 : 0.255)), backgroundColor: theme.pastels[picturePastel[picture.category]] }]}>
        <PictureArt picture={picture} />
      </View>
      <Text accessibilityRole="header" variant="title" style={styles.title}>{picture.name}</Text>
      {levels.length === 2 && (
        <View style={[styles.levels, stacked && styles.stacked]}>
          {levels.map((option) => (
            <PressTarget key={option} accessibilityLabel={option === 'simple' ? 'Simple' : 'Detailed'}
              selected={picture.level === option} style={[styles.level, picture.level === option && styles.selectedLevel]}
              onPress={() => setLevel(option)}>
              <Text style={[styles.bold, picture.level === option && styles.selectedText]}>
                {option === 'simple' ? 'Simple' : 'Detailed'}
              </Text>
            </PressTarget>
          ))}
        </View>
      )}
      {!lesson && <Text tone="muted" style={styles.title}>How do you want to draw?</Text>}
      <View style={[styles.choices, stacked && styles.stacked]}>
        {modes.map(({ id, label, pastel }) => (
          <PressTarget key={id} onPress={() => void openMode(id)}
            accessibilityLabel={label} accessibilityHint={lastMode === id ? 'Last used' : undefined}
            style={[styles.choice, lesson && styles.compactChoice, lastMode === id && styles.lastMode]}>
            <View style={[styles.modeIcon, { backgroundColor: pastel }]}>
              <PictureModeIllustration mode={id} height={lesson ? 60 : undefined} />
            </View>
            <Text variant={lesson ? 'label' : 'body'} style={styles.title}>{label}</Text>
          </PressTarget>
        ))}
        {lesson && (
          <PressTarget accessibilityLabel="Learn to draw this" style={[styles.choice, styles.compactChoice, styles.lessonChoice]}
            onPress={() => {
              if (navigating.current) return
              navigating.current = true
              router.replace(lessonDestination(lesson))
            }}>
            <View style={[styles.modeIcon, styles.lessonIcon]}><Icon glyph={PencilSimpleIcon} size={32} /></View>
            <Text variant="label" style={styles.title}>Learn to draw this</Text>
          </PressTarget>
        )}
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { gap: theme.space.md, padding: theme.space.lg, paddingTop: theme.space.xl,
    width: '100%', maxWidth: theme.sample.maxContentWidth, alignSelf: 'center' },
  preview: { alignSelf: 'center', borderRadius: theme.radius.sheet },
  title: { textAlign: 'center', fontFamily: theme.fontFamily[800] },
  bold: { fontFamily: theme.fontFamily[800], textAlign: 'center' },
  levels: { flexDirection: 'row', padding: theme.space.xs, gap: theme.space.xs, borderRadius: theme.radius.tile, backgroundColor: theme.colors.background },
  level: {
    minHeight: theme.target.child, minWidth: theme.target.child, padding: theme.space.sm,
    flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: theme.space.lg,
  },
  selectedLevel: { backgroundColor: theme.colors.ink },
  selectedText: { color: theme.colors.surface },
  choices: { flexDirection: 'row', gap: theme.space.md },
  stacked: { flexDirection: 'column' },
  choice: {
    flex: 1, gap: theme.space.md, padding: theme.space.md, minHeight: theme.target.child,
    alignItems: 'center', justifyContent: 'center', borderRadius: theme.radius.tile,
    borderColor: theme.colors.hairline, borderWidth: theme.border.emphasis, backgroundColor: theme.colors.background,
  },
  compactChoice: { padding: theme.space.sm, gap: theme.space.sm, justifyContent: 'flex-start' },
  lessonChoice: { backgroundColor: theme.pastels.butter },
  lessonIcon: { minHeight: 68, alignItems: 'center', justifyContent: 'center' },
  lastMode: { borderColor: theme.colors.ink, backgroundColor: theme.pastels.peach },
  modeIcon: { width: '100%', borderRadius: theme.space.lg, paddingVertical: theme.space.xs },
})
