import { useState } from 'react'
import { useSharedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'
import { scheduleOnUI } from 'react-native-worklets'

/**
 * A number that both the JS thread and the UI thread write: the guide's position, size, turn and fade.
 *
 * Invariant: on the JS thread, nothing derived from a shared value is read after a JS write to it unless the
 * read is guaranteed to observe that write. In Reanimated 4 a JS `set` is only queued for the UI thread, and a
 * JS `get` returns the old value until the UI thread has run it. So JS code never calls `get` or `set` on these:
 * it calls `read` and `write`. Only worklets (gestures, animated styles and reactions) use `shared`.
 *
 * Values that don't fit this shape keep to the same invariant another way: a counter only JS advances lives in a
 * ref and is pushed one way, and a value derived on the UI thread is written there (see syncRenderScale).
 */
export type SyncedValue = {
  /** For worklets. */
  readonly shared: SharedValue<number>
  /** JS thread, outside render: the newest value, whichever thread wrote it. */
  read: () => number
  /** JS thread: replaces the value. `read` returns it at once. */
  write: (next: number) => void
}

/**
 * `applied` is the version of the last JS write the UI thread has run, set in the same worklet as the value. Until
 * it reaches the newest JS write, `read` answers from JS. From then on it reads the shared value, so a drag or
 * pinch in flight on the UI thread is seen as it is right then.
 */
export function createSyncedValue(shared: SharedValue<number>, applied: SharedValue<number>): SyncedValue {
  let version = 0
  let pending: { value: number; version: number } | null = null
  return {
    shared,
    read() {
      if (pending && applied.get() < pending.version) return pending.value
      pending = null
      return shared.get()
    },
    write(next) {
      version += 1
      const written = version
      pending = { value: next, version: written }
      scheduleOnUI(() => {
        'worklet'
        shared.set(next)
        applied.set(written)
      })
    },
  }
}

export function useSyncedValue(initial: number): SyncedValue {
  const shared = useSharedValue(initial)
  const applied = useSharedValue(0)
  const [synced] = useState(() => createSyncedValue(shared, applied))
  return synced
}

/** The guide's values for JS code. The matching shared values for worklets are `GuideValues`. */
export type PoseSync = { x: SyncedValue; y: SyncedValue; scale: SyncedValue; rotation: SyncedValue }
export type GuideSync = PoseSync & { opacity: SyncedValue }

/** JS thread, outside render: the guide's newest pose. */
export function readPose({ x, y, scale, rotation }: PoseSync) {
  return { x: x.read(), y: y.read(), scale: scale.read(), rotation: rotation.read() }
}

/**
 * Lays the picture out at its current size. The UI thread copies the scale, after every write queued before this
 * call, so it never copies the size from before a restore.
 */
export function syncRenderScale(renderScale: SharedValue<number>, scale: SharedValue<number>) {
  scheduleOnUI(() => {
    'worklet'
    renderScale.set(scale.get())
  })
}
