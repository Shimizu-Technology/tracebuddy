import type { ArtLevel } from './catalog'
import { queueDrawingPreferencesOperation, readLocalSetting, writeLocalSetting } from './nativeStorage'
import { whoIsDrawingKey } from './storageKeys'

export async function readArtistLevel(): Promise<ArtLevel | null> {
  // A returning screen must see the outcome of a pending choice in Grown-ups.
  const value = await queueDrawingPreferencesOperation(() => readLocalSetting(whoIsDrawingKey))
  return value === 'simple' || value === 'detailed' ? value : null
}

export function writeArtistLevel(level: ArtLevel) {
  return writeLocalSetting(whoIsDrawingKey, () => level, () => true)
}
