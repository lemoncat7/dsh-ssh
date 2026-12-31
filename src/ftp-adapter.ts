import type { UploadOptions } from './sftp-upload-writer.js'
import net from 'node:net'
import tls, { type TLSSocket } from 'node:tls'
import type { Readable, Writable } from 'node:stream'
import { Client, FTPError, type FTPContext, type FTPResponse, type FileInfo } from 'basic-ftp'
import { SshCredentialVault } from './credentials.js'
import type { FtpProfile } from './domain.js'
import { NetworkDialer } from './network-dialer.js'
import type { RemoteDirectoryView, RemoteEndpointView, RemoteFileEntry, RemoteFileSystemAdapter, RemoteFileSystemSession } from './remote-files.js'
import { endpointId, remoteJoin, remoteName, remoteParent, sortRemoteEntries } from './remote-files.js'
import { SshStore } from './store.js'
import { queryFtpChecksums, type FileChecksumInfo, type FileChecksums } from './ftp-checksums.js'
import { FtpListingClient } from './ftp-listing-client.js'

const FTP_FINAL_REPLY_TIMEOUT_MS = 20_000

export class FtpFileSystemAdapter implements RemoteFileSystemAdapter {
  readonly kind = 'ftp' as const
  constructor(private readonly store: SshStore, private readonly credentials: SshCredentialVault, private readonly dialer: NetworkDialer) {}

  endpoint(id: string): RemoteEndpointView | undefined {
    const profile = this.store.ftpProfile(id)
    return profile === undefined ? undefined : ftpEndpoint(resolveFtpProfileUsername(this.store, profile))
  }

  endpoints(): RemoteEndpointView[] { return this.store.ftpProfiles().map(profile => ftpEndpoint(resolveFtpProfileUsername(this.store, profile))) }

  async connect(id: string, signal?: AbortSignal): Promise<RemoteFileSystemSession> {
    const profile = this.store.ftpProfile(id)
    if (profile === undefined) throw Object.assign(new Error(`FTP endpoint ${id} was not found`), { status: 404 })
    if (profile.authMode === 'anonymous') return connectFtpProfile(profile, '', this.dialer, signal)
    const entry = profile.credentialId === undefined ? undefined : this.store.credentialEntry(profile.credentialId)
    if (profile.credentialId !== undefined && (entry === undefined || entry.authType !== 'password')) throw new Error('FTP password credential entry was not found')
    const secrets = entry === undefined ? await this.credentials.readFtp(profile.id) : await this.credentials.readEntry(entry.id)
    if (!secrets.password) throw Object.assign(new Error('FTP password is not configured'), { code: 'CREDENTIAL_MISSING' })
    const resolved = entry === undefined ? profile : { ...profile, username: entry.username }
    return FtpFileSystemSession.open(ftpEndpoint(resolved), resolved, secrets.password, this.dialer, signal)
  }
}

export function resolveFtpProfileUsername(store: SshStore, profile: FtpProfile): FtpProfile {
  if (profile.authMode === 'anonymous') return { ...profile, username: 'anonymous' }
  if (profile.credentialId === undefined) return profile
  const entry = store.credentialEntry(profile.credentialId)
  return entry?.authType === 'password' ? { ...profile, username: entry.username } : profile
}

export async function connectFtpProfile(profile: FtpProfile, password: string, dialer: NetworkDialer, signal?: AbortSignal): Promise<RemoteFileSystemSession> {
  return FtpFileSystemSession.open(ftpEndpoint(profile), profile, password, dialer, signal)
}

class FtpFileSystemSession implements RemoteFileSystemSession {
  confirmationDeadline: number | undefined
  private closed = false
  private operationSignal: AbortSignal | undefined
  private constructor(readonly endpoint: RemoteEndpointView, private readonly profile: FtpProfile, private readonly client: FtpListingClient, dialer: NetworkDialer) {
    client.prepareTransfer = createPassiveTransfer(profile, dialer, () => this.operationSignal)
  }

  isClosed(): boolean { return this.closed || this.client.closed }

