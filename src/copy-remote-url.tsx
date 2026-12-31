import { useEffect, useRef, useState } from 'react'
import { IconCheckOutlineRegular, IconCloseOutlineRegular, IconCopyOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from './i18n.js'
import { remoteFileUrl, type RemoteUrlTarget } from './remote-file-url.js'

export async function copyText(value: string, button: HTMLButtonElement): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch { /* Browser policy may still allow copying a selection. */ }
  // LAN deployments over HTTP may not have the Clipboard API. Stay inside the open dialog.
  if (!button.isConnected) return false
  const field = document.createElement('textarea')
  field.value = value
  field.readOnly = true
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
  const focused = document.activeElement
  try {
    button.parentElement?.append(field)
    field.select()
    return document.execCommand('copy')
  } finally {
    field.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}

export function CopyRemoteUrl({ target, entry, className }: {
  target: RemoteUrlTarget
  entry: { name: string; path: string }
  className?: string
}): JSX.Element {
  const [result, setResult] = useState<'copied' | 'failed'>()
  const timer = useRef<number>()
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = async (button: HTMLButtonElement): Promise<void> => {
    let copied = false
    try { copied = await copyText(remoteFileUrl(target, entry.path), button) }
    catch { /* Invalid address or clipboard denied. */ }
    if (!button.isConnected) return
    setResult(copied ? 'copied' : 'failed')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setResult(undefined), 1800)
  }
  const message = result === 'copied' ? t('remote-url.copied') : result === 'failed' ? t('remote-url.failed') : undefined
  const Icon = result === 'copied' ? IconCheckOutlineRegular : result === 'failed' ? IconCloseOutlineRegular : IconCopyOutlineRegular
  return <button type="button" className={className ? 'dsh-ssh-copy-url ' + className : 'dsh-ssh-copy-url'} draggable={false}
    aria-label={t('remote-url.copyEntry', [entry.name])} title={message ?? t('remote-url.copy')} data-result={result}
    onClick={event => { event.stopPropagation(); void copy(event.currentTarget) }}>
    <Icon size={14} />
    <span className="sr-only" role="status">{message}</span>
  </button>
}
