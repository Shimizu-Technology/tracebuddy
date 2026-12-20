import assert from 'node:assert/strict'
import { createDrawingRecords, drawingRecordFileName } from '../mobile/src/data/drawingRecords'
import { createLibraryReplayStore } from '../mobile/src/data/libraryReplay'
import type { LibraryReplayIO } from '../mobile/src/data/libraryReplay'
import { createPracticeImageCleanup, drawingImageUris } from '../mobile/src/data/practiceImageCleanup'
import { practiceImageFolder } from '../mobile/src/data/practiceSource'
import { createPreviousWorkStorage } from '../mobile/src/data/previousWork'
import { drawingPreferencesKey } from '../mobile/src/data/storageKeys'
import { moveFile, statOf } from './file-times'

export const documents = 'file:///sandbox/Documents/'
const canvas = { width: 1000, height: 1000 }

type Faults = {
  recordWriteFails?: (name: string) => boolean
  recordReadThrows?: (name: string) => boolean
  /** Not even the size and date of any drawing file can be read. */
  recordStatFails?: boolean
  recordDamage?: (name: string) => boolean
  recordRemoveFails?: boolean
  aliasRemoveFails?: (key: string) => boolean
  /** An AsyncStorage removal that reports success but leaves the row. */
  aliasRemoveIgnored?: (key: string) => boolean
  aliasReadFails?: (key: string) => boolean
  markerLookupFails?: () => boolean
  markerReadFails?: boolean
  loseMarkerAck?: boolean
  replayWriteFails?: (path: string) => boolean
  replayMoveFails?: (to: string) => boolean
  /** The write lands torn: only its first byte reaches the disk. */
  replayWriteDamage?: (path: string) => boolean
  replayReadThrows?: (path: string) => boolean
  /** Clear all can't remove the stored images folder. */
  imageRemoveFails?: boolean
  /** A delete that reports success but leaves the file. */
  recordRemoveIgnored?: boolean
}

/** clear.json or a replacement confirmation published beside a damaged one. */
const isMarker = (path: string) => path === 'clear.json' || path.startsWith('clear-confirmations/')