  static async open(endpoint: RemoteEndpointView, profile: FtpProfile, password: string, dialer: NetworkDialer, signal?: AbortSignal): Promise<FtpFileSystemSession> {
    signal?.throwIfAborted()
    const client = new FtpListingClient(profile.connectTimeoutMs, { allowSeparateTransferHost: false })
    const abort = (): void => client.close()
    signal?.addEventListener('abort', abort, { once: true })
    const tlsOptions: tls.ConnectionOptions = {
      host: profile.host,
      rejectUnauthorized: true,
      ...(net.isIP(profile.tlsServerName ?? profile.host) === 0 ? { servername: profile.tlsServerName ?? profile.host } : {}),
    }
    try {
      const raw = await dialer.connect(profile.host, profile.port, profile.proxy, profile.connectTimeoutMs, signal)
      if (signal?.aborted) { raw.destroy(); signal.throwIfAborted() }
      client.ftp.socket = profile.protocol === 'ftps-implicit'
        ? await secureControlSocket(raw, tlsOptions, profile.connectTimeoutMs, signal)
        : raw
      // basic-ftp arms the current control socket's timeout when the task begins.
      await handleWelcome(client)
      if (profile.protocol === 'ftps-explicit') {
        await client.send('AUTH TLS')
        client.ftp.socket = await secureControlSocket(raw, tlsOptions, profile.connectTimeoutMs, signal)
      }
      if (profile.protocol !== 'ftp') client.ftp.tlsOptions = tlsOptions
      // The control connection is otherwise idle throughout a large transfer.
      // TCP probes cannot be mistaken for a successful FTP reply like a NOOP can.
      raw.setKeepAlive(true, 10_000)
      await client.login(profile.authMode === 'anonymous' ? 'anonymous' : profile.username, profile.authMode === 'anonymous' ? 'anonymous@' : password)
      await client.useDefaultSettings()
      if (profile.initialPath !== '/') await client.cd(profile.initialPath)
      signal?.throwIfAborted()
      return new FtpFileSystemSession(endpoint, profile, client, dialer)
    } catch (error) {
      client.close()
      signal?.throwIfAborted()
      throw error
    } finally { signal?.removeEventListener('abort', abort) }
  }

  async list(value: string, signal?: AbortSignal): Promise<RemoteDirectoryView> {
    const requested = value.trim() || this.profile.initialPath
    const resolved = await this.resolveDirectory(requested, signal)
    // LIST/MLSD already provides regular file/directory metadata. Do not issue
    // serial CWD/PWD probes for every link: navigation resolves only the clicked
    // path. Keep unknown navigability distinct from a verified directory.
    const entries = (await this.run(() => this.client.list(resolved), signal)).map(entry => ftpEntry(resolved, entry))
    return { path: resolved, parent: remoteParent(resolved), entries: sortRemoteEntries(entries) }
  }

