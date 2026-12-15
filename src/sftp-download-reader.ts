import { Readable } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { transferConcurrencyChoices } from './transfer-concurrency.js'

const defaultChunkSize = 32 * 1024
const maxChunkSize = 128 * 1024

function downloadChunkSize(sftp: SFTPWrapper, size: number, concurrency: number): number {
  // ssh2 splits larger reads into serial requests. Its negotiated limit is an
  // optional implementation detail, so keep the original size if unavailable.
  const limit = (sftp as SFTPWrapper & { _maxReadLen?: number })._maxReadLen
  if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) return defaultChunkSize
  return Math.min(limit, maxChunkSize, Math.max(defaultChunkSize, Math.ceil(size / concurrency)))
}

/** Refill completed reads independently, but deliver only consecutive file offsets. */
export function readSftpDownload(sftp: SFTPWrapper, path: string, size: number, concurrency: number, signal?: AbortSignal): Readable {
  if (!transferConcurrencyChoices.includes(concurrency)) throw new RangeError('Invalid SFTP concurrency')
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('Invalid SFTP file size')
  const chunkSize = downloadChunkSize(sftp, size, concurrency)
  const ready = new Map<number, Buffer>()
  let handle: Buffer | undefined
  let started = false
  let nextRead = 0
  let nextOutput = 0
  let active = 0
  let blocked = false

  const stream = new Readable({
    signal,
    highWaterMark: chunkSize,
    read() {
      blocked = false
      if (started) return pump()
      started = true
      // A pending _construct would defer destruction until OPEN replied.
      sftp.open(path, 'r', (error, value) => {
        if (error) return this.destroy(error)
        if (this.destroyed) return closeHandle(value)
        handle = value
        pump()
      })
    },
    destroy(error, done) {
      ready.clear()
      // A failed connection may never acknowledge CLOSE. Don't block cancellation.
      if (handle) closeHandle(handle)
      done(error)
    },
  })
  return stream

  function closeHandle(value: Buffer, done: () => void = () => {}): void {
    if ('readable' in sftp && sftp.readable === false) return done()
    sftp.close(value, done)
  }

  function pump(): void {
    if (!handle || stream.destroyed || blocked) return
    while (!blocked) {
      const data = ready.get(nextOutput)
      if (!data) break
      ready.delete(nextOutput)
      nextOutput += data.length
      blocked = !stream.push(data)
      if (stream.destroyed) return
    }
    if (nextOutput === size) {
      const closing = handle
      handle = undefined
      closeHandle(closing, () => stream.push(null))
      return
    }
    // Allow one extra window for reordering. A stalled first range must never
    // turn read-ahead into an unbounded in-memory copy of the rest of the file.
    while (!blocked && nextRead < size && active < concurrency && active + ready.size < 2 * concurrency) {
      const position = nextRead
      const length = Math.min(chunkSize, size - position)
      nextRead += length
      active++
      void readRange(handle, position, length).catch(error => stream.destroy(error))
    }
  }

  async function readRange(handle: Buffer, position: number, length: number): Promise<void> {
    const data = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const remaining = length - offset
      const bytes = await new Promise<number>((resolve, reject) =>
        sftp.read(handle, data, offset, remaining, position + offset, (error, bytesRead) =>
          error ? reject(error) : resolve(bytesRead)))
      if (stream.destroyed) return
      if (!Number.isInteger(bytes) || bytes <= 0 || bytes > remaining) throw new Error('SFTP download interrupted: incomplete file')
      offset += bytes
    }
    active--
    ready.set(position, data)
    pump()
  }
}
