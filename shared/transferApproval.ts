import { contentFingerprint, createGrownUpQuestion, sameApprovalItem } from './approvalItem'
import type { ApprovalItem, GrownUpQuestion } from './approvalItem'

export type TransferItem = ApprovalItem
export type TransferCommit = () => boolean
export type TransferReceipt = { title: string; detail: string }
export type PersistedRestoreReceipt = { scope: string; receipt: TransferReceipt }
export type RestoreReceiptStore = {
  read: () => Promise<PersistedRestoreReceipt | null>
  write: (entry: PersistedRestoreReceipt) => Promise<unknown>
  clear: () => Promise<unknown>
}
type TransferAction = 'backup' | 'restore' | 'print' | 'share' | 'download'

export type TransferDecision = TransferReceipt & {
  item: TransferItem
  confirmLabel: string
  execute: (commit: TransferCommit, isCurrent?: () => boolean) => Promise<TransferReceipt | void> | TransferReceipt | void
}

export type TransferRequest = {
  action: TransferAction
  prepare: () => TransferDecision | Promise<TransferDecision>
  /** For a live editor, the revision on screen can change independently of the approved snapshot. */
  currentItem?: () => TransferItem | null
  failure: (error: unknown) => TransferReceipt
}

export type TransferView =
  | { step: 'idle' }
  | { step: 'challenge'; id: number; question: GrownUpQuestion }
  | { step: 'preparing'; id: number; title: string }
  | { step: 'working'; id: number; title: string; committed?: true; exit?: { label: string; detail: string } }
  | { step: 'decide'; id: number; decision: TransferDecision }
  | ({ step: 'notice'; id: number } & TransferReceipt)

const idle: TransferView = { step: 'idle' }
const labels = {
  backup: ['Getting your backup ready…', 'Opening the share sheet…'],
  restore: ['Checking the backup…', 'Restoring drawings…'],
  print: ['Getting the page ready…', 'Opening print options…'],
  share: ['Getting the file ready…', 'Getting the file ready to share…'],
  download: ['Getting the file ready…', 'Getting the file ready to download…'],
}
const transferWaitMs = 12_000
// The receipt write is one small setting and one tiny file, so it normally lands in well under a second.
// Past this, the restore has finished: show the result and let the write keep going. 5 seconds is long
// enough for a slow device, and short of the 12-second wait above that a hanging handoff gets.
export const receiptWriteWaitMs = 5_000
const workingExits = {
  backup: { label: 'Close', detail: 'Sharing didn’t finish. You can close this.' },
  restore: { label: 'Leave', detail: 'The restore is taking longer than usual. You can leave while it keeps going. Reopen and unlock Grown-ups to see the result.' },
  print: { label: 'Close', detail: 'Printing didn’t finish. You can close this.' },
  share: { label: 'Close', detail: 'Sharing didn’t finish. You can close this.' },
  download: { label: 'Close', detail: 'The download didn’t finish. You can close this.' },
}

/** As with Photos, the compact revision identifies the request and the full contents guard against a collision. */
export function transferItem(itemId: string, content: string): TransferItem {
  return { itemId, revision: contentFingerprint(content), content }
}

function sameItem(approved: TransferItem, current: TransferItem | null) {
  return sameApprovalItem(approved, current) && approved.content === current?.content
}

/** A question, an exact item and a decision belong to one request. Async work can only cross the final boundary once. */
export class TransferApproval {
  private view: TransferView = idle
  private sequence = 0
  private scope: string | null = null
  private scopeVisit = 0
  private clearVersion = 0
  private request: TransferRequest | null = null
  // A committed transfer, or a restore result on screen: neither is dropped by a brief trip out of the app.
  private committed: { id: number; scope: string; timer?: ReturnType<typeof setTimeout> } | null = null
  // The restore owns the write until it settles, even after the sheet or route closes.
  private restoring = false
  private pendingRestore: { id: number; scope: string; receipt: TransferReceipt; dismissedVisit: number | null } | null = null
  private receiptVersion = 0
  private persistAttempt = 0
  // The write still running, so resume() never queues a second copy of the same receipt behind it.
  private persistInFlight: number | null = null
  private endReceiptWait: (() => void) | null = null
  private hydrated = false
  private hydrating: Promise<void> | null = null
  private needsPersist: { version: number; attempt: number; entry: PersistedRestoreReceipt } | null = null
  private needsClear = false
  private showingRestoreReceipt = false
  private listeners = new Set<() => void>()

  private readonly active: () => boolean
  private readonly receiptStore?: RestoreReceiptStore

  constructor(active: () => boolean, receiptStore?: RestoreReceiptStore) {
    this.active = active
    this.receiptStore = receiptStore
    if (!receiptStore) this.hydrated = true
  }