  async stat(value: string, signal?: AbortSignal): Promise<RemoteFileEntry> {
    const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '') || '/'
    if (normalized === '/') return { name: '/', path: '/', kind: 'directory', size: 0, modifiedAt: 0 }
    const parent = remoteParent(normalized) ?? '/'
    const resolved = await this.resolveDirectory(parent, signal)
    const info = (await this.run(() => this.client.list(resolved), signal)).find(entry => entry.name === remoteName(normalized))
    const match = info === undefined ? undefined : ftpEntry(resolved, info)
    if (match === undefined) throw Object.assign(new Error(`remote path ${value} was not found`), { status: 404 })
    if (match.kind === 'symlink' || match.kind === 'other') match.navigable = await this.isDirectory(match.path, signal)
    if (match.kind === 'file' && this.client.checksumMethods.some(({ key }) => !match.checksums?.[key])) match.canQueryChecksums = true
    return match
  }

  async checksums(entry: RemoteFileEntry, signal?: AbortSignal): Promise<FileChecksums> {
    if (entry.kind !== 'file') return {}
    return this.run(() => queryFtpChecksums(this.client.checksumMethods, entry.path, entry.size, entry.checksums ?? {},
      command => this.client.sendIgnoringError(command)), signal)
  }

  async download(value: string, destination: Writable, signal?: AbortSignal): Promise<void> {
    await this.transfer(() => this.client.downloadTo(destination, value), signal)
  }

  async upload(value: string, source: Readable, overwrite: boolean, signal?: AbortSignal, options?: UploadOptions): Promise<void> {
    if (!overwrite) {
      try { await this.stat(value, signal); throw Object.assign(new Error('A file with this name already exists'), { status: 409 }) }
      catch (error) { if ((error as { status?: number }).status !== 404) throw error }
    }
    await this.transfer(() => this.client.uploadFrom(source, value), signal, options?.onProgress)
  }

  private async transfer(operation: () => Promise<FTPResponse>, signal?: AbortSignal, onProgress?: UploadOptions['onProgress']): Promise<void> {
    const { ftp } = this.client
    let deadlineTimer: NodeJS.Timeout | undefined
    this.client.trackProgress(info => {
      onProgress?.(info.bytes)
      const data = ftp.dataSocket
      if (!data || !(info.type === 'upload' ? data.writableFinished : data.readableEnded)) return
      // basic-ftp 6.2.1 restores the control timeout immediately AFTER its last
      // progress callback. A pending 226 keeps the same data socket attached.
      // Early replies, errors and cancellation detach it before this microtask.
      queueMicrotask(() => {
        if (ftp.closed || ftp.dataSocket !== data || !ftp.socket.timeout || deadlineTimer) return
        // Bound the entire wait, even if the server keeps sending preliminary replies.
        const timeout = Math.max(ftp.timeout, FTP_FINAL_REPLY_TIMEOUT_MS)
        this.confirmationDeadline = Date.now() + timeout
        ftp.socket.setTimeout(0)
        deadlineTimer = setTimeout(() => {
          ftp.closeWithError(Object.assign(new Error('FTP final reply timed out after data transfer. Verify the destination before retrying.'), { code: 'FTP_CONFIRMATION_TIMEOUT' }))
        }, timeout)
      })
    })
    try { await this.run(operation, signal) }
    finally {
      clearTimeout(deadlineTimer)
      this.confirmationDeadline = undefined
      this.client.trackProgress()
    }
  }

  async createDirectory(value: string, signal?: AbortSignal): Promise<void> {
    if (/[\0\r\n]/.test(value)) throw new Error('Invalid FTP directory path')
    const response = await this.run(() => this.client.send('MKD ' + value), signal)
    if (response.code < 200 || response.code >= 300) throw new FTPError(response)
  }

  async ensureDirectory(value: string, signal?: AbortSignal): Promise<void> { await this.run(() => this.client.ensureDir(value), signal) }

  async move(sourcePath: string, destinationPath: string, signal?: AbortSignal, authorize?: () => void): Promise<void> {
    try { await this.stat(destinationPath, signal); throw Object.assign(new Error('destination already contains an entry with this name'), { status: 409 }) }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error }
    authorize?.()
    await this.run(() => this.client.rename(sourcePath, destinationPath), signal)
  }

  async remove(value: string, recursive: boolean, signal?: AbortSignal): Promise<void> {
    const entry = await this.stat(value, signal)
    if (entry.kind === 'directory') {
      if (!recursive) throw Object.assign(new Error('remote path is a directory'), { status: 409 })
      await this.run(() => this.client.removeDir(value), signal)
      return
    }
    await this.run(() => this.client.remove(value), signal)
  }

  close(): void { if (!this.closed) { this.closed = true; this.client.close() } }

  private async resolveDirectory(value: string, signal?: AbortSignal): Promise<string> {
    const previous = await this.run(() => this.client.pwd(), signal)
    try { await this.run(() => this.client.cd(value), signal); return await this.run(() => this.client.pwd(), signal) }
    finally { await this.run(() => this.client.cd(previous), signal).catch(() => {}) }
  }

  private async isDirectory(value: string, signal?: AbortSignal): Promise<boolean> {
    try { await this.resolveDirectory(value, signal); return true }
    catch { signal?.throwIfAborted(); return false }
  }

  private async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new Error('FTP session is closed')
    signal?.throwIfAborted()
    if (signal === undefined) return operation()
    const abort = (): void => this.close()
    this.operationSignal = signal
    signal.addEventListener('abort', abort, { once: true })
    try { return await operation() }
    finally { this.operationSignal = undefined; signal.removeEventListener('abort', abort) }
  }
}

