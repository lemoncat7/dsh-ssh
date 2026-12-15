import type { SftpEntryView } from './client-api.js'

const compactTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})
const fullTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
})

export function formatFileTime({ modifiedAt, modifiedAtText }: Pick<SftpEntryView, 'modifiedAt' | 'modifiedAtText'>) {
  if (modifiedAt > 0 && Number.isFinite(new Date(modifiedAt).getTime())) {
    return { compact: compactTime.format(modifiedAt), full: fullTime.format(modifiedAt) }
  }
  // FTP LIST can omit the year or timezone. Zero means there is no timestamp.
  const text = modifiedAtText?.trim() || '—'
  return { compact: text, full: text }
}
