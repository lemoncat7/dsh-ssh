import type { UploadOptions } from './sftp-upload-writer.js'
import { randomUUID } from 'node:crypto'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { RemoteFileSystems } from './remote-file-systems.js'
import { remoteJoin } from './remote-files.js'

/** Stage first: partial uploads never appear under the requested filename. */
export async function uploadEndpointFile(files: RemoteFileSystems, endpointId: string, directory: string, name: string, source: Readable, signal: AbortSignal, expectedSize?: number, assertAllowed: () => void = () => {}, upload?: UploadOptions) {
  if (!name || name === '.' || name === '..' || /[\\/\0\r\n]/.test(name)) throw new Error('无效的上传文件名')
  if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 0)) throw new Error('无效的上传大小')
  signal.throwIfAborted(); assertAllowed()
  const session = await files.connect(endpointId, signal)
  let staging: string | undefined
  try {
    const parent = await session.stat(directory, signal)
    if (parent.kind !== 'directory') throw new Error('上传目标不是目录')
    const target = remoteJoin(parent.path, name)
    staging = remoteJoin(parent.path, `.dsh-upload-${randomUUID()}.part`)
    let size = 0
    const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      try {
        signal.throwIfAborted(); assertAllowed(); size += chunk.length
        if (expectedSize !== undefined && size > expectedSize) throw new Error('上传内容超出声明的大小')
        callback(null, chunk)
      } catch (error) { callback(error as Error) }
    } })
    // Small inputs can finish before FTP replies to STOR. Both pipeline and
    // basic-ftp may then remove their listeners before teardown destroys meter.
    // Keep this stream-local guard; stop still rejects the request below.
    meter.on('error', () => {})
    const controller = new AbortController()
    const transferSignal = AbortSignal.any([signal, controller.signal])
    let failure: { error: unknown } | undefined
    const stop = (error: unknown): never => {
      failure ??= { error }
      controller.abort(error)
      meter.destroy(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
    await Promise.allSettled([
      pipeline(source, meter, { signal: transferSignal }).catch(stop),
      Promise.resolve().then(() => session.upload(staging!, meter, false, transferSignal, upload)).catch(stop),
    ])
    // Preserve the initiating permission/transport error, rather than the
    // AbortError emitted by the other half when stop cancels it.
    if (failure) throw failure.error
    signal.throwIfAborted(); assertAllowed()
    if (expectedSize !== undefined && size !== expectedSize) throw new Error('上传大小不一致，请重试')
    const saved = await session.stat(staging, signal)
    if (saved.kind !== 'file' || saved.size !== size) throw new Error('远端保存大小不一致，请重试')
    await session.move(staging, target, signal)
    staging = undefined
    return { path: target, name, size }
  } finally {
    if (staging) await session.remove(staging, false, AbortSignal.timeout(5_000)).catch(() => {})
    session.close()
  }
}
