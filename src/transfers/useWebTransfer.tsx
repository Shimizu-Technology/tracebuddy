import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import { TransferApproval } from '../../shared/transferApproval'
import type { TransferRequest } from '../../shared/transferApproval'
import './transfer.css'

export function useWebTransfer(scope: string | null) {
  const [approval] = useState(() => new TransferApproval(() => document.visibilityState === 'visible' && document.hasFocus()))
  const state = useSyncExternalStore(approval.subscribe, () => approval.snapshotForScope(scope))
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const open = state.step !== 'idle'
  const title = state.step === 'challenge' ? 'Grown-ups only' : open ? state.step === 'decide' ? state.decision.title : state.title : ''

  useLayoutEffect(() => {
    approval.setScope(scope)
    return () => approval.setScope(null)
  }, [approval, scope])

  useLayoutEffect(() => {
    const visibility = () => { if (document.visibilityState !== 'visible') approval.invalidate() }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', approval.invalidate)
    window.addEventListener('blur', approval.invalidate)
    window.addEventListener('popstate', approval.invalidate)
    window.addEventListener('hashchange', approval.invalidate)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', approval.invalidate)
      window.removeEventListener('blur', approval.invalidate)
      window.removeEventListener('popstate', approval.invalidate)
      window.removeEventListener('hashchange', approval.invalidate)
    }
  }, [approval])

  useLayoutEffect(() => {
    const element = dialog.current
    if (!open || !element) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    element.showModal()
    return () => {
      element.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [open])

  useLayoutEffect(() => {
    if (open) heading.current?.focus()
  }, [open, title])

  const close = () => { if (state.step !== 'idle') approval.cancel(state.id) }
  return {
    start: (request: TransferRequest) => approval.start(request, scope),
    sheet: <dialog ref={dialog} className="transfer-dialog" aria-labelledby={headingId}
      onCancel={(event) => { event.preventDefault(); close() }}>
      {open && <div className="transfer-content">
        <h2 ref={heading} id={headingId} tabIndex={-1}>{title}</h2>
        {state.step === 'challenge' && <>
          <p>Ask a grown-up to answer before continuing.</p>
          <p className="transfer-question" aria-label={state.question.text.replace('+', 'plus')}>{state.question.text}</p>
          <div className="transfer-choices">
            {state.question.choices.map((value) => <button key={value} className="secondary-button" type="button"
              onClick={() => { void approval.answer(state.id, value) }}>{value}</button>)}
          </div>
        </>}
        {state.step === 'decide' && <>
          <p>{state.decision.detail}</p>
          <button className="primary-button" type="button"
            onClick={() => { void approval.confirm(state.id, state.decision.item) }}>{state.decision.confirmLabel}</button>
        </>}
        {state.step === 'notice' && <p>{state.detail}</p>}
        {state.step === 'working' && state.exit
          ? <>
            <p role="status">{state.exit.detail}</p>
            <button className="secondary-button" type="button" onClick={close}>{state.exit.label}</button>
          </>
          : !(state.step === 'working' && state.committed) &&
          <button className="secondary-button" type="button" onClick={close}>{state.step === 'notice' ? 'Close' : 'Cancel'}</button>}
      </div>}
    </dialog>,
  }
}
