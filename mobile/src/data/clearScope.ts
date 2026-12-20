// What a Delete all covers, recorded in its marker when it starts (#166). An older app ignores the marker, so the child can
// draw something new before an interrupted Delete all finishes. Finishing removes what is recorded here and nothing since.

/**
 * The drawings and old autosave rows that existed, by drawing ID or storage key, each with the marks that tell its stored
 * copies from a later drawing there. The ID alone can't tell: a lesson's next drawing has the same one. A mark is either
 * - a creation time, which every app keeps through edits, or
 * - what storage says about the copy without opening the drawing (`fileMark`, `rowMark`), which also covers a copy that
 *   can't be read. Any later write changes it. A move doesn't.
 * Null: whatever is there counts. Nothing writes null now, but a marker from an earlier build of #166 can still hold it. Those
 * builds only recorded times. They read the other marks as times that no drawing has, so they never remove more for them.
 */
export type ClearScope = ReadonlyMap<string, readonly string[] | null>

/** A file's size and modification time. Null when the device can't tell the time: iOS then reports 0. */
export const fileMark = ({ size, modificationTime }: { size: number; modificationTime: number }) =>
  Number.isFinite(size) && modificationTime > 0 ? `file ${size} ${modificationTime}` : null
export const rowMark = (digest: string) => `row ${digest}`

/** Null unless `value` has exactly the shape a marker stores. */
export function parseClearScope(value: unknown): ClearScope | null {
  const valid = Array.isArray(value) && value.every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string'
    && (entry[1] === null || (Array.isArray(entry[1]) && entry[1].every((time) => typeof time === 'string'))))
  return valid ? new Map(value as [string, string[] | null][]) : null
}

export function scopeHas(scope: ClearScope, name: string, mark: string) {
  const marks = scope.get(name)
  return marks === null || marks?.includes(mark) === true
}

export function scopeIncludes(scope: ClearScope, other: ClearScope) {
  return [...other].every(([name, times]) => scope.get(name) === null
    || (scope.has(name) && times !== null && times.every((time) => scopeHas(scope, name, time))))
}

/** What any of the markers covers. One without a scope, from before they had one, covers everything (null). */
export function joinClearScopes(scopes: readonly (ClearScope | null)[]): ClearScope | null {
  const joined = new Map<string, readonly string[] | null>()
  for (const scope of scopes) {
    if (!scope) return null
    for (const [name, times] of scope) {
      const known = joined.get(name)
      joined.set(name, times === null || known === null ? null : [...new Set([...(known ?? []), ...times])])
    }
  }
  return joined
}