function createPassiveTransfer(profile: FtpProfile, dialer: NetworkDialer, operationSignal: () => AbortSignal | undefined) {
  return async (ftp: FTPContext): Promise<FTPResponse> => {
    const signal = operationSignal()
    let response: FTPResponse
    let port: number
    try {
      response = await ftp.request('EPSV')
      port = parseEpsvPort(response.message)
    } catch {
      response = await ftp.request('PASV')
      port = parsePasvPort(response.message)
    }
    const raw = await dialer.connect(profile.host, port, profile.proxy, profile.connectTimeoutMs, signal)
    if (signal?.aborted || ftp.closed) {
      raw.destroy()
      signal?.throwIfAborted()
      throw new Error('FTP session is closed')
    }
    // LIST/RETR data can arrive before the control channel's 150 response makes
    // basic-ftp attach its pipeline. Buffer it until that consumer is ready.
    raw.pause()
    let socket: typeof raw | TLSSocket = raw
    if (ftp.hasTLS) {
      socket = tls.connect({
        ...ftp.tlsOptions,
        socket: raw,
        session: ftp.tlsSessionStore ?? (ftp.socket as TLSSocket).getSession(),
      })
      socket.on('session', session => { ftp.tlsSessionStore = session })
    }
    ftp.dataSocket = socket
    return response
  }
}

async function handleWelcome(client: Client): Promise<void> {
  const timeout = setTimeout(() => client.ftp.closeWithError(new Error('FTP greeting timed out')), client.ftp.timeout)
  const welcome = client.ftp.handle(undefined, (response, task) => {
    if (response instanceof Error) task.reject(response)
    else if (response.code >= 200 && response.code < 300) task.resolve(response)
    else task.reject(new FTPError(response))
  })
  client.ftp.socket.resume()
  try { await welcome } finally { clearTimeout(timeout) }
}

function secureControlSocket(raw: net.Socket, options: tls.ConnectionOptions, timeoutMs: number, signal?: AbortSignal): Promise<TLSSocket> {
  signal?.throwIfAborted()
  const socket = tls.connect({ ...options, socket: raw })
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => socket.destroy(new Error('FTPS TLS handshake timed out')), timeoutMs)
    const abort = (): void => { socket.destroy(signal?.reason instanceof Error ? signal.reason : new Error('FTPS connection was aborted')) }
    const ready = (): void => { cleanup(); resolve(socket) }
    const failed = (error: Error): void => { cleanup(); reject(error) }
    const closed = (): void => failed(new Error('FTPS control socket closed during TLS handshake'))
    const cleanup = (): void => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      socket.off('secureConnect', ready); socket.off('error', failed); socket.off('close', closed)
    }
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('secureConnect', ready)
    socket.once('error', failed)
    socket.once('close', closed)
  })
}

function parseEpsvPort(message: string): number {
  const value = /[|!]{3}(\d+)[|!]/.exec(message)?.[1]
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error(`invalid EPSV response: ${message}`)
  return port
}

function parsePasvPort(message: string): number {
  const match = /(?:\d+,){3}\d+,(\d+),(\d+)/.exec(message)
  if (match === null) throw new Error(`invalid PASV response: ${message}`)
  const port = (Number(match[1]) & 255) * 256 + (Number(match[2]) & 255)
  if (port < 1 || port > 65_535) throw new Error(`invalid PASV response: ${message}`)
  return port
}

function ftpEntry(directory: string, entry: FileInfo & FileChecksumInfo): RemoteFileEntry {
  return {
    ...(entry.checksums ? { checksums: entry.checksums } : {}),
    name: entry.name, path: remoteJoin(directory, entry.name),
    kind: entry.isDirectory ? 'directory' : entry.isFile ? 'file' : entry.isSymbolicLink ? 'symlink' : 'other',
    size: Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : 0,
    modifiedAt: entry.modifiedAt?.getTime() ?? 0,
    // LIST dates have no reliable timezone/year. Preserve the server's text
    // rather than inventing a timestamp or issuing N extra MDTM requests.
    ...(entry.modifiedAt === undefined && entry.rawModifiedAt.trim() ? { modifiedAtText: entry.rawModifiedAt.trim() } : {}),
  }
}

function ftpEndpoint(profile: FtpProfile): RemoteEndpointView {
  return {
    id: endpointId('ftp', profile.id), kind: 'ftp', protocol: profile.protocol, name: profile.name,
    host: profile.host, port: profile.port,
    ...(profile.group === undefined ? {} : { group: profile.group }),
    address: `${profile.username}@${profile.host}:${profile.port}`, initialPath: profile.initialPath,
  }
}