export function harness() {
  const kv = new Map<string, string>()
  const records = new Map<string, string>()
  const replayFiles = new Map<string, string>()
  const photos = new Set<string>()
  const faults: Faults = {}
  const intentCounts: number[] = []

  const replayIO: LibraryReplayIO = {
    async list(subdir) {
      const prefix = subdir ? `${subdir}/` : ''
      const names = new Set<string>()
      for (const path of replayFiles.keys()) {
        if (!path.startsWith(prefix)) continue
        names.add(path.slice(prefix.length).split('/')[0])
      }
      return [...names]
    },
    exists: async (path) => {
      if (isMarker(path) && faults.markerLookupFails?.()) throw new Error('marker lookup failed')
      return replayFiles.has(path) || [...replayFiles.keys()].some((key) => key.startsWith(`${path}/`))
    },
    async read(path) {
      if (isMarker(path) && faults.markerReadFails) throw new Error('marker read failed')
      if (faults.replayReadThrows?.(path)) throw new Error(`injected EIO reading ${path}`)
      return replayFiles.get(path) ?? null
    },
    async write(path, value) {
      if (faults.replayWriteFails?.(path)) throw new Error(`injected ENOSPC writing ${path}`)
      replayFiles.set(path, faults.replayWriteDamage?.(path) ? value.slice(0, 1) : value)
    },
    async moveNoOverwrite(from, to) {
      if (faults.replayMoveFails?.(to)) throw new Error(`injected EIO moving to ${to}`)
      if (replayFiles.has(to)) throw new Error(`refusing to overwrite ${to}`)
      replayFiles.set(to, replayFiles.get(from)!)
      replayFiles.delete(from)
      if (isMarker(to) && faults.loseMarkerAck) {
        faults.markerReadFails = true
        throw new Error('marker move acknowledgement lost')
      }
      intentCounts.push([...replayFiles.keys()].filter((key) => key.startsWith('intents/')).length)
    },
    async remove(path) {
      for (const key of [...replayFiles.keys()]) if (key === path || key.startsWith(`${path}/`)) replayFiles.delete(key)
    },
    getFreeDiskSpace: async () => 1e9,
  }

  const files = createDrawingRecords({
    list: async () => [...records.keys()],
    exists: async (name) => records.has(name),
    async stat(name) {
      if (faults.recordStatFails) throw new Error(`injected EIO looking up ${name}`)
      return statOf(records, name)
    },
    async read(name) {
      if (faults.recordReadThrows?.(name)) throw new Error(`injected EIO reading ${name}`)
      return records.get(name) ?? null
    },
    async write(name, value) {
      if (faults.recordWriteFails?.(name)) throw new Error(`injected ENOSPC writing ${name}`)
      records.set(name, faults.recordDamage?.(name) ? JSON.stringify({ ...JSON.parse(value), strokes: [] }) : value)
    },
    async move(from, to) {
      moveFile(records, from, to)
    },
    async remove(name) {
      if (faults.recordRemoveFails) throw new Error(`injected EIO removing ${name}`)
      if (!faults.recordRemoveIgnored) records.delete(name)
    },
  })

  const kvIO = {
    getAllKeys: async () => [...kv.keys()],
    getItem: async (key: string) => {
      if (faults.aliasReadFails?.(key)) throw new Error('alias read failed')
      return kv.get(key) ?? null
    },
    async setItem(key: string, value: string) { kv.set(key, value) },
    async removeItem(key: string) {
      if (faults.aliasRemoveFails?.(key)) throw new Error(`injected EIO removing ${key}`)
      if (!faults.aliasRemoveIgnored?.(key)) kv.delete(key)
    },
  }

  // Local settings that Clear all also removes. mobile/App.tsx passes them in through nativeStorage.
  const clearSettingsInQueue = async () => { kv.delete(drawingPreferencesKey) }
  // The stored images folder Clear all removes, verified (nativeStorage clearStoredImagesInQueue).
  const uploads = `${documents}${practiceImageFolder}/`
  async function clearImagesInQueue() {
    if (!faults.imageRemoveFails) for (const uri of [...photos]) if (uri.startsWith(uploads)) photos.delete(uri)
    if ([...photos].some((uri) => uri.startsWith(uploads))) throw new Error('Stored images could not be removed')
  }
  const boot = () => createPreviousWorkStorage(kvIO, files, createLibraryReplayStore(replayIO), { clearSettingsInQueue, clearImagesInQueue })
  type Store = ReturnType<typeof boot>
  const cleanupFor = (store: Store) => createPracticeImageCleanup(documents, {
    list: async (directory) => [...photos].filter((uri) => uri.startsWith(directory)).map((uri) => uri.slice(directory.length)),
    readReferences: async () => (await store.readSessionsForImageCleanupInQueue()).flatMap(drawingImageUris),
    remove: async (uri) => { photos.delete(uri) },
  })
  const replayNames = (folder: string) => [...replayFiles.keys()].filter((key) => key.startsWith(`${folder}/`))
  const fileOf = (id: string) => drawingRecordFileName(id)
  const strictUpgrade = (store: Store, size = canvas) =>
    store.queuePreviousWorkWrite(() => store.migrateLegacyPracticeAutosavesInQueue(size, () => true, true))
  async function gallery(store: Store, size = canvas) {
    let reports = 0
    const sessions = await store.loadPreviousWorkSessionsWithLegacyMigration(size, () => true, () => { reports += 1 })
    return { ids: sessions.map((session) => session.sessionId).sort(), reports }
  }
  /** The storage steps of the confirmed Delete all in mobile/App.tsx: settings go through the same durable clear. */
  function appDeleteAll(store: Store) {
    return store.queuePreviousWorkWrite(() => store.clearAllSessionsInQueue())
  }
  async function damageIntent() {
    const [path] = replayNames('intents')
    assert.ok(path, 'An intent is pending')
    const raw = replayFiles.get(path)!
    const stage = replayFiles.get(JSON.parse(raw).stagedInputFile)!
    replayFiles.set(path, `${raw}!`)
    return { path, raw, stage, stagePath: JSON.parse(raw).stagedInputFile as string }
  }
  return { kv, records, replayFiles, photos, faults, intentCounts, boot, cleanupFor, replayNames, fileOf, strictUpgrade, gallery, appDeleteAll, damageIntent }
}
