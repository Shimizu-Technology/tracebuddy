import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert } from 'react-native'
import type { PreferenceSnapshot } from '../../data/favoritePreference'
import { artFavoritePreference } from '../../data/nativeStorage'
import { createPreferenceReader, loadingReading } from './preferenceReader'
import type { PreferenceReading } from './preferenceReader'

const none: readonly string[] = []

export type Favorites = {
  status: PreferenceReading<unknown>['status']
  /** `undefined` until the saved list has been read, so no heart is drawn from a guess. */
  isFavorite: (id: string) => boolean | undefined
  /** True while this subject's heart is being saved. */
  isSaving: (id: string) => boolean
  /** Adds or removes, as asked. Ignored until favorites are known and while the same heart is saving. */
  setFavorite: (id: string, favorite: boolean) => void
  retry: () => void
  ids: readonly string[]
}

export function useFavorites(): Favorites {
  const [reading, setReading] = useState<PreferenceReading<PreferenceSnapshot<string[]>>>(loadingReading)
  const [reader] = useState(() => createPreferenceReader(artFavoritePreference.read, setReading))
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set())
  const savingNow = useRef(new Set<string>())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useFocusEffect(useCallback(() => reader.focus(), [reader]))

  const ready = reading.status === 'ready'
  const ids = ready ? reading.value.value : none
  const setFavorite = useCallback((id: string, favorite: boolean) => {
    // A tap before the list is known, or a second tap while the first is saving, does nothing.
    if (reader.reading().status !== 'ready' || savingNow.current.has(id)) return
    savingNow.current.add(id)
    setSaving(new Set(savingNow.current))
    void artFavoritePreference.set(id, favorite).then((next) => {
      if (!mounted.current) return
      const current = reader.reading()
      if (current.status !== 'ready' || next.revision > current.value.revision) reader.commit(next)
    }).catch(() => {
      if (mounted.current) Alert.alert('Could not save favorites', 'Try again in a moment.')
    }).finally(() => {
      savingNow.current.delete(id)
      if (mounted.current) setSaving(new Set(savingNow.current))
    })
  }, [reader])

  return {
    status: reading.status,
    isFavorite: (id) => ready ? ids.includes(id) : undefined,
    isSaving: (id) => saving.has(id),
    setFavorite,
    retry: reader.retry,
    ids,
  }
}
