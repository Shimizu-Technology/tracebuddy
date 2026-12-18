import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert } from 'react-native'

import { readArtistLevel, writeArtistLevel } from '../../data/artistLevel'
import type { ArtLevel } from '../../data/catalog'
import { homeStyle, layoutStyle, pictureOpening } from './homeModel'
import { createPreferenceReader, loadingReading, readyValue } from './preferenceReader'
import type { PreferenceReading } from './preferenceReader'

// The household's Who's drawing choice, shared by Home, the picture groups and My words. A screen only gets a
// `style` once the stored choice has been read on this visit: a pending or failed read never stands in for
// Simple, and coming back (say from a change in Grown-ups) reads again before anything opens. `layoutStyle`
// keeps the pictures in place meanwhile.
export function useArtistLevel() {
  const [reading, setReading] = useState<PreferenceReading<ArtLevel | null>>(loadingReading)
  const [reader] = useState(() => createPreferenceReader(readArtistLevel, setReading))
  const mounted = useRef(true)
  const saving = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useFocusEffect(useCallback(() => reader.focus(), [reader]))

  const choose = useCallback(async (level: ArtLevel) => {
    const initial = reader.reading()
    if (saving.current || readyValue(initial) !== null) return
    saving.current = true
    try {
      await writeArtistLevel(level)
      if (mounted.current && reader.reading() === initial) reader.commit(level)
    } catch {
      if (mounted.current) Alert.alert('Could not save your choice', 'Try choosing an artist again.')
    } finally {
      saving.current = false
    }
  }, [reader])

  return {
    reading,
    style: homeStyle(reading),
    layoutStyle: layoutStyle(reading),
    opening: pictureOpening(reading),
    needsChoice: readyValue(reading) === null,
    retry: reader.retry,
    choose,
  }
}
