// The grown-up check before Delete, Start over and Clear drawing: a question, then a decision about this one drawing.
// Holding the button only opens it. Every way out but the decision leaves the drawing as it was, and the next time starts
// with a new question. No React Native imports, so the scripts drive this in Node.
import { createGrownUpQuestion } from '../photos/photoSaveFlow'
import type { GrownUpQuestion } from '../../../../shared/approvalItem'

/** `changed`: the drawing isn't the one that was approved any more. `full`: there is no space to keep it. */
export type RemovalProblem = 'failed' | 'full' | 'changed' | 'taken'

/** The one drawing the check is about. `remove` acts on exactly the version that was read. */
export type RemovalTarget = {
  title: string
  /** Whether there is anything to keep in Recently Deleted. */
  kept: boolean
  remove: (isCurrent: () => boolean) => Promise<'done' | RemovalProblem>
}

export type RemovalState =
  | { step: 'idle' }
  | { step: 'reading' }
  | { step: 'question'; question: GrownUpQuestion; wrong: boolean }
  | { step: 'decide'; title: string; kept: boolean }
  | { step: 'working' }
  | { step: 'problem'; problem: RemovalProblem }

export function createRemovalFlow({ changed, random }: { changed: (state: RemovalState) => void; random?: () => number }) {
  let released: (() => void) | undefined
  let state: RemovalState = { step: 'idle' }
  let target: RemovalTarget | null = null
  // Each check has its own number. Anything that belongs to an earlier one is ignored.
  let check = 0
  let questions = 0

  function set(next: RemovalState) {
    state = next
    changed(next)
  }
  function ask(wrong: boolean) {
    questions += 1
    set({ step: 'question', question: createGrownUpQuestion(questions, random), wrong })
  }
  function close() {
    check += 1
    target = null
    set({ step: 'idle' })
    released?.()
  }

  return {
    get state() { return state },
    /** Runs when a check is over, whatever came of it: the page can be drawn on again. */
    onReleased(callback: (() => void) | undefined) { released = callback },
    /** `read` holds the page still and says what would go. Null: there is nothing to remove. */
    async open(read: () => Promise<RemovalTarget | null>) {
      if (state.step !== 'idle') return
      const current = check += 1
      set({ step: 'reading' })
      let found: RemovalTarget | null | 'failed'
      try { found = await read() } catch { found = 'failed' }
      if (current !== check) {
        // Cancelled while the page was being held, so nothing else lets go of it. A newer check still needs it.
        if (state.step === 'idle') released?.()
        return
      }
      if (found === 'failed') return set({ step: 'problem', problem: 'failed' })
      if (!found) return close()
      target = found
      ask(false)
    },
    answer(questionId: number, choice: number) {
      if (state.step !== 'question' || state.question.id !== questionId || !target) return
      if (choice !== state.question.answer) return ask(true)
      set({ step: 'decide', title: target.title, kept: target.kept })
    },
    /** Resolves true once the drawing is gone. */
    async decide() {
      if (state.step !== 'decide' || !target) return false
      const { remove } = target
      const current = check
      set({ step: 'working' })
      let result: 'done' | RemovalProblem
      try { result = await remove(() => current === check) } catch { result = 'failed' }
      if (current !== check) return result === 'done'
      if (result === 'done') close()
      else set({ step: 'problem', problem: result })
      return result === 'done'
    },
    /**
     * Cancel, Back, leaving the screen or the app. Once the decision is being carried out it is too late to take it back
     * with Cancel, so only `leave` (the screen is gone) ends that.
     */
    cancel(leave = false) {
      if (state.step === 'idle' || (state.step === 'working' && !leave)) return
      close()
    },
  }
}

export type RemovalFlow = ReturnType<typeof createRemovalFlow>

export type RemovalAction = 'delete' | 'start-over' | 'clear' | 'remove-forever' | 'remove-unreadable' | 'restore-marks'

/** What each action is called, and what it does to the drawing. */
export const removalText: Record<RemovalAction, { question: string; action: string; working: string; effect: string; failed: string; untouched: string }> = {
  delete: {
    question: 'Delete this drawing?', action: 'Delete drawing', working: 'Moving it to Recently Deleted…', effect: 'It leaves My drawings.',
    failed: 'Couldn’t delete this drawing', untouched: 'Nothing was deleted.',
  },
  'start-over': {
    question: 'Start over?', action: 'Start over', working: 'Starting a new page…', effect: 'The page becomes empty.',
    failed: 'Couldn’t start over', untouched: 'Your drawing is still here.',
  },
  clear: {
    question: 'Clear this drawing?', action: 'Clear drawing', working: 'Clearing the page…', effect: 'The page becomes empty.',
    failed: 'Couldn’t clear this drawing', untouched: 'Your drawing is still here.',
  },
  'remove-forever': {
    question: 'Remove this drawing for good?', action: 'Remove for good', working: 'Removing drawing…',
    effect: 'You can’t bring it back from Recently Deleted. Restoring an older backup could bring it back.',
    failed: 'Couldn’t finish removing this drawing', untouched: '',
  },
  'remove-unreadable': {
    question: 'Remove the unreadable drawing?', action: 'Remove unreadable drawing', working: 'Removing drawing…',
    effect: 'This removes one unreadable drawing. Restoring an older backup could bring deleted work back.',
    failed: 'Couldn’t finish removing the unreadable drawing', untouched: '',
  },
  'restore-marks': {
    question: 'Restore marks without the photo?', action: 'Restore marks without the photo', working: 'Restoring marks…',
    effect: 'Your marks will go back to My drawings. Missing photos will be left out.',
    failed: 'Couldn’t finish restoring the marks', untouched: '',
  },
}

export function isRecoveryDecision(action: RemovalAction) {
  return action === 'remove-forever' || action === 'remove-unreadable' || action === 'restore-marks'
}

export const recentlyDeletedNote = (kept: boolean) => kept
  ? 'It stays on this device in Recently Deleted, and a grown-up can bring it back.'
  : 'Nothing is drawn on it, so it won’t be in Recently Deleted.'

export function removalProblemText(action: RemovalAction, problem: RemovalProblem) {
  const { failed, untouched } = removalText[action]
  if (isRecoveryDecision(action)) {
    if (problem === 'changed') return { title: 'Recently Deleted changed', detail: 'Go back and check the list before you try again.' }
    if (problem === 'taken') return { title: 'A newer drawing is in its place', detail: 'Both drawings are safe. Make room in My drawings, then try again.' }
    if (problem === 'full') return { title: 'This device is full', detail: 'Free up some space, then try again.' }
    return { title: failed, detail: 'Go back to Recently Deleted to see what’s still there.' }
  }
  if (problem === 'full') return { title: 'This device is full', detail: `${untouched} There isn’t enough space to keep it in Recently Deleted. Free up some space, then try again.` }
  if (problem === 'changed') return { title: 'This drawing just changed', detail: `${untouched} Look at it again before you decide.` }
  return { title: failed, detail: `${untouched} Check that there’s space on this device and try again.` }
}
