import type { FileChecksumInfo, FileChecksums } from './ftp-checksums.js'
import { useEffect, useState } from 'react'
import { IconCheckOutlineRegular, IconCloseOutlineRegular, IconCopyOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { loadFileChecksums, type FilePaneTarget } from './client-api.js'
import { copyText } from './copy-remote-url.js'
import { formatFileTime } from './file-entry-time.js'
import { t } from './i18n.js'

type Details = FileChecksumInfo & { path: string; size: number; modifiedAt?: number; modifiedAtText?: string }

// The inline and expanded preview share a request. An unsupported or slow
// checksum extension must never prevent the file information from opening.
export function useRemoteFileDetails(target: FilePaneTarget | undefined, file: Details | undefined, size: string) {
  const [extra, setExtra] = useState<{ file: Details; sums: FileChecksums }>()
  const { endpointId, paneId, sessionId } = target ?? {}
  useEffect(() => {
    if (!endpointId?.startsWith('ftp:') || !paneId || !file?.canQueryChecksums || file.modifiedAt === undefined) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    const scope = { endpointId, paneId, ...(sessionId ? { sessionId } : {}) }
    const { path, size, modifiedAt } = file
    void loadFileChecksums(scope, { path, size, modifiedAt }, controller.signal)
      .then(sums => { if (!controller.signal.aborted) setExtra({ file, sums }) })
      .catch(() => { /* Metadata is optional. Never try a download. */ })
      .finally(() => clearTimeout(timeout))
    return () => { controller.abort(); clearTimeout(timeout) }
  }, [endpointId, paneId, sessionId, file])

  if (!file || !endpointId?.startsWith('ftp:')) return null
  const sums = { ...file.checksums, ...(extra?.file === file ? extra.sums : {}) }
  const modified = formatFileTime({ ...file, modifiedAt: file.modifiedAt ?? 0 }).full
  return <dl className="dsh-ssh-remote-details">
    <dt>{t('file-transfer-workspace.size')}</dt><dd>{size}</dd>
    {modified !== '—' && <><dt>{t('file-transfer-workspace.modified')}</dt><dd>{modified}</dd></>}
    {sums.md5 && <Checksum key={sums.md5} name="MD5" value={sums.md5} />}
    {sums.sha256 && <Checksum key={sums.sha256} name="SHA-256" value={sums.sha256} />}
  </dl>
}

function Checksum({ name, value }: { name: string; value: string }) {
  const [copied, setCopied] = useState<boolean>()
  useEffect(() => {
    if (copied === undefined) return
    const timer = setTimeout(() => setCopied(undefined), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  const label = copied === undefined ? t('checksum.copy', [name]) : copied ? t('checksum.copied') : t('checksum.failed')
  const Icon = copied === undefined ? IconCopyOutlineRegular : copied ? IconCheckOutlineRegular : IconCloseOutlineRegular
  return <><dt>{name}</dt><dd><code>{value}</code>
    <button className="dsh-ssh-icon-button" type="button" aria-label={label} title={label}
      onClick={event => { void copyText(value, event.currentTarget).then(setCopied, () => setCopied(false)) }}>
      <Icon size={14} />
    </button>
  </dd></>
}
