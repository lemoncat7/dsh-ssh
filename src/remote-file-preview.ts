import { Writable } from 'node:stream'
import type { RemoteFileSystemSession } from './remote-files.js'
import { mimeTypeFor, previewKind, type SftpFilePreview } from './sftp.js'
import { MAX_TEXT_PREVIEW_BYTES, previewWithoutReading, textPreview } from './text-preview.js'

/** Bounded preview shared with FTP panes. Large files are never downloaded to sniff text. */
export async function readRemoteFilePreview(session: RemoteFileSystemSession, path: string, signal?: AbortSignal): Promise<SftpFilePreview> {
  const entry = await session.stat(path, signal)
  if (entry.kind !== 'file') throw Object.assign(new Error('只能预览普通文件'), { status: 400 })
  const mimeType = mimeTypeFor(entry.path)
  const base: SftpFilePreview = {
    path: entry.path, name: entry.name, size: entry.size, mimeType, kind: previewKind(mimeType),
    modifiedAt: entry.modifiedAt, ...(entry.modifiedAtText ? { modifiedAtText: entry.modifiedAtText } : {}),
    ...(entry.checksums ? { checksums: entry.checksums } : {}),
    ...(entry.canQueryChecksums ? { canQueryChecksums: true } : {}),
  }
  const immediate = previewWithoutReading(base)
  if (immediate) return immediate
  const chunks: Buffer[] = []
  let size = 0
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) {
    size += chunk.length
    if (size > MAX_TEXT_PREVIEW_BYTES) { done(new Error('文件在读取期间超过预览大小限制')); return }
    chunks.push(Buffer.from(chunk)); done()
  } })
  await session.download(entry.path, sink, signal, { size: entry.size, concurrency: 4 })
  return textPreview(base, Buffer.concat(chunks, size))
}
