import { useCallback, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { IconEditOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ApiError, createFileEndpointDirectory, renameFileEndpointEntry, type SftpEntryView, type FilePaneTarget } from './client-api.js'
import { t } from './i18n.js'
import { isRemoteDirectoryName } from './remote-directory-name.js'
import { Dialog, Field, errorMessage } from './ui-components.js'
import { useSshLocale } from './use-ssh-locale.js'

type FolderTarget = FilePaneTarget & { endpointName: string }

export function useRemoteNames(target: FolderTarget | undefined, directory: string | undefined, busy: boolean, onChanged: () => void) {
  useSshLocale()
  const [editor, setEditor] = useState<'create' | SftpEntryView>()
  const close = useCallback(() => setEditor(undefined), [])
  useLayoutEffect(close, [target?.paneId, target?.endpointId, target?.sessionId, directory, close])
  const disabled = busy || directory === undefined
  const label = t('new-folder.title')
  const button = target && <button type="button" aria-label={label} title={label} disabled={disabled} onClick={() => setEditor('create')}><FolderPlus /></button>
  const rename = target && !disabled ? (entry: SftpEntryView) => setEditor(entry) : undefined
  const overlay = target && directory !== undefined && editor && <RemoteNameDialog entry={editor === 'create' ? undefined : editor} target={target} directory={directory} onClose={close} onChanged={onChanged} />
  return { button, overlay, active: !!editor, rename }
}

export function RenameButton({ entry, onRename, className }: { entry: SftpEntryView; onRename(entry: SftpEntryView): void; className?: string }) {
  const label = t('rename.entry', [entry.name])
  return <button type="button" className={'dsh-ssh-rename ' + (className ?? '')} aria-label={label} title={label} draggable={false}
    onClick={event => { event.stopPropagation(); onRename(entry) }}><IconEditOutlineRegular size={14} /></button>
}

function FolderPlus(): JSX.Element {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 5a1.5 1.5 0 0 1 1.5-1.5H8l2 2h6.5A1.5 1.5 0 0 1 18 7v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15zM10 8.5v5M7.5 11h5" />
  </svg>
}

function RemoteNameDialog({ target, entry, directory, onClose, onChanged }: { entry: SftpEntryView | undefined; target: FolderTarget; directory: string; onClose(): void; onChanged(): void }): JSX.Element {
  const formId = useId()
  const input = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController>()
  const [name, setName] = useState(entry?.name ?? '')
  useLayoutEffect(() => {
    if (!entry) return
    const dot = entry.kind === 'file' ? entry.name.lastIndexOf('.') : -1
    input.current?.setSelectionRange(0, dot > 0 ? dot : entry.name.length)
  }, [entry])
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  useLayoutEffect(() => () => request.current?.abort(), [])
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (request.current) return
    if (!isRemoteDirectoryName(name)) { setError(entry ? t('rename.invalid') : t('new-folder.invalid')); input.current?.focus(); return }
    const controller = new AbortController()
    request.current = controller
    setSaving(true)
    setError(undefined)
    try {
      if (entry) await renameFileEndpointEntry(target, directory, entry.name, name, controller.signal)
      else await createFileEndpointDirectory(target, directory, name, controller.signal)
    } catch (reason) {
      if (controller.signal.aborted) return
      request.current = undefined
      setSaving(false)
      setError(!entry ? folderError(reason)
        : reason instanceof ApiError && reason.body?.code === 'RENAME_EXISTS' ? t('new-folder.exists')
        : errorMessage(reason))
      input.current?.select()
      return
    }
    if (controller.signal.aborted) return
    onClose()
    onChanged()
  }
  return <Dialog variant="confirmation" dismissible={!saving} className="dsh-ssh-new-folder" title={entry ? t('rename.title') : t('new-folder.title')} subtitle={`${target.endpointName} · ${directory}`} onClose={onClose}>
    <form id={formId} onSubmit={event => { void submit(event) }}>
      <Field label={entry ? t('rename.name') : t('new-folder.name')}>
        <input ref={input} data-modal-autofocus autoComplete="off" spellCheck={false} required maxLength={255} readOnly={saving} value={name} aria-invalid={Boolean(error)} aria-describedby={error ? formId + '-error' : undefined}
          onChange={event => { setName(event.target.value); setError(undefined) }}
          onKeyDown={event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault() }} />
      </Field>
    </form>
    {error && <p id={formId + '-error'} className="dsh-ssh-inline-error" role="alert">{error}</p>}
    <div className="dsh-ssh-dialog-actions">
      <button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close disabled={saving} onClick={onClose}>{t('client.cancel')}</button>
      <button type="submit" form={formId} className="dsh-ssh-primary-button" disabled={saving || !name.trim() || entry?.name === name}>{entry ? (saving ? t('rename.saving') : t('rename.title')) : saving ? t('new-folder.creating') : t('new-folder.create')}</button>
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
