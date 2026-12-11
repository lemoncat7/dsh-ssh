import { FTPError } from 'basic-ftp'
import type { RemoteFileSystemSession } from './remote-files.js'
import { RemoteFileSystems } from './remote-file-systems.js'

interface SessionEntry {
  endpointId: string
  revision: string
  session: RemoteFileSystemSession | undefined
  queue: Promise<unknown>
  lastUsedAt: number
  active: boolean
}

/** Keeps one sequential control session per browser pane without sharing it with transfer jobs. */
export class EndpointSessionManager {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly timer: ReturnType<typeof setInterval>
  private closed = false

  constructor(private readonly files: RemoteFileSystems, private readonly idleMs = 60_000) {
    this.timer = setInterval(() => this.collect(), Math.min(idleMs, 30_000))
    this.timer.unref?.()
  }

  run<T>(paneId: string, endpointId: string, operation: (session: RemoteFileSystemSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    validatePaneId(paneId)
    return this.enqueue(paneId, endpointId, '', operation, signal)
  }

  runActivity<T>(sessionId: string, endpointId: string, revision: string, operation: (session: RemoteFileSystemSession) => Promise<T>, signal?: AbortSignal, authorizeDirectoryRetry?: () => void): Promise<T> {
    // Chat-scoped browsers cannot collide with a caller-supplied pane id.
    return this.enqueue(JSON.stringify([sessionId, endpointId]), endpointId, revision, operation, signal, authorizeDirectoryRetry)
  }

  private enqueue<T>(paneId: string, endpointId: string, revision: string, operation: (session: RemoteFileSystemSession) => Promise<T>, signal?: AbortSignal, authorizeDirectoryRetry?: () => void): Promise<T> {
    if (this.closed) throw Object.assign(new Error('file browsing service is closed'), { status: 503 })
    if (signal?.aborted) return Promise.reject(signal.reason)
    let entry = this.entries.get(paneId)
    if (entry === undefined || entry.endpointId !== endpointId || entry.revision !== revision) {
      if (entry !== undefined) {
        const stale = entry
        void stale.queue.catch(() => undefined).finally(() => stale.session?.close())
      }
      entry = { endpointId, revision, session: undefined, queue: Promise.resolve(), lastUsedAt: Date.now(), active: false }
      this.entries.set(paneId, entry)
    }
    const target = entry
    const task = target.queue.catch(() => undefined).then(async () => {
      if (this.closed) throw Object.assign(new Error('file browsing service is closed'), { status: 503 })
      signal?.throwIfAborted()
      target.active = true
      try {
        const reused = target.session
        if (reused && !reused.isClosed?.()) {
          try { return await operation(reused) }
          catch (error) {
            // A half-open control connection can look healthy until the first command.
            if (!authorizeDirectoryRetry || this.closed || !isFtpConnectionError(reused, error)) throw error
            signal?.throwIfAborted()
            authorizeDirectoryRetry()
          }
        }
        reused?.close()
        target.session = undefined
        target.session = await this.files.connect(endpointId, signal)
        if (this.closed) throw Object.assign(new Error('file browsing service is closed'), { status: 503 })
        signal?.throwIfAborted()
        return await operation(target.session)
      }
      catch (error) { target.session?.close(); target.session = undefined; throw error }
      finally { target.active = false; target.lastUsedAt = Date.now() }
    })
    target.queue = task
    if (!signal) return task
    // Let a departed caller leave immediately. The internal queue still waits for
    // the active operation and skips this one if it was cancelled before its turn.
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  close(paneId: string): void { const entry = this.entries.get(paneId); entry?.session?.close(); this.entries.delete(paneId) }
  closeAll(): void {
    this.closed = true
    clearInterval(this.timer)
    for (const entry of this.entries.values()) entry.session?.close()
    this.entries.clear()
  }

  private collect(): void {
    const cutoff = Date.now() - this.idleMs
    for (const [id, entry] of this.entries) if (!entry.active && entry.lastUsedAt < cutoff) this.close(id)
  }
}

function validatePaneId(value: string): void {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(value)) throw Object.assign(new Error('invalid file pane id'), { status: 400 })
}

function isFtpConnectionError(session: RemoteFileSystemSession, error: unknown): boolean {
  // RFC 959: 421 closes the control session, even before the peer sends TCP FIN.
  if (error instanceof FTPError) return error.code === 421
  if (!(error instanceof Error)) return false
  const { code, status } = error as Error & { code?: unknown; status?: unknown }
  if (status !== undefined || typeof code === 'number') return false
  // A passive endpoint can refuse or lose its data socket while the saved
  // control socket still answers PWD/EPSV. Reconnecting refreshes both.
  if (typeof code === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_SOCKET_CLOSED'].includes(code)) return true
  if (!session.isClosed?.()) return false
  // basic-ftp reports FIN, close and socket timeout with these messages and no errno.
  const message = error.message.replace(/^Client is closed because /, '')
  return /^(?:Timeout|Socket closed due to transmission error) \((?:control|data) socket\)$/.test(message)
    || message === 'Server sent FIN packet unexpectedly, closing connection.' || message === 'Server closed connection unexpectedly.'
}
