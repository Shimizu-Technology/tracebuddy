// The 2.0 editor's save path, end to end in Node: the real useDrawSession hook (effects and autosave timer
// included), the real DrawingCanvas gesture callbacks where touches matter, the real drawing library and Previous
// Work queue, and the real record files over an in-memory disk that can pause, fail or "crash" at any file
// operation. Each case reorders or interrupts a save and then checks what a relaunch would read from disk, not only
// what the hook reported. The lesson player uses the same hook, so these cases cover its saves too.
// The cases live in focused files that share native-draw-save-fixtures.ts; this entry point runs them all.
import { failed, passed } from './native-draw-save-fixtures'

await import('./native-draw-save-order-check')
await import('./native-draw-save-input-check')
await import('./native-draw-save-stamp-check')
await import('./native-draw-save-recovery-check')
await import('./native-draw-save-lease-check')
await import('./native-draw-save-revoke-check')
await import('./native-draw-save-feedback-check')

if (failed.length) {
  console.error(`Native draw save: ${failed.length} failed\n- ${failed.join('\n- ')}`)
  process.exit(1)
}
console.log(`Native draw save: ${passed.length} cases passed (real hook, canvas recognizer, library, queue and record files; no device render)\n- ${passed.join('\n- ')}`)
