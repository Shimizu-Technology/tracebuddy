import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert } from 'react-native'
import type { PreferenceSnapshot } from '../../data/favoritePreference'
import { artFavoritePreference } from '../../data/nativeStorage'
import { createPreferenceReader, loadingReading, shownValue } from './preferenceReader'
import type { PreferenceReading } from './preferenceReader'

const none: readonly string[] = []

export type Favorites = {
  status: PreferenceReading<unknown>['status']
  /** `undefined` when there is nothing trustworthy to draw: before the first read and after a failed one.
   *  While a refocus read runs it is the last known heart, for layout only. */
  isFavorite: (id: string) => boolean | undefined
  /** True only once this visit's read has answered and while this heart is not already saving. */
  canChange: (id: string) => boolean
  /** True while this subject's heart is being saved. */
  isSaving: (id: string) => boolean
  /** Adds or removes, as asked. Ignored unless `canChange`. */
  setFavorite: (id: string, favorite: boolean) => void
  retry: () => void
  /** The favorites to show on a shelf: the same trust rules as `isFavorite`. */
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
  // A failed read shows nothing it can't vouch for: another screen may have changed these hearts.
  const shown = reading.status === 'failed' || reading.status === 'retrying' ? undefined : shownValue(reading)
  const ids = shown ? shown.value.value : none
  const setFavorite = useCallback((id: string, favorite: boolean) => {
    // A tap before this visit's list is known, or a second tap while the first is saving, does nothing.
    if (reader.reading().status !== 'ready' || savingNow.current.has(id)) return
    savingNow.current.add(id)
    setSaving(new Set(savingNow.current))
    void artFavoritePreference.set(id, favorite).then((next) => {
      if (!mounted.current) return
      // Applied only over an older answer. If the screen is reading again, that read was queued after this
      // save (and after any other screen's change), so it is the one to trust.
      const current = reader.reading()
      if (current.status === 'ready' && next.revision > current.value.revision) reader.commit(next)
    }).catch(() => {
      if (mounted.current) Alert.alert('Could not save favorites', 'Try again in a moment.')
    }).finally(() => {
      savingNow.current.delete(id)
      if (mounted.current) setSaving(new Set(savingNow.current))
    })
  }, [reader])

  return {
    status: reading.status,
    isFavorite: (id) => shown ? ids.includes(id) : undefined,
    canChange: (id) => ready && !saving.has(id),
    isSaving: (id) => saving.has(id),
    setFavorite,
    retry: reader.retry,
    ids,
  }
}
