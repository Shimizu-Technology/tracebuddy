// What Recently Deleted shows and says. No React Native imports, so the scripts drive this in Node.
import type { LibraryReplayRepairReason } from '../../data/libraryReplay'
import { checkSpace, libraryRecoveryText } from '../../data/libraryRecoveryText'
import { drawingTitle } from '../../data/practiceSource'
import { isSameDeletedKey } from '../../data/recentlyDeleted'
import type { RecentlyDeletedItem, RecoverOutcome } from '../../data/recentlyDeleted'
import { drawingDateLabel } from './drawingsModel'

export type RecentlyDeletedLoad = {
  items?: readonly RecentlyDeletedItem[]
  unreadable: number
  unreadableKeys?: readonly string[]
  /** The last read failed. `reason`: unfinished library work holds everything back. */
  failed?: { reason?: LibraryReplayRepairReason }
}

export type RecentlyDeletedView =
  | { kind: 'loading' }
  | { kind: 'empty' }
  | ({ kind: 'failed' } & RecentlyDeletedNotice)
  | { kind: 'ready'; items: readonly RecentlyDeletedItem[]; notice: RecentlyDeletedNotice | null }

type RecentlyDeletedNotice = { title: string; detail: string; unreadable?: true }

const unreadableNotice = (count: number): RecentlyDeletedNotice => ({
  title: count === 1 ? 'A deleted drawing couldn’t open.' : 'Some deleted drawings couldn’t open.',
  detail: 'Try again, or ask a grown-up to remove an unreadable drawing.',
  unreadable: true,
})

export function recentlyDeletedView({ items, unreadable, failed }: RecentlyDeletedLoad): RecentlyDeletedView {
  if (failed && !items?.length) {
    const held = failed.reason && libraryRecoveryText(failed.reason, false)
    return { kind: 'failed', title: 'Recently Deleted couldn’t load.', detail: held ? held.detail : `${checkSpace}, or go back.` }
  }
  if (!items) return { kind: 'loading' }
  if (items.length === 0) return unreadable ? { kind: 'failed', ...unreadableNotice(unreadable) } : { kind: 'empty' }
  if (failed) return { kind: 'ready', items, notice: { title: 'Recently Deleted couldn’t refresh.', detail: `Showing what loaded earlier. ${checkSpace}.` } }
  return { kind: 'ready', items, notice: unreadable ? unreadableNotice(unreadable) : null }
}

export function recentlyDeletedLabel({ session, deletedAt, reason }: RecentlyDeletedItem, now?: number) {
  const title = drawingTitle(session)
  const day = drawingDateLabel(deletedAt, now)
  const when = `${reason === 'start-over' ? 'Started over' : 'Deleted'}: ${day === 'Just now' ? 'just now' : day}`
  return {
    title, when, restore: `Restore ${title}, ${when.toLowerCase()}`,
    remove: `Remove ${title} for good, ${when.toLowerCase()}`,
    restoreMarks: `Restore marks without the photo for ${title}, ${when.toLowerCase()}`,
  }
}

/** `failed`: it threw, with `full` when the device has no space for it. `unconfirmed`: and nothing shows where the drawing is now. */
export type RestoreOutcome = Exclude<RecoverOutcome, 'changed'> | 'failed' | 'full' | 'unconfirmed'

/**
 * What came of a Restore, once the list was read again. That read finishes one that only failed at its last step, and then
 * the drawing is back. `found` is undefined when the read failed too.
 */
export function settledRestore({ key, session }: RecentlyDeletedItem, outcome: RestoreOutcome, found: { items: readonly RecentlyDeletedItem[]; unreadable: number; copied?: readonly string[] } | undefined): RestoreOutcome {
  if (outcome !== 'failed' && outcome !== 'full') return outcome
  const isSame = (other: RecentlyDeletedItem) => other.session.sessionId === session.sessionId
    && other.session.createdAt === session.createdAt && other.session.updatedAt === session.updatedAt
  if (found?.items.some(isSame)) return outcome
  if (found?.copied?.some((copied) => isSameDeletedKey(copied, key))) return 'copied'
  return found && !found.unreadable ? 'restored' : 'unconfirmed'
}

/** What to say after Restore. */
export function restoreMessage({ session }: RecentlyDeletedItem, outcome: RestoreOutcome) {
  const title = drawingTitle(session)
  if (outcome === 'restored') return { title: `${title} is back`, detail: 'You can find it in My drawings.' }
  if (outcome === 'missing') return { title: `${title} isn’t here anymore`, detail: 'Look in My drawings. It may already be back.' }
  if (outcome === 'copied') return { title: `${title} is back`, detail: 'This lesson was started again, so the older drawing is now a separate picture in My drawings. The lesson hasn’t changed.' }
  if (outcome === 'diverged') return { title: `Another version of ${title} is in My drawings`, detail: `Each one has marks the other doesn’t, so both are kept. To bring this one back, delete ${title} in My drawings, then restore this one. The one you delete will wait here in Recently Deleted.` }
  if (outcome === 'taken') return { title: `Couldn’t restore ${title}`, detail: 'Look in My drawings. If there’s a newer drawing in its place, delete that drawing, then try restoring this one again.' }
  if (outcome === 'photo-lost') return { title: `Couldn’t restore ${title}`, detail: 'One of its photos is missing or damaged and can’t be put back. The drawing is still in Recently Deleted.' }
  if (outcome === 'unconfirmed') return { title: `Couldn’t finish restoring ${title}`, detail: `Look in My drawings and in Recently Deleted. ${checkSpace}.` }
  if (outcome === 'full') return { title: 'This device is full', detail: `${title} is still in Recently Deleted. Free up some space, then try again.` }
  return { title: `Couldn’t restore ${title}`, detail: `It’s still in Recently Deleted. ${checkSpace}.` }
}