  snapshot = () => this.view
  snapshotForScope = (scope: string | null) => scope !== null && scope === this.scope ? this.view : idle
  isRestoring = () => this.restoring
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private show(view: TransferView) {
    this.view = view
    this.notify()
  }

  private notify() {
    this.listeners.forEach((listener) => listener())
  }

  setScope(scope: string | null) {
    if (scope === this.scope) return
    this.scope = scope
    this.scopeVisit += 1
    this.reset()
    this.resume()
  }

  resume() {
    if (this.needsPersist && this.needsPersist.version === this.receiptVersion && this.persistInFlight === null && this.active()) {
      void this.persistReceipt(this.needsPersist.version, this.needsPersist.entry)
    } else if (this.needsClear && this.active()) {
      this.dropPersistedReceipt()
    }
    this.showRestoreReceipt()
  }

  private persistReceipt(version: number, entry: PersistedRestoreReceipt): Promise<void> {
    if (!this.receiptStore) return Promise.resolve()
    const attempt = ++this.persistAttempt
    this.needsClear = false
    this.needsPersist = { version, attempt, entry }
    this.persistInFlight = attempt
    const settled = () => {
      if (this.persistInFlight === attempt) this.persistInFlight = null
    }
    return Promise.resolve(this.receiptStore.write(entry)).then(
      () => {
        settled()
        if (this.needsPersist?.attempt === attempt) this.needsPersist = null
      },
      settled,
    )
  }

  /** A stalled storage write must not hold the restore screen. A late result only settles its own attempt. */
  private persistWithinWait(version: number, entry: PersistedRestoreReceipt): Promise<void> {
    return new Promise((done) => {
      const end = () => {
        clearTimeout(timer)
        if (this.endReceiptWait === end) this.endReceiptWait = null
        done()
      }
      const timer = setTimeout(end, receiptWriteWaitMs)
      this.endReceiptWait = end
      void this.persistReceipt(version, entry).then(end)
    })
  }

  private dropPersistedReceipt() {
    // finish() also moves receiptVersion, so a clear can only settle the version it was started for.
    const version = ++this.receiptVersion
    this.needsPersist = null
    this.hydrated = true
    if (!this.receiptStore) {
      this.needsClear = false
      return
    }
    this.needsClear = true
    void Promise.resolve(this.receiptStore.clear()).then(
      () => {
        if (this.receiptVersion === version) this.needsClear = false
      },
      () => {
        if (this.receiptVersion === version) this.needsClear = true
      },
    )
  }

  private hydratePendingRestore() {
    if (!this.receiptStore || this.hydrated || this.hydrating || this.restoring || this.pendingRestore) return
    const version = this.receiptVersion
    this.hydrating = Promise.resolve(this.receiptStore.read()).then(
      (persisted) => {
        this.hydrating = null
        if (version !== this.receiptVersion || this.restoring || this.pendingRestore) return
        this.hydrated = true
        if (!persisted) return
        this.pendingRestore = { id: ++this.sequence, scope: persisted.scope, receipt: persisted.receipt, dismissedVisit: null }
        this.showRestoreReceipt()
      },
      () => {
        this.hydrating = null
      },
    )
  }

  private showRestoreReceipt() {
    if (!this.pendingRestore) {
      if (this.scope !== null && this.view.step === 'idle' && this.active()) this.hydratePendingRestore()
      return false
    }
    const pending = this.pendingRestore
    if (pending.scope !== this.scope || pending.dismissedVisit === this.scopeVisit || !this.active()) return false
    if (this.view.step !== 'idle' && this.view.id !== pending.id) return false
    this.pendingRestore = null
    this.showingRestoreReceipt = true
    this.notice(pending.id, pending.receipt)
    // Shown once: it stays until the grown-up closes it or leaves, not just until the app loses focus.
    this.committed = { id: pending.id, scope: pending.scope }
    return true
  }

  invalidate = () => {
    // A system print or share sheet can take focus or background the app after commit.
    if (this.committed === null) this.reset()
  }

  /** A clear revokes unfinished work and drops every receipt from the old library. */
  clear = () => {
    this.clearVersion += 1
    // Nothing from before the clear can show, so stop waiting for its write now.
    this.endReceiptWait?.()
    this.pendingRestore = null
    this.showingRestoreReceipt = false
    this.dropPersistedReceipt()
    this.reset()
  }

  private reset() {
    if (this.showingRestoreReceipt) {
      this.showingRestoreReceipt = false
      this.dropPersistedReceipt()
    }
    this.clearCommit()
    this.request = null
    if (this.view.step !== 'idle') this.show(idle)
  }

