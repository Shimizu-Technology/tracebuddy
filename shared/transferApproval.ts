import { contentFingerprint, createGrownUpQuestion, sameApprovalItem } from './approvalItem'
import type { ApprovalItem, GrownUpQuestion } from './approvalItem'

export type TransferItem = ApprovalItem
export type TransferCommit = () => boolean
export type TransferReceipt = { title: string; detail: string }
type TransferAction = 'backup' | 'restore' | 'print' | 'share' | 'download'

export type TransferDecision = TransferReceipt & {
  item: TransferItem
  confirmLabel: string
  execute: (commit: TransferCommit) => Promise<TransferReceipt | void> | TransferReceipt | void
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
  | { step: 'preparing' | 'working'; id: number; title: string; committed?: boolean }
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
  private request: TransferRequest | null = null
  // Retain a committed handoff and its receipt until it finishes or the grown-up dismisses the receipt.
  private committedId: number | null = null
  private listeners = new Set<() => void>()

  private readonly active: () => boolean

  constructor(active: () => boolean) { this.active = active }

  snapshot = () => this.view
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private show(view: TransferView) {
    this.view = view
    this.listeners.forEach((listener) => listener())
  }

  setScope(scope: string | null) {
    if (scope === this.scope) return
    this.scope = scope
    this.invalidate()
  }

  invalidate = () => {
    if (this.committedId === null) this.reset()
  }

  private reset() {
    this.committedId = null
    this.request = null
    if (this.view.step !== 'idle') this.show(idle)
  }

  start(request: TransferRequest, scope: string | null): boolean {
    if (this.view.step !== 'idle' || !scope || scope !== this.scope || !this.active()) return false
    const id = ++this.sequence
    this.request = request
    this.show({ step: 'challenge', id, question: createGrownUpQuestion(id) })
    return true
  }

  private current(id: number) {
    return this.active() && this.view.step !== 'idle' && this.view.id === id
  }

  cancel(id: number) {
    if (this.view.step === 'idle' || this.view.id !== id) return
    if (this.view.step === 'working' && this.committedId === id) return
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
    if (!request || view.step !== 'decide' || !this.current(id) || !sameItem(view.decision.item, item)) return
    const { decision } = view
    const currentItem = () => request.currentItem ? request.currentItem() : decision.item
    if (!sameItem(item, currentItem())) {
      this.invalidate()
      return
    }
    this.show({ step: 'working', id, title: labels[request.action][1] })
    const commit = () => {
      if (this.committedId !== null || !this.current(id) || this.view.step !== 'working' || !sameItem(item, currentItem())) return false
      this.committedId = id
      // Publish after the synchronous handoff, so no subscriber runs between the final check and the OS call.
      queueMicrotask(() => {
        if (this.committedId === id && this.view.step === 'working') this.show({ ...this.view, committed: true })
      })
      return true
    }
    try {
      const receipt = await decision.execute(commit)
      if (this.committedId === id || this.current(id)) {
        if (receipt) this.notice(id, receipt)
        else this.reset()
      }
    } catch (error) {
      if (this.committedId === id || this.current(id)) this.notice(id, request.failure(error))
    }
  }

  private notice(id: number, receipt: TransferReceipt) {
    this.request = null
    this.show({ step: 'notice', id, ...receipt })
  }
}
