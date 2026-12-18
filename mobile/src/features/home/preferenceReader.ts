// One stored household preference as a screen sees it. Nothing is assumed until a read succeeds:
// `loading` and `failed` are not a default value, and a successful read of a missing record is `ready`.
export type PreferenceReading<T> =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'retrying' }
  | { status: 'ready'; value: T }

export const loadingReading = { status: 'loading' } as const

export function readyValue<T>(reading: PreferenceReading<T>): T | undefined {
  return reading.status === 'ready' ? reading.value : undefined
}

// Reads on focus and on Retry, and applies only the newest answer while the screen is focused.
// A deliberate change (`commit`) wins over any read that started before it. A refocus that fails keeps
// what the screen already showed instead of taking it away.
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
      () => { if (current() && reading.status !== 'ready') set({ status: 'failed' }) },
    )
  }

  return {
    reading: () => reading,
    focus() {
      focused = true
      start()
      return () => {
        focused = false
        latest += 1
      }
    },
    retry() {
      if (!focused || reading.status !== 'failed') return
      set({ status: 'retrying' })
      start()
    },
    commit(value: T) {
      latest += 1
      set({ status: 'ready', value })
    },
  }
}