  private clearCommit() {
    if (!this.committed) return
    clearTimeout(this.committed.timer)
    this.committed = null
  }

  start(request: TransferRequest, scope: string | null): boolean {
    if (this.restoring || this.view.step !== 'idle' || !scope || scope !== this.scope || !this.active()) return false
    const id = ++this.sequence
    const hadPending = this.pendingRestore !== null || !this.hydrated || this.needsClear
    this.pendingRestore = null
    if (hadPending) this.dropPersistedReceipt()
    this.request = request
    this.show({ step: 'challenge', id, question: createGrownUpQuestion(id) })
    return true
  }

  private current(id: number) {
    return this.active() && this.view.step !== 'idle' && this.view.id === id
  }

  cancel(id: number) {
    if (this.view.step === 'idle' || this.view.id !== id) return
    if (this.view.step === 'working' && this.committed?.id === id && !this.view.exit) return
    this.reset()
  }

  async answer(id: number, choice: number) {
    const request = this.request
    const view = this.view
    if (!request || view.step !== 'challenge' || !this.current(id)) return
    if (choice !== view.question.answer) {
      this.notice(id, { title: 'That answer didn’t match', detail: 'Nothing changed. Close this message and start again when a grown-up is ready.' })
      return
    }
    this.show({ step: 'preparing', id, title: labels[request.action][0] })
    try {
      if (!this.current(id)) return
      const decision = await request.prepare()
      if (!this.current(id)) return
      if (request.currentItem && !sameItem(decision.item, request.currentItem())) {
        this.invalidate()
        return
      }
      this.show({ step: 'decide', id, decision })
    } catch (error) {
      if (this.current(id)) this.notice(id, request.failure(error))
    }
  }

  async confirm(id: number, item: TransferItem) {
    const request = this.request
    const view = this.view
    const scope = this.scope
    const visit = this.scopeVisit
    const clearVersion = this.clearVersion
    if (!scope || !request || view.step !== 'decide' || !this.current(id) || !sameItem(view.decision.item, item)) return
    const { decision } = view
    const currentItem = () => request.currentItem ? request.currentItem() : decision.item
    if (!sameItem(item, currentItem())) {
      this.invalidate()
      return
    }
    this.show({ step: 'working', id, title: labels[request.action][1] })
    let didCommit = false
    const ownsPresentation = () => this.committed?.id === id && this.committed.scope === this.scope
    const commit = () => {
      if (didCommit || !this.current(id) || this.view.step !== 'working' || !sameItem(item, currentItem())) return false
      didCommit = true
      if (request.action === 'restore') this.restoring = true
      const timer = setTimeout(() => {
        if (ownsPresentation() && this.view.step === 'working') {
          this.show({ ...this.view, exit: workingExits[request.action] })
        }
      }, transferWaitMs)
      this.committed = { id, scope, timer }
      // Publish after the synchronous handoff, so no subscriber runs between the final check and the OS call.
      queueMicrotask(() => {
        if (ownsPresentation() && this.view.step === 'working') this.show({ ...this.view, committed: true })
        else if (request.action === 'restore' && this.restoring) this.notify()
      })
      return true
    }
    const finish = async (receipt: TransferReceipt | void) => {
      if (didCommit && request.action === 'restore') {
        if (receipt && clearVersion === this.clearVersion) {
          const version = ++this.receiptVersion
          this.hydrated = true
          if (this.receiptStore) await this.persistWithinWait(version, { scope, receipt })
          if (clearVersion !== this.clearVersion) {
            this.restoring = false
            this.notify()
            return
          }
          // Re-check presentation after the durable write in case the grown-up left while it was landing.
          const presented = ownsPresentation()
          this.pendingRestore = { id, scope, receipt, dismissedVisit: presented ? null : visit }
        }
        const presented = ownsPresentation()
        this.restoring = false
        if (presented) this.clearCommit()
        if (this.showRestoreReceipt()) return
        if (presented) this.reset()
        else this.notify()
      } else if (didCommit ? ownsPresentation() : this.current(id)) {
        if (receipt) {
          if (this.committed) clearTimeout(this.committed.timer)
          this.notice(id, receipt)
        } else this.reset()
      }
    }
    let receipt: TransferReceipt | void
    try {
      if (!this.current(id)) return
      receipt = await decision.execute(commit, () => this.current(id) && this.view.step === 'working' && sameItem(item, currentItem()))
    } catch (error) {
      if (didCommit ? request.action === 'restore' || ownsPresentation() : this.current(id)) await finish(request.failure(error))
      return
    }
    await finish(receipt)
  }

  private notice(id: number, receipt: TransferReceipt) {
    this.request = null
    this.show({ step: 'notice', id, ...receipt })
  }
}
