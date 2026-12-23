import { useCallback, useId, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { ApiError, createFileEndpointDirectory, type FilePaneTarget } from './client-api.js'
import { HostActionMenu } from './host-action-menu.js'
import { t } from './i18n.js'
import { isRemoteDirectoryName } from './remote-directory-name.js'
import { Dialog, Field, errorMessage } from './ui-components.js'
import { useSshLocale } from './use-ssh-locale.js'

type FolderTarget = FilePaneTarget & { endpointName: string }

/** The toolbar and the file list both create in the displayed directory. */
export function useNewFolder(target: FolderTarget | undefined, directory: string | undefined, busy: boolean, onCreated: () => void) {
  useSshLocale()
  const [open, setOpen] = useState<'dialog' | { x: number; y: number }>()
  const close = useCallback(() => setOpen(undefined), [])
  useLayoutEffect(close, [target?.paneId, target?.endpointId, target?.sessionId, directory, close])
  const disabled = busy || directory === undefined
  const show = (): void => { if (!disabled) setOpen('dialog') }
  const label = t('new-folder.title')
  const onContextMenu = (event: MouseEvent<HTMLElement>): void => {
    if (!target || disabled || event.defaultPrevented || event.shiftKey) return
    if (event.target instanceof Element && event.target.closest('button,a,input,textarea,[contenteditable]')) return
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return
    event.preventDefault()
    event.stopPropagation()
    setOpen({ x: event.clientX, y: event.clientY })
  }
  const button = target && <button type="button" aria-label={label} title={label} disabled={disabled} onClick={show}><FolderPlus /></button>
  const overlay = target && directory !== undefined && open && (open === 'dialog'
    ? <NewFolderDialog target={target} directory={directory} onClose={close} onCreated={onCreated} />
    : <HostActionMenu anchor={open} label={label} onDismiss={close} onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') { event.stopPropagation(); close() }
    }}>
      <button type="button" role="menuitem" disabled={disabled} onClick={show}><FolderPlus />{label}</button>
    </HostActionMenu>)
  return { button, onContextMenu, overlay, active: open !== undefined }
}

function FolderPlus(): JSX.Element {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 5a1.5 1.5 0 0 1 1.5-1.5H8l2 2h6.5A1.5 1.5 0 0 1 18 7v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15zM10 8.5v5M7.5 11h5" />
  </svg>
}

function NewFolderDialog({ target, directory, onClose, onCreated }: { target: FolderTarget; directory: string; onClose(): void; onCreated(): void }): JSX.Element {
  const formId = useId()
  const input = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController>()
  const [name, setName] = useState('')
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  useLayoutEffect(() => () => request.current?.abort(), [])
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (request.current) return
    if (!isRemoteDirectoryName(name)) { setError(t('new-folder.invalid')); input.current?.focus(); return }
    const controller = new AbortController()
    request.current = controller
    setSaving(true)
    setError(undefined)
    try {
      await createFileEndpointDirectory(target, directory, name, controller.signal)
    } catch (reason) {
      if (controller.signal.aborted) return
      request.current = undefined
      setSaving(false)
      setError(folderError(reason))
      input.current?.select()
      return
    }
    if (controller.signal.aborted) return
    onClose()
    onCreated()
  }
  return <Dialog variant="confirmation" dismissible={!saving} className="dsh-ssh-new-folder" title={t('new-folder.title')} subtitle={`${target.endpointName} · ${directory}`} onClose={onClose}>
    <form id={formId} onSubmit={event => { void submit(event) }}>
      <Field label={t('new-folder.name')}>
        <input ref={input} data-modal-autofocus autoComplete="off" spellCheck={false} required maxLength={255} readOnly={saving} value={name} aria-invalid={Boolean(error)} aria-describedby={error ? formId + '-error' : undefined}
          onChange={event => { setName(event.target.value); setError(undefined) }}
          onKeyDown={event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault() }} />
      </Field>
    </form>
    {error && <p id={formId + '-error'} className="dsh-ssh-inline-error" role="alert">{error}</p>}
    <div className="dsh-ssh-dialog-actions">
      <button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close disabled={saving} onClick={onClose}>{t('client.cancel')}</button>
      <button type="submit" form={formId} className="dsh-ssh-primary-button" disabled={saving || !name.trim()}>{saving ? t('new-folder.creating') : t('new-folder.create')}</button>
    </div>
  </Dialog>
}

function folderError(reason: unknown): string {
  if (reason instanceof ApiError) {
    switch (reason.body?.code) {
      case 'DIRECTORY_EXISTS': return t('new-folder.exists')
      case 'DIRECTORY_PERMISSION_DENIED': return t('new-folder.permission')
      case 'DIRECTORY_REJECTED': return t('new-folder.rejected')
    }
  }
  return errorMessage(reason)
}
