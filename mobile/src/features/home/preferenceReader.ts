// One stored household preference as a screen sees it. Nothing is assumed until a read succeeds:
// `loading` and `failed` are not a default value, and a successful read of a missing record is `ready`.
// Only `ready` is confirmed. When a screen comes back into view it reads again; until that read answers,
// `shown` carries the last confirmed value so the screen can keep its layout, never to decide an action.
export type Shown<T> = { value: T }

export type PreferenceReading<T> =
  | { status: 'loading'; shown?: Shown<T> }
  | { status: 'failed'; shown?: Shown<T> }
  | { status: 'retrying'; shown?: Shown<T> }
  | { status: 'ready'; value: T }

export const loadingReading = { status: 'loading' } as const

export function readyValue<T>(reading: PreferenceReading<T>): T | undefined {
  return reading.status === 'ready' ? reading.value : undefined
}

/** The confirmed value, or the last confirmed one while a refocus read runs or after it failed. For layout. */
export function shownValue<T>(reading: PreferenceReading<T>): Shown<T> | undefined {
  return reading.status === 'ready' ? { value: reading.value } : reading.shown
}

// Reads on focus and on Retry, and applies only the newest answer while the screen is focused.
// A deliberate change (`commit`) wins over any read that started before it. A refocus read leaves the
// screen unconfirmed until it answers, and a refocus that fails offers Retry rather than trusting what the
// screen showed before (another screen may have changed it meanwhile).
export function createPreferenceReader<T>(read: () => Promise<T>, onChange: (reading: PreferenceReading<T>) => void) {
  let reading: PreferenceReading<T> = loadingReading
  let latest = 0
  let focused = false

  function set(next: PreferenceReading<T>) {
    reading = next
    onChange(next)
  }

  function start() {
    const attempt = ++latest
    const current = () => focused && attempt === latest
    read().then(
      (value) => { if (current()) set({ status: 'ready', value }) },
      () => { if (current()) set({ status: 'failed', shown: shownValue(reading) }) },
    )
  }

  return {
    reading: () => focused ? reading : loadingReading,
    focus() {
      focused = true
      if (reading.status === 'ready') set({ status: 'loading', shown: shownValue(reading) })
      else if (reading.status === 'failed') set({ status: 'retrying', shown: reading.shown })
      start()
      return () => {
        focused = false
        latest += 1
      }
    },
    retry() {
      if (!focused || reading.status !== 'failed') return
      set({ status: 'retrying', shown: reading.shown })
      start()
    },
    commit(value: T) {
      latest += 1
      set({ status: 'ready', value })
    },
  }
}
