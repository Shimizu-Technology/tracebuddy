// File modification times for the in-memory storage fakes, which keep a device's files in a plain map.

/**
 * When each file was last written, beside the plain map that holds a device's files. Every write gets a later time, a move
 * keeps it, and a test that sets a file directly counts as a write once it is looked at.
 */
const written = new WeakMap<Map<string, string>, Map<string, { value: string; time: number }>>()
let writes = 1_767_225_600
let timeSource: (() => number) | undefined

/** Lets tests supply whole-second or rolled-back file modification times instead of always incrementing. */
export function setFileTimeSource(source?: () => number) {
  timeSource = source
}

function nextWriteTime() {
  if (timeSource) return timeSource()
  return writes += 1
}

function timesOf(files: Map<string, string>) {
  if (!written.has(files)) written.set(files, new Map())
  return written.get(files)!
}
export function noteWrite(files: Map<string, string>, uri: string) {
  timesOf(files).set(uri, { value: files.get(uri)!, time: nextWriteTime() })
}
export function modificationTime(files: Map<string, string>, uri: string) {
  if (timesOf(files).get(uri)?.value !== files.get(uri)) noteWrite(files, uri)
  return timesOf(files).get(uri)!.time
}
/** The same files on another map, with the times they were written. A plain `new Map` would look like new files. */
export function copyFiles(files: Map<string, string>) {
  for (const uri of files.keys()) modificationTime(files, uri)
  const copy = new Map(files)
  written.set(copy, new Map(timesOf(files)))
  return copy
}

/** A rename: the file keeps its time, as on iOS and Android. */
export function moveFile(files: Map<string, string>, from: string, to: string) {
  const time = modificationTime(files, from)
  files.set(to, files.get(from)!)
  timesOf(files).set(to, { value: files.get(from)!, time })
  deleteFile(files, from)
}
export function deleteFile(files: Map<string, string>, uri: string) {
  files.delete(uri)
  timesOf(files).delete(uri)
}
/** What a drawing record's storage reports about a file without opening it. */
export const statOf = (files: Map<string, string>, name: string) =>
  files.has(name) ? { size: Buffer.byteLength(files.get(name)!), modificationTime: modificationTime(files, name) } : null
