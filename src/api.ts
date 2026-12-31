import {createSshProfile,mergeHostSecrets,saveSshLogin,createFtpProfile,requiredPasswordCredential,resolveFtpProfileDraft} from './profile-creation.js'
import { normalizeSftpPathMappings } from './sftp-path-mapping.js'
import { exportConfiguration, previewConfiguration, importConfiguration } from './config-backup.js'
import { randomBytes } from 'node:crypto'
import { uploadEndpointFile } from './endpoint-upload.js'
import { defaultDownloadConcurrency, defaultUploadConcurrency, effectiveTransferConcurrency, transferConcurrencyChoices } from './transfer-concurrency.js'
import type { UploadOptions } from './sftp-upload-writer.js'
import { DownloadProgressStore } from './download-progress.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { readFile } from 'node:fs/promises'
import { HostKeyRequiredError, SshConnector } from './connector.js'
import { SshCredentialVault } from './credentials.js'
import {
  normalizeCredentialEntryDraft, normalizeForwardDraft, normalizeProfileDraft, normalizeProxyEntryDraft, normalizeRemoteProjectDraft, normalizeSecrets,
  type CredentialEntry, type ForwardRule, type FtpProfile, type ProxyEntry, type RemoteProject, type SessionInjection, type SshProfile, type WorkspaceMountConfiguration,
} from './domain.js'
import { ForwardManager } from './forwards.js'
import { SshStore } from './store.js'
import { deleteGroup, moveProfileToGroup, saveGroupProxy } from './group-proxy.js'
import { normalizeRemoteDirectory, setSessionDirectory } from './directory.js'
import { AiTerminalManager, BrowserTerminalManager } from './terminal.js'
import { setTerminalCredential, terminalTarget } from './terminal-input.js'
import { parseTemporarySshCommand } from './temporary-terminal.js'
import { streamTerminalOutput } from './terminal-stream.js'
import { streamWorkspaceEvents } from './workspace-events.js'
import { sessionRemotes } from './session-remotes.js'
import { normalizeGitHubProxy } from './github-http.js'
import { listSftpDirectory, mimeTypeFor, openSftpFile, readSftpFilePreview, statSftpPath, uploadSftpFile } from './sftp.js'
import { readRemoteFilePreview } from './remote-file-preview.js'
import { fileEndpointIds, canTransferFiles } from './file-access-policy.js'
import { MAX_MEDIA_PREVIEW_BYTES } from './text-preview.js'
import { ActivityEventBus, streamActivityEvents } from './activity-events.js'
import { deleteLocalWorkspaceEntries, listLocalWorkspace, openLocalWorkspaceFile, readLocalWorkspacePreview, statLocalWorkspacePath } from './local-workspace.js'
import { connectFtpProfile, resolveFtpProfileUsername } from './ftp-adapter.js'
import { NetworkDialer } from './network-dialer.js'
import { RemoteFileSystems } from './remote-file-systems.js'
import { FileTransferManager, type TransferConflictPolicy } from './file-transfer-manager.js'
import { EndpointSessionManager } from './endpoint-session-manager.js'
import { createRemoteDirectory, deleteRemoteEntries, moveRemoteEntries, parseDirectoryCreateRequest, parseRenameRequest, renameRemoteEntry } from './remote-entry-operations.js'
import { remoteName, type RemoteFileSystemSession } from './remote-files.js'
import { openSessionDirectory, type NativeDirectoryController } from './native-directory.js'
import { scanRemoteTree } from './remote-tree-scan.js'
import { streamRemoteTar } from './remote-tar-download.js'
import { GistSyncService } from './gist-sync.js'
import { findDuplicateProfileEndpoint } from './profile-endpoint.js'
import { parseProjectMounts } from './project-mounts.js'
import { saveCommand } from './commands.js'
import { parseMarkdownSave } from './markdown-file.js'
import { saveLocalMarkdown } from './local-markdown-file.js'
import { saveSftpMarkdown } from './sftp-markdown-file.js'
import { newSessionAccess } from './session-defaults.js'
import { hostMention, hostMentionText, searchHostMentions } from './host-mentions.js'

const MAX_BODY_BYTES = 1_048_576


export interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
  }): () => void
}

export interface SshApiRuntime {
  store: SshStore
  credentials: SshCredentialVault
  gistSync: GistSyncService
  connector: SshConnector
  forwards: ForwardManager
  terminals: BrowserTerminalManager
  aiTerminals: AiTerminalManager
  activityEvents: ActivityEventBus
  dialer: NetworkDialer
  files: RemoteFileSystems
  transfers: FileTransferManager
  fileSessions: EndpointSessionManager
  sessionCwd(sessionId: string): string | undefined
  nativeDirectoryController?(): NativeDirectoryController | undefined
}

export function registerSshApi(webServer: WebServerLike, prefix: string, runtime: SshApiRuntime): () => void {
  const uploads = new Map<string, number>()
  const downloads = new DownloadProgressStore()
  return webServer.register({
    kind: 'prefix',
    path: prefix,
    handler: async (req, res) => {
      let progress: ReturnType<DownloadProgressStore['track']> | undefined
      try {
        assertSameOrigin(req)
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (req.method === 'GET' && url.pathname === `${prefix}/download-progress`) {
          const status = downloads.get(url.searchParams.get('id') ?? '')
          return sendJson(res, status ? 200 : 404, status ?? { error: 'download not found' })
        }
        const id = url.searchParams.get('transferId')
        if (req.method === 'GET' && id && /\/(?:download|local-download)$/.test(url.pathname) && url.searchParams.get('inline') !== '1') progress = downloads.track(id, res)
        await dispatch(req, res, prefix, runtime, uploads)
        progress?.complete()
      } catch (error) {
        progress?.fail(error)
        sendError(res, error)
      }
    },
  })
}

async function dispatch(req: IncomingMessage, res: ServerResponse, prefix: string, runtime: SshApiRuntime, uploads: Map<string, number>): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://ssh.local')
  const relative = url.pathname.slice(prefix.length).replace(/^\/+|\/+$/g, '')
  const segments = relative ? relative.split('/').map(decodeURIComponent) : []
  const method = req.method ?? 'GET'

  if (method === 'GET' && relative === 'assets/mermaid-renderer.js') {
    const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Vary', 'Accept-Encoding')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (gzip) res.setHeader('Content-Encoding', 'gzip')
    return void res.end(await readFile(new URL(gzip ? './mermaid-renderer.js.gz' : './mermaid-renderer.js', import.meta.url)))
  }

  if (method === 'GET' && segments[0] === 'host-mentions') {
    res.setHeader('Cache-Control', 'no-store')
    if (segments.length === 1) {
      const query = url.searchParams.get('q') ?? ''
      if (query.length > 255) throw httpError(400, 'Host search query is too long')
      return sendJson(res, 200, { items: searchHostMentions(runtime.store.profiles(), query) })
    }
    if (segments.length === 2) return sendJson(res, 200, { text: hostMentionText(hostMention(requiredProfile(runtime.store, segments[1]!))) })
    throw httpError(404, 'Host reference was not found')
  }

  if (method === 'GET' && relative === 'upload-progress') {
    res.setHeader('Cache-Control', 'no-store')
    return sendJson(res, 200, { bytes: uploads.get(url.searchParams.get('id') ?? '') ?? null })
  }
  if (method === 'GET' && relative === 'workspace-revision') {
    res.setHeader('Cache-Control', 'no-store')
    return sendJson(res, 200, { revision: runtime.store.workspaceRevision() })
  }
  if (method === 'GET' && relative === 'workspace-events') return streamWorkspaceEvents(req, res, runtime.store)
  if (relative === 'group-proxies') {
    if (method === 'DELETE') {
      requireMutationHeader(req)
      await deleteGroup(runtime.store, await readObject(req))
      return sendJson(res, 200, runtime.store.groupProxies())
    }
    if (method === 'GET') return sendJson(res, 200, runtime.store.groupProxies())
    if (method === 'PUT') {
      requireMutationHeader(req)
      await saveGroupProxy(runtime.store, await readObject(req))
      return sendJson(res, 200, runtime.store.groupProxies())
    }
  }

  if (segments[0] === 'commands') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, runtime.store.commands().sort((a, b) => b.updatedAt - a.updatedAt))
    if ((method === 'POST' && segments.length === 1) || (method === 'PUT' && segments.length === 2)) {
      requireMutationHeader(req)
      return sendJson(res, method === 'POST' ? 201 : 200, await saveCommand(runtime.store, await readObject(req), segments[1]))
    }
    if (method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      await runtime.store.update(state => { state.commands = (state.commands ?? []).filter(item => item.id !== segments[1]) })
      return sendJson(res, 204, undefined)
    }
  }

  if (method === 'GET' && segments[0] === 'health') return sendJson(res, 200, { ok: true, service: 'dsh-ssh', schemaVersion: 5 })

  if (segments[0] === 'config-backup' && segments.length === 2 && method === 'POST') {
    requireMutationHeader(req)
    res.setHeader('Cache-Control', 'no-store')
    const input = await readObject(req, 2_097_152)
    if (segments[1] === 'export') return sendJson(res, 200, { content: await runtime.gistSync.withConfigurationTransfer(() => exportConfiguration(runtime.store, runtime.credentials, input.passphrase)) })
    if (segments[1] === 'preview') return sendJson(res, 200, await previewConfiguration(input.content, input.passphrase))
    if (segments[1] === 'import') {
      await runtime.gistSync.withConfigurationTransfer(() => importConfiguration(runtime.store, runtime.credentials, input.content, input.passphrase))
      return sendJson(res, 200, { ok: true })
    }
  }

  if (segments[0] === 'gist-sync') {
    if (segments.length === 1 && method === 'GET') return sendJson(res, 200, await runtime.gistSync.view())
    if (segments.length === 1 && method === 'PUT') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.configure(await readObject(req)))
    }
    if (segments[1] === 'test' && segments.length === 2 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.testConnection())
    }
    if (segments[1] === 'account' && segments[2] === 'test' && segments.length === 3 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.testConnection(true))
    }
    if (segments[1] === 'network' && segments[2] === 'test' && segments.length === 3 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.testNetwork())
    }
    if (segments[1] === 'run' && segments.length === 2 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.sync())
    }
    if (segments[1] === 'oauth' && segments[2] === 'start' && segments.length === 3 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.startOAuth())
    }
    if (segments[1] === 'oauth' && segments[2] === 'poll' && segments.length === 3 && method === 'POST') {
      requireMutationHeader(req)
      const input = await readObject(req)
      return sendJson(res, 200, await runtime.gistSync.pollOAuth(requireText(input.id, 'id', 64)))
    }
    if (segments[1] === 'oauth' && segments[2] === 'disconnect' && segments.length === 3 && method === 'POST') {
      requireMutationHeader(req)
      return sendJson(res, 200, await runtime.gistSync.disconnectGitHub())
    }
  }

  if (segments[0] === 'file-transfer') {
    if (segments[1] === 'preferences' && segments.length === 2) {
      if (method === 'PUT') {
        requireMutationHeader(req)
        const body = await readObject(req)
        if (body.onlyIfUnset !== undefined && typeof body.onlyIfUnset !== 'boolean') throw httpError(400, 'onlyIfUnset must be boolean')
        for (const key of ['uploadConcurrency', 'downloadConcurrency'] as const) {
          if (body[key] !== undefined && (typeof body[key] !== 'number' || !transferConcurrencyChoices.includes(body[key] as number))) throw httpError(400, `Invalid ${key}`)
        }
        const current = runtime.store.settings()
        if ((body.uploadConcurrency !== undefined && (!body.onlyIfUnset || current.sftpUploadConcurrency === undefined)) || (body.downloadConcurrency !== undefined && (!body.onlyIfUnset || current.sftpDownloadConcurrency === undefined))) {
          await runtime.store.update(state => {
            if (body.uploadConcurrency !== undefined && (!body.onlyIfUnset || state.settings.sftpUploadConcurrency === undefined)) state.settings.sftpUploadConcurrency = body.uploadConcurrency as number
            if (body.downloadConcurrency !== undefined && (!body.onlyIfUnset || state.settings.sftpDownloadConcurrency === undefined)) state.settings.sftpDownloadConcurrency = body.downloadConcurrency as number
          })
        }
      }
      if (method === 'GET' || method === 'PUT') {
        const settings = runtime.store.settings()
        return sendJson(res, 200, {
          uploadConcurrency: effectiveTransferConcurrency(settings.sftpUploadConcurrency, defaultUploadConcurrency),
          downloadConcurrency: effectiveTransferConcurrency(settings.sftpDownloadConcurrency, defaultDownloadConcurrency),
        })
      }
    }
    const scopedSession = url.searchParams.get('sessionId')
    const renaming = method === 'POST' && segments[1] === 'rename' && segments.length === 2
    const creatingDirectory = method === 'POST' && segments[1] === 'directory' && segments.length === 2
    const authorize = (): void => {
      if (scopedSession === null) return
      const endpointId = requireText(url.searchParams.get('endpointId'), 'endpointId', 110)
      const access = runtime.store.injection(requireText(scopedSession, 'sessionId', 200))
      if (!access || !fileEndpointIds(access).includes(endpointId)) throw httpError(403, '当前会话未授权此文件连接')
      if ((creatingDirectory || renaming || segments[1] === 'upload' || segments[1] === 'download' && url.searchParams.get('inline') !== '1') && !canTransferFiles(access, endpointId)) throw httpError(403, '当前会话仅允许浏览此文件连接，请先开启传输权限')
    }
    authorize()
    const runPane = async <T>(operation: (session: RemoteFileSystemSession, signal: AbortSignal, checkAccess: () => void) => Promise<T>): Promise<void> => {
      const endpointId = requireText(url.searchParams.get('endpointId'), 'endpointId', 110)
      const paneId = requireText(url.searchParams.get('paneId'), 'paneId', 100)
      if (res.destroyed) return
      const controller = new AbortController()
      const abort = (): void => { if (!res.writableEnded) controller.abort() }
      res.once('close', abort)
      try {
        const retryListing = method === 'GET' && segments[1] === 'directory' && endpointId.startsWith('ftp:')
        const result = scopedSession === null
          ? await runtime.fileSessions.run(paneId, endpointId, session => operation(session, controller.signal, authorize), controller.signal)
          : await runActivityFile(runtime, scopedSession, endpointId, authorize, (session, _, checkAccess) => operation(session, controller.signal, checkAccess), controller.signal, retryListing)
        if (!controller.signal.aborted) sendJson(res, creatingDirectory ? 201 : 200, result)
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally { res.off('close', abort) }
    }
    if (renaming) {
      requireMutationHeader(req)
      const request = parseRenameRequest(await readObject(req))
      return runPane((session, signal, checkAccess) => renameRemoteEntry(session, request, signal, checkAccess))
    }
    if (method === 'GET' && segments[1] === 'checksums' && segments.length === 2) {
      const path = requireRawText(url.searchParams.get('path'), 'path', 4096)
      if (/[\0\r\n]/.test(path)) throw httpError(400, 'Invalid file path')
      return runPane(async (session, signal, checkAccess) => {
        if (!session.checksums) return {}
        const entry = await session.stat(path, signal)
        checkAccess()
        if (entry.kind !== 'file' || entry.path !== path || String(entry.size) !== url.searchParams.get('size') ||
            String(entry.modifiedAt) !== url.searchParams.get('modifiedAt')) return {}
        const sums = await session.checksums(entry, signal)
        checkAccess()
        return sums
      })
    }
    if (method === 'GET' && segments[1] === 'preview' && segments.length === 2) {
      const path = requireRawText(url.searchParams.get('path'), 'path', 4096)
      return runPane((session, signal) => readRemoteFilePreview(session, path, signal))
    }
    if (method === 'PUT' && segments[1] === 'upload' && segments.length === 2) {
      requireMutationHeader(req)
      const endpointId = requireText(url.searchParams.get('endpointId'), 'endpointId', 110)
      const directory = requireRawText(url.searchParams.get('directory'), 'directory', 4096)
      const name = requireRemoteFilename(url.searchParams.get('name'))
      return handleBrowserUpload(req, res, url, uploads, (signal, length, options) =>
        uploadEndpointFile(runtime.files, endpointId, directory, name, req, signal, length, authorize, options))
    }
    if (method === 'GET' && segments[1] === 'stat' && segments.length === 2) {
      const path = requireRawText(url.searchParams.get('path'), 'path', 4096)
      return runPane((session, signal) => session.stat(path, signal))
    }
    if (method === 'GET' && segments[1] === 'endpoints' && segments.length === 2) return sendJson(res, 200, runtime.files.endpoints())
    if (method === 'GET' && segments[1] === 'directory' && segments.length === 2) {
      return runPane((session, signal) => session.list(url.searchParams.get('path') ?? session.endpoint.initialPath, signal))
    }
    if (creatingDirectory) {
      requireMutationHeader(req)
      const request = parseDirectoryCreateRequest(await readObject(req))
      return runPane((session, signal, checkAccess) => createRemoteDirectory(session, request, signal, checkAccess))
    }
    if (method === 'GET' && segments[1] === 'download' && segments.length === 2) {
      const endpointId = requireText(url.searchParams.get('endpointId'), 'endpointId', 110)
      const requestedPath = requireRawText(url.searchParams.get('path'), 'path', 4096)
      const concurrency = Number(url.searchParams.get('concurrency') ?? effectiveTransferConcurrency(runtime.store.settings().sftpDownloadConcurrency, defaultDownloadConcurrency))
      if (!transferConcurrencyChoices.includes(concurrency)) throw httpError(400, 'Invalid download concurrency')
      return streamRemoteEndpointFile(req, res, runtime, endpointId, requestedPath, concurrency)
    }
    if (method === 'POST' && segments[1] === 'delete' && segments.length === 2) {
      requireMutationHeader(req)
      const request = parseFileDeleteRequest(await readObject(req))
      await runtime.fileSessions.run(request.paneId, request.endpointId, session => deleteRemoteEntries(session, request))
      return sendJson(res, 204, undefined)
    }
    if (method === 'POST' && segments[1] === 'move' && segments.length === 2) {
      requireMutationHeader(req)
      const request = parseFileMoveRequest(await readObject(req))
      await runtime.fileSessions.run(request.paneId, request.endpointId, session => moveRemoteEntries(session, { directory: request.sourceDirectory, destinationDirectory: request.destinationDirectory, paths: request.paths }))
      return sendJson(res, 204, undefined)
    }
    if (segments[1] === 'jobs') {
      if (method === 'GET' && segments.length === 2) return sendJson(res, 200, runtime.transfers.list())
      if (method === 'POST' && segments.length === 2) {
        requireMutationHeader(req)
        const body = await readObject(req)
        return sendJson(res, 202, runtime.transfers.start('ui', parseTransferRequest(body)))
      }
      const jobId = segments[2]
      if (jobId !== undefined && method === 'GET' && segments.length === 3) return sendJson(res, 200, runtime.transfers.get(jobId))
      if (jobId !== undefined && method === 'DELETE' && segments[3] === 'history' && segments.length === 4) { requireMutationHeader(req); runtime.transfers.dismiss(jobId); return sendJson(res, 204, undefined) }
      if (jobId !== undefined && method === 'DELETE' && segments.length === 3) { requireMutationHeader(req); return sendJson(res, 200, await runtime.transfers.cancelAndWait(jobId)) }
    }
  }

  if (segments[0] === 'ftp-profiles') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, await ftpProfileViews(runtime))
    if (method === 'POST' && segments[1] === 'test-draft' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const draft = resolveFtpProfileDraft(runtime.store, body.profile)
      const id = body.profileId === undefined ? createId('ftp-preview') : requiredFtpProfile(runtime.store, requireText(body.profileId, 'profileId', 100)).id
      const previous = body.profileId === undefined || draft.authMode === 'anonymous' || draft.credentialId !== undefined ? {} : await runtime.credentials.readFtp(id)
      const secrets = { ...previous, ...normalizeSecrets(body.secrets) }
      if (draft.authMode !== 'anonymous' && !secrets.password && draft.credentialId === undefined) throw httpError(400, 'FTP password is required')
      const password = draft.authMode === 'anonymous' ? 'anonymous@' : draft.credentialId === undefined ? secrets.password! : (await runtime.credentials.readEntry(draft.credentialId)).password
      if (!password) throw httpError(400, 'FTP password credential is not configured')
      const now = Date.now()
      const profile: FtpProfile = { ...draft, id, port: draft.port ?? defaultFtpPort(draft.protocol), proxy: draft.proxy ?? { type: 'none' }, initialPath: draft.initialPath ?? '/', connectTimeoutMs: draft.connectTimeoutMs ?? 15_000, createdAt: now, updatedAt: now }
      const session = await connectFtpProfile(profile, password, runtime.dialer)
      try { await session.list(profile.initialPath); return sendJson(res, 200, { ok: true }) } finally { session.close() }
    }
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const profile = await createFtpProfile(runtime.store, runtime.credentials, body.profile, body.secrets)
      return sendJson(res, 201, await ftpProfileView(runtime, profile))
    }
    const id = segments[1]
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const previous = requiredFtpProfile(runtime.store, id)
      const body = await readObject(req)
      const draft = resolveFtpProfileDraft(runtime.store, body.profile)
      const secrets = normalizeSecrets(body.secrets)
      const next: FtpProfile = { ...previous, ...draft, id, port: draft.port ?? defaultFtpPort(draft.protocol), proxy: draft.proxy ?? { type: 'none' }, initialPath: draft.initialPath ?? '/', connectTimeoutMs: draft.connectTimeoutMs ?? 15_000, createdAt: previous.createdAt, updatedAt: Date.now() }
      if (draft.credentialId === undefined) delete next.credentialId
      if (draft.group === undefined) delete next.group
      if (draft.tlsServerName === undefined) delete next.tlsServerName
      const oldSecrets = await runtime.credentials.readFtp(id)
      if (next.authMode !== 'anonymous' && next.credentialId === undefined && !secrets.password && !oldSecrets.password) throw httpError(400, 'FTP password is required when switching to connection-specific credentials')
      if (next.authMode !== 'anonymous' && next.credentialId === undefined && secrets.password) await runtime.credentials.writeFtp(id, { password: secrets.password })
      try { await runtime.store.update(state => { state.ftpProfiles = state.ftpProfiles.map(profile => profile.id === id ? next : profile) }) }
      catch (error) { await runtime.credentials.replaceFtp(id, oldSecrets).catch(() => {}); throw error }
      if (next.authMode === 'anonymous' || (next.credentialId !== undefined && previous.credentialId === undefined)) await runtime.credentials.deleteFtp(id).catch(() => {})
      return sendJson(res, 200, await ftpProfileView(runtime, next))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      requiredFtpProfile(runtime.store, id)
      await runtime.store.update(state => {
        state.ftpProfiles = state.ftpProfiles.filter(profile => profile.id !== id)
        state.injections = state.injections.map(injection => ({ ...injection, fileEndpointIds: injection.fileEndpointIds.filter(endpointId => endpointId !== `ftp:${id}`) }))
      })
      await runtime.credentials.deleteFtp(id)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'vault') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, await credentialEntryViews(runtime))
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const draft = normalizeCredentialEntryDraft(body.entry)
      const secrets = normalizeSecrets(body.secrets)
      requireCredentialSecret(draft.authType, secrets)
      const now = Date.now()
      const entry: CredentialEntry = { ...draft, id: createId('credential'), createdAt: now, updatedAt: now }
      await runtime.credentials.replaceEntry(entry.id, secrets)
      try { await runtime.store.update(state => { state.credentialEntries.push(entry) }) }
      catch (error) { await runtime.credentials.deleteEntry(entry.id).catch(() => {}); throw error }
      return sendJson(res, 201, await credentialEntryView(runtime, entry))
    }
    const id = segments[1]
    if (id !== undefined && method === 'POST' && segments[2] === 'password' && segments.length === 3) {
      requireMutationHeader(req)
      const entry = requiredCredentialEntry(runtime.store, id)
      if (entry.authType !== 'password') throw httpError(400, 'This credential does not use password authentication')
      const secret = await runtime.credentials.readEntry(id)
      if (secret.password === undefined) throw httpError(404, 'No saved password for this credential')
      return sendJson(res, 200, { password: secret.password })
    }
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const previous = requiredCredentialEntry(runtime.store, id)
      const body = await readObject(req)
      const draft = normalizeCredentialEntryDraft(body.entry)
      const secrets = normalizeSecrets(body.secrets)
      const previousSecrets = await runtime.credentials.readEntry(id)
      requireCredentialSecret(draft.authType, { ...previousSecrets, ...secrets })
      if (Object.keys(secrets).length > 0) await runtime.credentials.writeEntry(id, secrets)
      const next: CredentialEntry = { ...previous, ...draft, id, createdAt: previous.createdAt, updatedAt: Date.now() }
      try { await runtime.store.update(state => { state.credentialEntries = state.credentialEntries.map(entry => entry.id === id ? next : entry) }) }
      catch (error) { await runtime.credentials.replaceEntry(id, previousSecrets).catch(() => {}); throw error }
      return sendJson(res, 200, await credentialEntryView(runtime, next))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      requiredCredentialEntry(runtime.store, id)
      const { references } = runtime.store.credentialUsage(id)
      if (references > 0) throw httpError(409, `credential entry is used by ${references} connection(s)`)
      await runtime.store.update(state => { state.credentialEntries = state.credentialEntries.filter(entry => entry.id !== id) })
      await runtime.credentials.deleteEntry(id)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'proxies') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, await proxyEntryViews(runtime))
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const draft = normalizeProxyEntryDraft(body.entry)
      const secrets = normalizeProxySecrets(body.secrets)
      const now = Date.now()
      const entry: ProxyEntry = { ...draft, id: createId('proxy'), createdAt: now, updatedAt: now }
      await runtime.credentials.replaceProxyEntry(entry.id, secrets)
      try { await runtime.store.update(state => { state.proxyEntries.push(entry) }) }
      catch (error) { await runtime.credentials.deleteProxyEntry(entry.id).catch(() => {}); throw error }
      return sendJson(res, 201, await proxyEntryView(runtime, entry))
    }
    const id = segments[1]
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const previous = requiredProxyEntry(runtime.store, id)
      const body = await readObject(req)
      const draft = normalizeProxyEntryDraft(body.entry)
      const secrets = normalizeProxySecrets(body.secrets)
      const previousSecrets = await runtime.credentials.readProxyEntry(id)
      if (Object.keys(secrets).length > 0) await runtime.credentials.writeProxyEntry(id, secrets)
      const next: ProxyEntry = { ...previous, ...draft, id, createdAt: previous.createdAt, updatedAt: Date.now() }
      try { await runtime.store.update(state => { state.proxyEntries = state.proxyEntries.map(entry => entry.id === id ? next : entry) }) }
      catch (error) { await runtime.credentials.replaceProxyEntry(id, previousSecrets).catch(() => {}); throw error }
      return sendJson(res, 200, await proxyEntryView(runtime, next))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      requiredProxyEntry(runtime.store, id)
      if (runtime.store.groupProxies().some(group => group.proxyId === id)) throw httpError(409, '代理仍被分组使用，请先修改分组代理')
      const references = runtime.store.profiles().filter(profile => profile.proxy.type === 'saved' && profile.proxy.proxyId === id).length + runtime.store.ftpProfiles().filter(profile => profile.proxy.type === 'saved' && profile.proxy.proxyId === id).length
      if (references > 0) throw httpError(409, `proxy entry is used by ${references} connection(s)`)
      await runtime.store.update(state => { state.proxyEntries = state.proxyEntries.filter(entry => entry.id !== id) })
      await runtime.credentials.deleteProxyEntry(id)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'profiles') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, await profileViews(runtime))
    if (method === 'POST' && segments[1] === 'test-draft' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const draft = normalizeProfileDraft(body.profile)
      const profileId = body.profileId === undefined ? createId('preview') : requireText(body.profileId, 'profileId', 100)
      const previous = body.profileId === undefined ? undefined : requiredProfile(runtime.store, profileId)
      const previousSecrets = previous ? await runtime.credentials.read(previous.id) : {}
      const secrets = mergeHostSecrets(previous, previousSecrets, normalizeSecrets(body.secrets))
      const now = Date.now()
      const profile: SshProfile = { ...draft, id: profileId, port: draft.port ?? 22, proxy: draft.proxy ?? { type: 'none' }, keepAliveIntervalMs: draft.keepAliveIntervalMs ?? 15_000, connectTimeoutMs: draft.connectTimeoutMs ?? 15_000, terminalType: draft.terminalType ?? 'xterm-256color', tags: draft.tags ?? [], createdAt: now, updatedAt: now }
      assertProfileEndpointAvailable(runtime.store.profiles(), profile, body.profileId === undefined ? undefined : profileId)
      try {
        const connection = await runtime.connector.connectDraft(profile, secrets)
        connection.close()
        return sendJson(res, 200, { ok: true })
      } catch (error) {
        if (error instanceof HostKeyRequiredError) return sendJson(res, 409, { ok: false, code: error.code, ...error.details })
        throw error
      }
    }
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const profile = await createSshProfile(runtime.store, runtime.credentials, body.profile, body.secrets, body)
      return sendJson(res, 201, await profileView(runtime, profile))
    }
    const id = segments[1]
    if (id !== undefined && method === 'PUT' && segments[2] === 'group' && segments.length === 3) {
      requireMutationHeader(req)
      await moveProfileToGroup(runtime.store, id, await readObject(req))
      return sendJson(res, 200, await profileView(runtime, requiredProfile(runtime.store, id)))
    }
    if (id !== undefined && segments[2] === 'projects') {
      requiredProfile(runtime.store, id)
      if (method === 'GET' && segments.length === 3) return sendJson(res, 200, runtime.store.remoteProjects(id))
      if (method === 'POST' && segments.length === 3) {
        requireMutationHeader(req)
        const draft = normalizeRemoteProjectDraft((await readObject(req)).project)
        const now = Date.now()
        const project: RemoteProject = { ...draft, id: createId('project'), profileId: id, createdAt: now, updatedAt: now }
        await runtime.store.update(state => { state.remoteProjects.push(project) })
        return sendJson(res, 201, project)
      }
      const projectId = segments[3]
      if (projectId !== undefined && method === 'PUT' && segments.length === 4) {
        requireMutationHeader(req)
        const previous = requiredRemoteProject(runtime.store, projectId, id)
        const draft = normalizeRemoteProjectDraft((await readObject(req)).project)
        const next: RemoteProject = { ...previous, ...draft, updatedAt: Date.now() }
        await runtime.store.update(state => {
          state.remoteProjects = state.remoteProjects.map(project => project.id === projectId ? next : project)
          state.injections = state.injections.map(injection => {
            if (injection.workingProjectIds[previous.profileId] !== projectId || injection.workingDirectories[previous.profileId] !== previous.path) return injection
            return { ...injection, workingDirectories: { ...injection.workingDirectories, [previous.profileId]: next.path } }
          })
        })
        return sendJson(res, 200, next)
      }
      if (projectId !== undefined && method === 'DELETE' && segments.length === 4) {
        requireMutationHeader(req)
        requiredRemoteProject(runtime.store, projectId, id)
        await runtime.store.update(state => {
          state.remoteProjects = state.remoteProjects.filter(project => project.id !== projectId)
          state.injections = state.injections.map(injection => {
            if (injection.workingProjectIds[id] !== projectId) return injection
            const { [id]: _removed, ...workingProjectIds } = injection.workingProjectIds
            return { ...injection, workingProjectIds }
          })
        })
        return sendJson(res, 204, undefined)
      }
    }
    if (id !== undefined && segments[2] === 'sftp') {
      requiredProfile(runtime.store, id)
      const operation = segments[3]
      if (method === 'PUT' && operation === 'path-mappings' && segments.length === 4) {
        requireMutationHeader(req)
        const mappings = normalizeSftpPathMappings((await readObject(req)).mappings)
        await runtime.store.update(state => {
          const profile = state.profiles.find(profile => profile.id === id)
          if (!profile) throw httpError(404, 'profile not found')
          profile.sftpPathMappings = mappings; profile.updatedAt = Date.now()
        })
        return sendJson(res, 200, { mappings })
      }
      if (method === 'PUT' && operation === 'markdown' && segments.length === 4) {
        requireMutationHeader(req)
        return sendJson(res, 200, await saveSftpMarkdown(runtime.connector, id, parseMarkdownSave(await readObject(req, 2_097_152))))
      }
      if (method === 'GET' && operation === 'stat' && segments.length === 4) {
        return sendJson(res, 200, await statSftpPath(runtime.connector, id, requireRawText(url.searchParams.get('path'), 'path', 4096)))
      }
      if (method === 'GET' && operation === 'directory' && segments.length === 4) {
        return sendJson(res, 200, await listSftpDirectory(runtime.connector, id, url.searchParams.get('path') ?? '~'))
      }
      if (method === 'GET' && operation === 'file' && segments.length === 4) {
        return sendJson(res, 200, await readSftpFilePreview(runtime.connector, id, requireRawText(url.searchParams.get('path'), 'path', 4096)))
      }
      if (method === 'GET' && operation === 'download' && segments.length === 4) {
        return streamSftpFile(res, url, runtime, id, requireRawText(url.searchParams.get('path'), 'path', 4096))
      }
      if (method === 'PUT' && operation === 'upload' && segments.length === 4) {
        requireMutationHeader(req)
        const directory = requireRawText(url.searchParams.get('directory'), 'directory', 4096)
        const filename = requireRemoteFilename(url.searchParams.get('name'))
        return handleBrowserUpload(req, res, url, uploads, (signal, length, upload) =>
          uploadSftpFile(runtime.connector, id, directory, filename, req, {
            overwrite: url.searchParams.get('overwrite') === '1', signal, upload,
            ...(length === undefined ? {} : { expectedSize: length }),
          }))
      }
    }
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const previous = requiredProfile(runtime.store, id)
      const body = await readObject(req)
      const draft = normalizeProfileDraft(body.profile)
      const secrets = normalizeSecrets(body.secrets)
      const next: SshProfile = { ...previous, ...draft, port: draft.port ?? 22, proxy: draft.proxy ?? { type: 'none' }, keepAliveIntervalMs: draft.keepAliveIntervalMs ?? 15_000, connectTimeoutMs: draft.connectTimeoutMs ?? 15_000, terminalType: draft.terminalType ?? 'xterm-256color', tags: draft.tags ?? [], id, createdAt: previous.createdAt, updatedAt: Math.max(Date.now(), previous.updatedAt + 1) }
      if (draft.group === undefined) delete next.group
      if (draft.credentialId === undefined) delete next.credentialId
      await saveSshLogin(runtime.store, runtime.credentials, next, secrets, body, previous, state => {
        assertProfileEndpointAvailable(state.profiles, next, id)
        if (body.terminalCredentialId !== undefined) {
          const current = state.profiles.find(profile => profile.id === id)
          if (body.terminalCredentialId !== null && (!current || terminalTarget(current, state) !== terminalTarget(next, state))) {
            throw httpError(409, 'Save and verify the host before assigning a terminal password')
          }
          setTerminalCredential(state, next, body.terminalCredentialId)
        }
        state.profiles = state.profiles.map(profile => profile.id === id ? next : profile)
      })
      return sendJson(res, 200, await profileView(runtime, next))
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      requiredProfile(runtime.store, id)
      const jumpDependents = runtime.store.profiles().filter(profile => profile.id !== id && profile.proxy.type === 'jump' && profile.proxy.profileIds.includes(id))
      if (jumpDependents.length > 0) throw httpError(409, `profile is used as a jump host by ${jumpDependents.length} SSH profile(s)`)
      const related = runtime.store.forwards().filter(rule => rule.profileId === id)
      await Promise.all(related.map(rule => runtime.forwards.stop(rule.id).catch(() => {})))
      await runtime.store.update(state => {
        state.profiles = state.profiles.filter(profile => profile.id !== id)
        state.remoteProjects = (state.remoteProjects ?? []).filter(project => project.profileId !== id)
        state.forwardRules = state.forwardRules.filter(rule => rule.profileId !== id)
        state.injections = state.injections.map(item => {
          const { [id]: _removed, ...workingDirectories } = item.workingDirectories
          const { [id]: _removedProject, ...workingProjectIds } = item.workingProjectIds
          return { ...item, profileIds: item.profileIds.filter(profileId => profileId !== id), fileEndpointIds: (item.fileEndpointIds ?? []).filter(endpointId => endpointId !== `sftp:${id}`), workingDirectories, workingProjectIds }
        })
      })
      await runtime.credentials.delete(id)
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'test' && segments.length === 3) {
      requireMutationHeader(req)
      requiredProfile(runtime.store, id)
      try {
        const connection = await runtime.connector.connect(id)
        connection.close()
        return sendJson(res, 200, { ok: true })
      } catch (error) {
        if (error instanceof HostKeyRequiredError) return sendJson(res, 409, { ok: false, code: error.code, ...error.details })
        throw error
      }
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'confirm-host' && segments.length === 3) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const fingerprint = requireText(body.fingerprint, 'fingerprint', 256)
      const previous = requiredProfile(runtime.store, id)
      if ((body.previousFingerprint ?? undefined) !== previous.hostFingerprint) throw httpError(409, 'Host fingerprint changed; test the connection again before confirming')
      const next = { ...previous, hostFingerprint: fingerprint, updatedAt: Date.now() }
      const connection = await runtime.connector.connectDraft(next, await runtime.credentials.read(id))
      connection.close()
      await runtime.store.update(state => {
        const current = state.profiles.find(profile => profile.id === id)
        if (JSON.stringify(current) !== JSON.stringify(previous)) throw httpError(409, 'Host configuration changed; test the connection again before confirming')
        state.profiles = state.profiles.map(profile => profile.id === id ? next : profile)
      })
      return sendJson(res, 200, await profileView(runtime, next))
    }
  }

  if (segments[0] === 'forwards') {
    if (method === 'GET' && segments.length === 1) return sendJson(res, 200, { rules: runtime.store.forwards(), statuses: runtime.forwards.list() })
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const draft = normalizeForwardDraft((await readObject(req)).rule)
      requiredProfile(runtime.store, draft.profileId)
      const now = Date.now()
      const rule: ForwardRule = { ...draft, id: createId('forward'), bindHost: draft.bindHost ?? '127.0.0.1', autoStart: draft.autoStart ?? false, createdAt: now, updatedAt: now }
      await runtime.store.update(state => { state.forwardRules.push(rule) })
      return sendJson(res, 201, { rule, status: runtime.forwards.status(rule.id) })
    }
    const id = segments[1]
    if (id !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const previous = requiredForward(runtime.store, id)
      const draft = normalizeForwardDraft((await readObject(req)).rule)
      requiredProfile(runtime.store, draft.profileId)
      await runtime.forwards.stop(id).catch(() => {})
      const next: ForwardRule = { ...previous, ...draft, bindHost: draft.bindHost ?? '127.0.0.1', autoStart: draft.autoStart ?? false, id, createdAt: previous.createdAt, updatedAt: Date.now() }
      await runtime.store.update(state => { state.forwardRules = state.forwardRules.map(rule => rule.id === id ? next : rule) })
      if (next.autoStart) await runtime.forwards.start(id)
      return sendJson(res, 200, { rule: next, status: runtime.forwards.status(id) })
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      requiredForward(runtime.store, id)
      await runtime.forwards.stop(id).catch(() => {})
      await runtime.store.update(state => { state.forwardRules = state.forwardRules.filter(rule => rule.id !== id) })
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'start') { requireMutationHeader(req); return sendJson(res, 200, await runtime.forwards.start(id)) }
    if (id !== undefined && method === 'POST' && segments[2] === 'stop') { requireMutationHeader(req); return sendJson(res, 200, await runtime.forwards.stop(id)) }
  }

  if (segments[0] === 'project-mounts' && segments.length === 1) {
    const sessionId = requireText(url.searchParams.get('sessionId'), 'sessionId', 200)
    const current = runtime.store.workspaceMounts(sessionId)
    if (!current) throw httpError(404, '当前会话不属于任何项目')
    if (method === 'GET') return sendJson(res, 200, current)
    if (method === 'PUT') {
      requireMutationHeader(req)
      const body = await readObject(req)
      const profileIds = parseProfileIds(body.profileIds, runtime.store)
      const mountedProjectIds = parseProjectMounts(body.mountedProjectIds, profileIds, runtime.store.remoteProjects())
      const workingProjectIds = parseWorkingProjectIds(body.workingProjectIds, profileIds, runtime.store)
      for (const [id, projectId] of Object.entries(workingProjectIds)) {
        if (!mountedProjectIds[id]?.includes(projectId)) throw httpError(400, '默认目录必须先挂载到项目')
      }
      const next: WorkspaceMountConfiguration = {
        workspaceId: current.workspaceId, revision: randomBytes(16).toString('hex'), profileIds, mountedProjectIds, workingProjectIds,
      }
      const saved = await runtime.store.update(state => {
        assertCurrentProject(runtime.store.workspaceMounts(sessionId, state), body)
        if (profileIds.some(id => !state.profiles.some(profile => profile.id === id))) throw httpError(409, '主机列表已变化，请重新编辑项目挂载')
        parseProjectMounts(mountedProjectIds, profileIds, state.remoteProjects)
        state.workspaceMounts = [...(state.workspaceMounts ?? []).filter(item => item.workspaceId !== next.workspaceId), next]
      })
      return sendJson(res, 200, saved.workspaceMounts?.find(item => item.workspaceId === next.workspaceId))
    }
  }

  if (segments[0] === 'injections') {
    if (method === 'GET' && segments.length === 1) {
      const sessionId = url.searchParams.get('sessionId')
      if (!sessionId) throw httpError(400, 'sessionId is required')
      return sendJson(res, 200, sessionAccessView(runtime.store, sessionId, url.searchParams.get('defaults') === '1'))
    }
    const sessionId = segments[1]
    if (sessionId && method === 'PUT' && runtime.store.subagents?.has(sessionId)) {
      throw httpError(409, '子智能体运行期间沿用主会话的挂载，请在主会话管理挂载。')
    }
    if (sessionId !== undefined && method === 'PUT' && segments[2] === 'mount-mode' && segments.length === 3) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const mode = body.mode
      if (mode !== 'inherit' && mode !== 'independent') throw httpError(400, 'Invalid mount mode')
      await runtime.store.update(state => {
        const workspace = runtime.store.workspaceMounts(sessionId, state)
        if (body.workspaceId !== (workspace?.workspaceId ?? null) || !workspace && mode === 'inherit') throw httpError(409, '当前会话的项目已变化，请刷新后重试')
        const previous = state.injections.find(item => item.sessionId === sessionId)
        if (!workspace && previous?.mountMode !== 'inherit') throw httpError(404, '当前会话不属于任何项目')
        const effective = runtime.store.injection(sessionId, state) ?? { ...newSessionAccess(sessionId, state.settings), mountMode: 'inherit' }
        if (effective.mountMode === mode) return
        const hasIndependent = previous !== undefined && (previous.mountMode !== 'inherit' || previous.independentMountsSaved === true)
        const next: SessionInjection = { ...(hasIndependent && workspace ? previous : effective), mountMode: mode, updatedAt: Date.now() }
        if (mode === 'inherit') next.independentMountsSaved = hasIndependent
        else delete next.independentMountsSaved
        delete next.inheritedDirectory
        state.injections = [...state.injections.filter(item => item.sessionId !== sessionId), next]
      })
      return sendJson(res, 200, sessionAccessView(runtime.store, sessionId, true))
    }
    if (sessionId !== undefined && method === 'PUT' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const previous = runtime.store.injection(sessionId)
      const inherited = body.mountMode === 'inherit'
      const detach = body.detachProjectMounts
      if (detach !== undefined && (body.mountMode !== 'independent' || typeof detach !== 'object' || detach === null || Array.isArray(detach))) {
        throw httpError(400, 'Invalid project mount source')
      }
      if (inherited && runtime.store.sessionAccess(sessionId).mountMode !== 'inherit') throw httpError(409, '会话挂载模式已变化，请刷新后重试')
      for (const key of ['allowLocalUpload', 'allowLocalDownload']) if (body[key] !== undefined && typeof body[key] !== 'boolean') throw httpError(400, `${key} must be boolean`)
      const profileIds = inherited ? [] : parseProfileIds(body.profileIds, runtime.store)
      const fileEndpointIds = body.fileEndpointIds === undefined ? previous?.fileEndpointIds ?? [] : parseFileEndpointIds(body.fileEndpointIds, runtime.files)
      const filePermission = body.filePermission === undefined ? previous?.filePermission ?? 'browse' : body.filePermission === 'browse' ? 'browse' : body.filePermission === 'transfer' ? 'transfer' : undefined
      if (filePermission === undefined) throw httpError(400, 'filePermission must be browse or transfer')
      const permission = body.permission === 'exec' ? 'exec' : body.permission === 'terminal' ? 'terminal' : undefined
      if (permission === undefined) throw httpError(400, 'permission must be exec or terminal')
      const workingDirectories = parseWorkingDirectories(body.workingDirectories, profileIds)
      const workingProjectIds = parseWorkingProjectIds(body.workingProjectIds, profileIds, runtime.store)
      const mountedProjectIds = inherited ? {} : body.mountedProjectIds === undefined
        ? Object.fromEntries(profileIds.map(id => [id, [...new Set([...(previous?.mountedProjectIds?.[id] ?? []), ...(workingProjectIds[id] ? [workingProjectIds[id]!] : [])])]]))
        : parseProjectMounts(body.mountedProjectIds, profileIds, runtime.store.remoteProjects())
      for (const profileId of profileIds) {
        if (workingProjectIds[profileId] && !mountedProjectIds[profileId]?.includes(workingProjectIds[profileId]!)) throw httpError(400, '默认目录必须先挂载到当前会话')
        if (workingDirectories[profileId] === undefined && mountedProjectIds[profileId]?.[0]) {
          const project = runtime.store.remoteProject(mountedProjectIds[profileId]![0]!)
          if (project) { workingDirectories[profileId] = project.path; workingProjectIds[profileId] = project.id }
        }
      }
      const injection: SessionInjection = {
        sessionId, profileIds, fileEndpointIds, filePermission, requireFileApproval: body.requireFileApproval === undefined ? previous?.requireFileApproval ?? true : body.requireFileApproval !== false,
        allowLocalUpload: filePermission === 'transfer',
        allowLocalDownload: filePermission === 'transfer',
        permission, requireCommandApproval: body.requireCommandApproval !== false, workingDirectories, workingProjectIds, mountedProjectIds, updatedAt: Date.now(),
        ...(previous?.commandAuthorizations&&!(previous.requireCommandApproval===false&&body.requireCommandApproval!==false)?{commandAuthorizations:Object.fromEntries(Object.entries(previous.commandAuthorizations).filter(([id])=>profileIds.includes(id)))}:{}),
      }
      await runtime.store.update(state => {
        const stored = state.injections.find(item => item.sessionId === sessionId)
        const currentMode = stored?.mountMode ?? (stored || !runtime.store.workspaceId(sessionId) ? 'independent' : 'inherit')
        if (detach !== undefined) {
          if (currentMode !== 'inherit') throw httpError(409, '会话挂载模式已变化，请刷新后重试')
          const source = detach as Record<string, unknown>
          const workspace = runtime.store.workspaceMounts(sessionId, state)
          if (!workspace || workspace.workspaceId !== source.workspaceId || workspace.revision !== source.revision) {
            throw httpError(409, '项目挂载已变化，请刷新后重试')
          }
          parseProfileIds(body.profileIds, runtime.store)
          parseProjectMounts(mountedProjectIds, profileIds, state.remoteProjects)
          injection.mountMode = 'independent'
        } else if (inherited && currentMode !== 'inherit' || !inherited && currentMode === 'inherit' && (stored || body.mountMode === 'independent')) {
          throw httpError(409, '会话挂载模式已变化，请刷新后重试')
        }
        if (inherited) {
          injection.mountMode = 'inherit'
          if (stored) {
            injection.profileIds = stored.profileIds
            injection.workingDirectories = stored.workingDirectories
            injection.workingProjectIds = stored.workingProjectIds
            if (stored.mountedProjectIds) injection.mountedProjectIds = stored.mountedProjectIds
            if (stored.independentMountsSaved) injection.independentMountsSaved = true
            if (stored.inheritedDirectory) injection.inheritedDirectory = stored.inheritedDirectory
          }
        }
        state.injections = [...state.injections.filter(item => item.sessionId !== sessionId), injection]
      })
      const effective = runtime.store.injection(sessionId)
      const revoked = previous?.profileIds.filter(profileId => !effective?.profileIds.includes(profileId)) ?? []
      if (permission !== 'terminal') await runtime.aiTerminals.closeOwner(sessionId)
      else await Promise.all(revoked.map(profileId => runtime.aiTerminals.closeProfile(sessionId, profileId)))
      return sendJson(res, 200, sessionAccessView(runtime.store, sessionId))
    }
    if (sessionId !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      if (runtime.store.subagents?.has(sessionId)) {
        runtime.store.subagents.end(sessionId)
        return sendJson(res, 204, undefined)
      }
      await runtime.store.update(state => {
        state.injections = state.injections.filter(item => item.sessionId !== sessionId)
        if (runtime.store.workspaceId(sessionId)) state.injections.push(newSessionAccess(sessionId, state.settings))
      })
      await runtime.aiTerminals.closeOwner(sessionId)
      return sendJson(res, 204, undefined)
    }
  }

  if (segments[0] === 'activity') {
    const sessionId = url.searchParams.get('sessionId')
    if (method === 'GET' && segments[1] === 'native-directory' && segments.length === 2) {
      return sendJson(res, 200, { available: runtime.nativeDirectoryController?.()?.canOpenWorkspacePath() ?? false })
    }
    if (method === 'POST' && segments[1] === 'native-directory' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const cwd = runtime.sessionCwd(requireText(body.sessionId, 'sessionId', 200))
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      const controller = new AbortController()
      const abort = (): void => { if (!res.writableEnded) controller.abort() }
      res.once('close', abort)
      try {
        await openSessionDirectory(runtime.nativeDirectoryController?.(), cwd, requireRawText(body.path, 'path', 4096), controller.signal)
        return sendJson(res, 200, { opened: true })
      } finally { res.off('close', abort) }
    }
    if (method === 'GET' && segments[1] === 'local-stat' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const cwd = runtime.sessionCwd(sessionId)
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      return sendJson(res, 200, await statLocalWorkspacePath(cwd, requireRawText(url.searchParams.get('path'), 'path', 4096)))
    }
    if (method === 'GET' && segments.length === 2 && ['files', 'stat', 'file'].includes(segments[1]!)) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const profileId = requireText(url.searchParams.get('profileId'), 'profileId', 100)
      const authorize = () => requireActivityProfile(runtime.store, sessionId, profileId)
      const result = await runActivityFile(runtime, sessionId, `sftp:${profileId}`, authorize, async (session, access) => {
        const path = url.searchParams.get('path')
        if (segments[1] === 'files') return session.list(path ?? access.workingDirectories[profileId] ?? '~')
        const requested = requireRawText(path, 'path', 4096)
        return segments[1] === 'stat' ? session.stat(requested) : readRemoteFilePreview(session, requested)
      })
      return sendJson(res, 200, result)
    }
    if (method === 'GET' && segments[1] === 'local-directory' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const cwd = runtime.sessionCwd(sessionId)
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      return sendJson(res, 200, await listLocalWorkspace(cwd, url.searchParams.get('path') ?? undefined))
    }
    if (method === 'PUT' && (segments[1] === 'local-markdown' || segments[1] === 'markdown') && segments.length === 2) {
      requireMutationHeader(req)
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const input = parseMarkdownSave(await readObject(req, 2_097_152))
      if (segments[1] === 'local-markdown') {
        const cwd = runtime.sessionCwd(sessionId)
        if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
        return sendJson(res, 200, await saveLocalMarkdown(cwd, input))
      }
      const profileId = requireText(url.searchParams.get('profileId'), 'profileId', 100)
      requireActivityProfile(runtime.store, sessionId, profileId)
      return sendJson(res, 200, await saveSftpMarkdown(runtime.connector, profileId, input))
    }
    if (method === 'GET' && segments[1] === 'local-file' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const cwd = runtime.sessionCwd(sessionId)
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      return sendJson(res, 200, await readLocalWorkspacePreview(cwd, requireRawText(url.searchParams.get('path'), 'path', 4096)))
    }
    if (method === 'POST' && segments[1] === 'local-delete' && segments.length === 2) {
      requireMutationHeader(req)
      const request = parseLocalDeleteRequest(await readObject(req))
      const cwd = runtime.sessionCwd(request.sessionId)
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      await deleteLocalWorkspaceEntries(cwd, request.directory, request.paths)
      return sendJson(res, 204, undefined)
    }
    if (method === 'GET' && segments[1] === 'local-download' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const cwd = runtime.sessionCwd(sessionId)
      if (cwd === undefined) throw httpError(404, '当前会话没有可用的工作目录')
      return streamLocalFile(res, url, await openLocalWorkspaceFile(cwd, requireRawText(url.searchParams.get('path'), 'path', 4096)))
    }
    if (method === 'GET' && segments[1] === 'events' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      if (runtime.store.injection(sessionId) === undefined) throw httpError(403, 'SSH access is not injected into this DSH session')
      return streamActivityEvents(req, res, sessionId, runtime.activityEvents)
    }
    if (method === 'GET' && segments.length === 1) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const injection = runtime.store.injection(sessionId)
      const ftpProfiles = runtime.store.ftpProfiles().map(profile => resolveFtpProfileUsername(runtime.store, profile))
      const profiles = sessionRemotes(injection, runtime.store.profiles(), ftpProfiles, runtime.store.remoteProjects())
      return sendJson(res, 200, {
        injection: injection ?? null,
        browsingRevision: runtime.store.browsingRevision(runtime.credentials.revision()),
        profiles,
        terminals: injection?.permission === 'terminal' ? runtime.aiTerminals.activity(sessionId, url.searchParams.get('detail') === '1') : [],
      })
    }
    if (method === 'DELETE' && segments[1] === 'terminals' && segments[2] !== undefined && segments.length === 3) {
      requireMutationHeader(req)
      if (!sessionId) throw httpError(400, 'sessionId is required')
      await closeActivityTerminal(runtime, sessionId, segments[2])
      return sendJson(res, 204, undefined)
    }
    if (method === 'PUT' && segments[1] === 'directory' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const targetSessionId = requireText(body.sessionId, 'sessionId', 200)
      const profileId = requireText(body.profileId, 'profileId', 100)
      const cwd = requireRawText(body.cwd, 'cwd', 4096)
      return sendJson(res, 200, { cwd: await setSessionDirectory(runtime.store, runtime.connector, targetSessionId, profileId, cwd) })
    }
    if (method === 'GET' && segments[1] === 'download' && segments.length === 2) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      const profileId = requireText(url.searchParams.get('profileId'), 'profileId', 100)
      requireActivityProfile(runtime.store, sessionId, profileId)
      const requestedPath = requireRawText(url.searchParams.get('path'), 'path', 4096)
      return streamSftpFile(res, url, runtime, profileId, requestedPath)
    }
    if (method === 'POST' && segments[1] === 'terminals' && segments[2] !== undefined && segments.length === 4) {
      requireMutationHeader(req)
      const terminalId = segments[2]
      const operation = segments[3]
      const body = await readObject(req)
      const targetSessionId = requireText(body.sessionId, 'sessionId', 200)
      if (operation === 'close') {
        await closeActivityTerminal(runtime, targetSessionId, terminalId)
        return sendJson(res, 204, undefined)
      }
      requireActivityTerminal(runtime.store, targetSessionId)
      if (operation === 'input') {
        runtime.aiTerminals.writeOrdered(targetSessionId, terminalId, optionalInteger(body.sequence, 0, Number.MAX_SAFE_INTEGER), requireRawText(body.text, 'text', 100_000))
        return sendJson(res, 204, undefined)
      }
      if (operation === 'resize') {
        runtime.aiTerminals.resize(targetSessionId, terminalId, requireInteger(body.cols, 'cols', 20, 400), requireInteger(body.rows, 'rows', 5, 200))
        return sendJson(res, 204, undefined)
      }
    }
    if (method === 'GET' && segments[1] === 'terminals' && segments[2] !== undefined && segments[3] === 'output' && segments.length === 4) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      requireActivityTerminal(runtime.store, sessionId)
      return sendJson(res, 200, runtime.aiTerminals.readOutput(sessionId, segments[2], optionalInteger(Number(url.searchParams.get('cursor') ?? 0), 0, Number.MAX_SAFE_INTEGER) ?? 0))
    }
    if (method === 'GET' && segments[1] === 'terminals' && segments[2] !== undefined && segments[3] === 'stream' && segments.length === 4) {
      if (!sessionId) throw httpError(400, 'sessionId is required')
      requireActivityTerminal(runtime.store, sessionId)
      const terminal = runtime.aiTerminals.get(sessionId, segments[2])
      return streamTerminalOutput(req, res, url, {
        read: cursor => terminal.readOutput(cursor),
        subscribe: listener => terminal.subscribeOutput(listener),
      })
    }
  }

  if (segments[0] === 'session-defaults' && segments.length === 1) {
    if (method === 'PUT') {
      requireMutationHeader(req)
      const body = await readObject(req)
      if (body.permission !== 'exec' && body.permission !== 'terminal') throw httpError(400, 'permission must be exec or terminal')
      if (typeof body.requireCommandApproval !== 'boolean') throw httpError(400, 'requireCommandApproval must be boolean')
      const permission = body.permission
      const approval = body.requireCommandApproval
      await runtime.store.update(state => {
        state.settings.defaultSessionPermission = permission
        state.settings.defaultRequireCommandApproval = approval
      })
    }
    if (method === 'GET' || method === 'PUT') {
      const defaults = newSessionAccess('', runtime.store.settings())
      return sendJson(res, 200, { permission: defaults.permission, requireCommandApproval: defaults.requireCommandApproval })
    }
  }

  if (segments[0] === 'settings' && segments.length === 1) {
    if (method === 'GET') return sendJson(res, 200, runtime.store.settings())
    if (method === 'PUT') {
      requireMutationHeader(req)
      const body = await readObject(req)
      if (body.reuseTerminalConnections !== undefined && typeof body.reuseTerminalConnections !== 'boolean') throw Object.assign(new Error('reuseTerminalConnections must be boolean'), { status: 400 })
      const settings = {
        defaultSessionPermission: runtime.store.settings().defaultSessionPermission ?? 'exec',
        defaultRequireCommandApproval: runtime.store.settings().defaultRequireCommandApproval ?? true,
        defaultConnectTimeoutMs: requireInteger(body.defaultConnectTimeoutMs ?? runtime.store.settings().defaultConnectTimeoutMs ?? 15_000, 'defaultConnectTimeoutMs', 1000, 120_000),
        reuseTerminalConnections: (body.reuseTerminalConnections as boolean | undefined) ?? runtime.store.settings().reuseTerminalConnections ?? false,
        allowPublicBind: body.allowPublicBind === true,
        defaultCommandTimeoutMs: requireInteger(body.defaultCommandTimeoutMs, 'defaultCommandTimeoutMs', 1000, 300_000),
        maxOutputChars: requireInteger(body.maxOutputChars, 'maxOutputChars', 1000, 1_000_000),
        ...(typeof body.githubProxy === 'string' && body.githubProxy.trim() !== '' ? { githubProxy: normalizeGitHubProxy(body.githubProxy) } : {}),
      }
      await runtime.store.update(state => { state.settings = { ...settings,
        ...(state.settings.sftpUploadConcurrency === undefined ? {} : { sftpUploadConcurrency: state.settings.sftpUploadConcurrency }),
        ...(state.settings.sftpDownloadConcurrency === undefined ? {} : { sftpDownloadConcurrency: state.settings.sftpDownloadConcurrency }),
      } })
      return sendJson(res, 200, runtime.store.settings())
    }
  }

  if (segments[0] === 'terminals') {
    if (method === 'POST' && segments[1] === 'temporary' && segments.length === 2) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const target = parseTemporarySshCommand(requireRawText(body.command, 'ssh command', 1024))
      const { password } = normalizeSecrets({ password: body.password })
      if (body.fingerprint !== undefined && (typeof body.fingerprint !== 'string' || !/^SHA256:[0-9a-f]{64}$/.test(body.fingerprint))) {
        throw httpError(400, 'Invalid SSH host fingerprint')
      }
      const profile: SshProfile = {
        ...target, id: createId('temporary-terminal'), name: target.host, authType: password ? 'password' : 'agent',
        proxy: { type: 'none' }, keepAliveIntervalMs: 15_000, connectTimeoutMs: 15_000, useDefaultConnectTimeout: true,
        terminalType: 'xterm-256color', tags: [], createdAt: Date.now(), updatedAt: Date.now(),
        ...(body.fingerprint === undefined ? {} : { hostFingerprint: body.fingerprint }),
      }
      const controller = new AbortController()
      const abort = (): void => { if (!res.writableEnded) controller.abort() }
      res.once('close', abort)
      try {
        const terminal = await runtime.terminals.createTemporary(profile, password ? { password } : {},
          optionalInteger(body.cols, 20, 400) ?? 120, optionalInteger(body.rows, 5, 200) ?? 32, controller.signal)
        if (controller.signal.aborted) await runtime.terminals.get(terminal.id).close()
        else sendJson(res, 201, { ...terminal, ...target })
      } finally { res.off('close', abort) }
      return
    }
    if (method === 'POST' && segments.length === 1) {
      requireMutationHeader(req)
      const body = await readObject(req)
      const profileId = requireText(body.profileId, 'profileId', 100)
      requiredProfile(runtime.store, profileId)
      return sendJson(res, 201, await runtime.terminals.create(profileId, optionalInteger(body.cols, 20, 400) ?? 120, optionalInteger(body.rows, 5, 200) ?? 32, undefined, body.cwd === undefined ? undefined : normalizeRemoteDirectory(body.cwd)))
    }
    const id = segments[1]
    if (id !== undefined && method === 'GET' && segments[2] === 'output') {
      return sendJson(res, 200, runtime.terminals.get(id).read(optionalInteger(Number(url.searchParams.get('cursor') ?? 0), 0, Number.MAX_SAFE_INTEGER) ?? 0))
    }
    if (id !== undefined && method === 'GET' && segments[2] === 'stream') {
      const terminal = runtime.terminals.get(id)
      return streamTerminalOutput(req, res, url, {
        read: cursor => terminal.read(cursor),
        subscribe: listener => terminal.subscribeOutput(listener),
      })
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'attach') {
      requireMutationHeader(req)
      const body = await readObject(req)
      return sendJson(res, 200, runtime.terminals.get(id).attach(requireText(body.profileId, 'profileId', 200)))
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'input') {
      requireMutationHeader(req)
      const body = await readObject(req)
      runtime.terminals.get(id).writeOrdered(optionalInteger(body.sequence, 0, Number.MAX_SAFE_INTEGER), requireRawText(body.text, 'text', 100_000), body.inputEpoch === undefined ? undefined : requireText(body.inputEpoch, 'inputEpoch', 200))
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'POST' && segments[2] === 'resize') {
      requireMutationHeader(req)
      const body = await readObject(req)
      runtime.terminals.get(id).resize(requireInteger(body.cols, 'cols', 20, 400), requireInteger(body.rows, 'rows', 5, 200))
      return sendJson(res, 204, undefined)
    }
    if (id !== undefined && method === 'DELETE' && segments.length === 2) {
      requireMutationHeader(req)
      await runtime.terminals.get(id).close()
      return sendJson(res, 204, undefined)
    }
  }

  throw httpError(404, 'SSH API route was not found')
}

async function closeActivityTerminal(runtime: SshApiRuntime, sessionId: string, terminalId: string): Promise<void> {
  requireActivityTerminal(runtime.store, sessionId)
  if (!await runtime.aiTerminals.close(sessionId, terminalId)) {
    throw httpError(404, 'SSH terminal was not found in the current DSH session')
  }
}

async function profileViews(runtime: SshApiRuntime): Promise<unknown[]> {
  return Promise.all(runtime.store.profiles().map(profile => profileView(runtime, profile)))
}

async function profileView(runtime: SshApiRuntime, profile: SshProfile): Promise<unknown> {
  const terminalCredentialId = runtime.store.terminalCredential(profile)
  if (profile.credentialId !== undefined) {
    const entry = requiredCredentialEntry(runtime.store, profile.credentialId)
    const credential = await runtime.credentials.describeEntry(entry.id)
    const requiredField = entry.authType === 'password' ? 'password' : 'privateKey'
    return { ...profile, terminalCredentialId, username: entry.username, authType: entry.authType, credential: { ...credential, configured: credential.fields.includes(requiredField), source: 'vault', entryId: entry.id, entryName: entry.name } }
  }
  const credential = await runtime.credentials.describe(profile.id)
  const requiredField = profile.authType === 'password' ? 'password' : profile.authType === 'private-key' ? 'privateKey' : undefined
  return { ...profile, terminalCredentialId, credential: { ...credential, configured: requiredField === undefined || credential.fields.includes(requiredField), source: 'profile' } }
}

async function credentialEntryViews(runtime: SshApiRuntime): Promise<unknown[]> {
  return Promise.all(runtime.store.credentialEntries().map(entry => credentialEntryView(runtime, entry)))
}

async function credentialEntryView(runtime: SshApiRuntime, entry: CredentialEntry): Promise<unknown> {
  const credential = await runtime.credentials.describeEntry(entry.id)
  const requiredField = entry.authType === 'password' ? 'password' : 'privateKey'
  return { ...entry, credential: { ...credential, configured: credential.fields.includes(requiredField) }, ...runtime.store.credentialUsage(entry.id) }
}

async function proxyEntryViews(runtime: SshApiRuntime): Promise<unknown[]> {
  return Promise.all(runtime.store.proxyEntries().map(entry => proxyEntryView(runtime, entry)))
}

async function proxyEntryView(runtime: SshApiRuntime, entry: ProxyEntry): Promise<unknown> {
  const credential = await runtime.credentials.describeProxyEntry(entry.id)
  return { ...entry, credential, references: runtime.store.profiles().filter(profile => profile.proxy.type === 'saved' && profile.proxy.proxyId === entry.id).length + runtime.store.ftpProfiles().filter(profile => profile.proxy.type === 'saved' && profile.proxy.proxyId === entry.id).length + (runtime.store.groupProxies?.() ?? []).filter(group => group.proxyId === entry.id).length }
}

async function ftpProfileViews(runtime: SshApiRuntime): Promise<unknown[]> { return Promise.all(runtime.store.ftpProfiles().map(profile => ftpProfileView(runtime, profile))) }

async function ftpProfileView(runtime: SshApiRuntime, profile: FtpProfile): Promise<unknown> {
  if (profile.authMode === 'anonymous') return { ...profile, username: 'anonymous', credential: { configured: false, fields: [], source: 'profile' } }
  if (profile.credentialId !== undefined) {
    const entry = requiredPasswordCredential(runtime.store, profile.credentialId)
    const credential = await runtime.credentials.describeEntry(entry.id)
    return { ...profile, username: entry.username, credential: { ...credential, configured: credential.fields.includes('password'), source: 'vault', entryId: entry.id, entryName: entry.name } }
  }
  const credential = await runtime.credentials.describeFtp(profile.id)
  return { ...profile, credential: { ...credential, configured: credential.fields.includes('password'), source: 'profile' } }
}

function requiredProfile(store: SshStore, id: string): SshProfile {
  const profile = store.profile(id)
  if (profile === undefined) throw httpError(404, 'SSH profile was not found')
  return profile
}

function requiredFtpProfile(store: SshStore, id: string): FtpProfile {
  const profile = store.ftpProfile(id)
  if (profile === undefined) throw httpError(404, 'FTP profile was not found')
  return profile
}

function requiredRemoteProject(store: SshStore, id: string, profileId: string): RemoteProject {
  const project = store.remoteProject(id)
  if (project === undefined || project.profileId !== profileId) throw httpError(404, 'remote project was not found')
  return project
}

function requiredForward(store: SshStore, id: string): ForwardRule {
  const rule = store.forward(id)
  if (rule === undefined) throw httpError(404, 'port-forward rule was not found')
  return rule
}

function requiredCredentialEntry(store: SshStore, id: string): CredentialEntry {
  const entry = store.credentialEntry(id)
  if (entry === undefined) throw httpError(404, 'SSH credential entry was not found')
  return entry
}

function requiredProxyEntry(store: SshStore, id: string): ProxyEntry {
  const entry = store.proxyEntry(id)
  if (entry === undefined) throw httpError(404, 'SSH proxy entry was not found')
  return entry
}

function requireCredentialSecret(authType: CredentialEntry['authType'], secrets: ReturnType<typeof normalizeSecrets>): void {
  if (authType === 'password' && !secrets.password) throw httpError(400, 'password is required for this credential entry')
  if (authType === 'private-key' && !secrets.privateKey) throw httpError(400, 'private key is required for this credential entry')
}

function normalizeProxySecrets(value: unknown): ReturnType<typeof normalizeSecrets> {
  const { proxyPassword } = normalizeSecrets(value)
  return proxyPassword === undefined ? {} : { proxyPassword }
}

function runActivityFile<T, Access>(runtime: SshApiRuntime, sessionId: string, endpointId: string, authorize: () => Access, operation: (session: RemoteFileSystemSession, access: Access, checkAccess: () => Access) => Promise<T>, signal?: AbortSignal, retryFtpDirectory = false): Promise<T> {
  authorize()
  const revision = runtime.store.browsingRevision(runtime.credentials.revision())
  const checkAccess = (): Access => {
    const access = authorize()
    if (runtime.store.browsingRevision(runtime.credentials.revision()) !== revision) throw httpError(409, 'Remote connection configuration changed while browsing')
    return access
  }
  return runtime.fileSessions.runActivity(sessionId, endpointId, revision, async session => {
    const result = await operation(session, checkAccess(), checkAccess)
    checkAccess()
    return result
  }, signal, retryFtpDirectory ? checkAccess : undefined)
}

function requireActivityProfile(store: SshStore, sessionId: string, profileId: string): SessionInjection {
  const injection = store.injection(sessionId)
  if (injection === undefined) throw httpError(403, 'SSH access is not injected into this DSH session')
  if (!injection.profileIds.includes(profileId)) throw httpError(403, 'This SSH profile is not injected into the current DSH session')
  return injection
}

function requireActivityTerminal(store: SshStore, sessionId: string): SessionInjection {
  const injection = store.injection(sessionId)
  if (injection === undefined || injection.permission !== 'terminal') throw httpError(403, 'Terminal control is not granted to this DSH session')
  return injection
}

function assertCurrentProject(current: WorkspaceMountConfiguration | undefined, body: Record<string, unknown>): void {
  if (!current || current.workspaceId !== body.workspaceId || current.revision !== body.revision) {
    throw httpError(409, '项目挂载已变化，请重新进入编辑后再试')
  }
}

/** Effective source identity is returned to the UI but never persisted in session configuration. */
function sessionAccessView(store: SshStore, sessionId: string, defaults = false) {
  const access = defaults ? store.sessionAccess(sessionId) : store.injection(sessionId)
  const workspace = access?.mountMode === 'inherit' ? store.workspaceMounts(sessionId) : undefined
  return access && workspace ? { ...access, mountSource: { workspaceId: workspace.workspaceId, revision: workspace.revision } } : access
}

function parseProfileIds(value: unknown, store: SshStore): string[] {
  if (!Array.isArray(value) || value.length > 100) throw httpError(400, 'profileIds must be an array')
  return [...new Set(value.map(item => requireText(item, 'profileId', 100)))].map(id => requiredProfile(store, id).id)
}

function parseWorkingDirectories(value: unknown, profileIds: string[]): Record<string, string> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw httpError(400, 'workingDirectories must be an object')
  const result: Record<string, string> = {}
  for (const [profileId, rawPath] of Object.entries(value)) {
    if (!profileIds.includes(profileId)) continue
    const path = requireRawText(rawPath, 'working directory', 4096).trim()
    if (path.length > 0) result[profileId] = path
  }
  return result
}

function parseWorkingProjectIds(value: unknown, profileIds: string[], store: SshStore): Record<string, string> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw httpError(400, 'workingProjectIds must be an object')
  const result: Record<string, string> = {}
  for (const [profileId, rawProjectId] of Object.entries(value)) {
    if (!profileIds.includes(profileId)) continue
    const projectId = requireText(rawProjectId, 'working project id', 100)
    result[profileId] = requiredRemoteProject(store, projectId, profileId).id
  }
  return result
}

function parseFileEndpointIds(value: unknown, files: RemoteFileSystems): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100) throw httpError(400, 'fileEndpointIds must be an array')
  return [...new Set(value.map(item => requireText(item, 'fileEndpointId', 110)))].map(id => {
    if (files.endpoint(id) === undefined) throw httpError(404, `file endpoint ${id} was not found`)
    return id
  })
}

function parseTransferRequest(value: Record<string, unknown>) {
  const conflict = value.conflictPolicy
  if (conflict !== 'fail' && conflict !== 'skip' && conflict !== 'overwrite' && conflict !== 'rename') throw httpError(400, 'invalid conflictPolicy')
  if (!Array.isArray(value.sourcePaths)) throw httpError(400, 'sourcePaths must be an array')
  return {
    sourceEndpointId: requireText(value.sourceEndpointId, 'sourceEndpointId', 110),
    sourcePaths: value.sourcePaths.map(path => requireRawText(path, 'source path', 4096)),
    destinationEndpointId: requireText(value.destinationEndpointId, 'destinationEndpointId', 110),
    destinationDirectory: requireRawText(value.destinationDirectory, 'destinationDirectory', 4096),
    conflictPolicy: conflict as TransferConflictPolicy,
  }
}

function parseFileDeleteRequest(value: Record<string, unknown>) {
  if (!Array.isArray(value.paths) || value.paths.length < 1 || value.paths.length > 100) throw httpError(400, 'paths must contain 1-100 entries')
  const paths = [...new Set(value.paths.map(path => requireRawText(path, 'remote path', 4096)))]
  for (const path of paths) assertDeletableRemotePath(path)
  return {
    paneId: requireText(value.paneId, 'paneId', 100),
    endpointId: requireText(value.endpointId, 'endpointId', 110),
    directory: requireRawText(value.directory, 'directory', 4096),
    paths,
  }
}

function parseLocalDeleteRequest(value: Record<string, unknown>) {
  if (!Array.isArray(value.paths) || value.paths.length < 1 || value.paths.length > 100) throw httpError(400, 'paths must contain 1-100 entries')
  return {
    sessionId: requireText(value.sessionId, 'sessionId', 200),
    directory: requireRawText(value.directory, 'directory', 4096),
    paths: [...new Set(value.paths.map(path => requireRawText(path, 'local path', 4096)))],
  }
}

function parseFileMoveRequest(value: Record<string, unknown>) {
  if (!Array.isArray(value.paths) || value.paths.length < 1 || value.paths.length > 100) throw httpError(400, 'paths must contain 1-100 entries')
  return {
    paneId: requireText(value.paneId, 'paneId', 100),
    endpointId: requireText(value.endpointId, 'endpointId', 110),
    sourceDirectory: requireRawText(value.sourceDirectory, 'sourceDirectory', 4096),
    destinationDirectory: requireRawText(value.destinationDirectory, 'destinationDirectory', 4096),
    paths: [...new Set(value.paths.map(path => requireRawText(path, 'remote path', 4096)))],
  }
}

function assertDeletableRemotePath(value: string): void {
  const normalized = value.trim().replaceAll('\\', '/').replace(/\/+$/, '') || '/'
  if (normalized === '/' || normalized === '.' || normalized === '~' || /^[A-Za-z]:$/.test(normalized)) throw httpError(400, 'refusing to delete a remote filesystem root')
}

function defaultFtpPort(protocol: FtpProfile['protocol']): number { return protocol === 'ftps-implicit' ? 990 : 21 }

function createId(prefix: string): string { return `${prefix}-${randomBytes(10).toString('hex')}` }

function assertSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin
  const host = req.headers.host
  if (origin !== undefined && host !== undefined && new URL(origin).host !== host) throw httpError(403, 'cross-origin SSH API access is forbidden')
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'same-site' && site !== 'none') throw httpError(403, 'cross-site SSH API access is forbidden')
}

function requireMutationHeader(req: IncomingMessage): void {
  if (req.headers['x-dsh-ssh-request'] !== '1') throw httpError(403, 'missing SSH mutation request header')
}

async function readObject(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  let total = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) throw httpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { throw httpError(400, 'request body must be valid JSON') }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw httpError(400, 'request body must be an object')
  return parsed as Record<string, unknown>
}

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw httpError(400, `${label} is invalid`)
  return value.trim()
}

function requireRawText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw httpError(400, `${label} is invalid`)
  return value
}

function requireRemoteFilename(value: unknown): string {
  const filename = requireText(value, 'name', 255)
  if (filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\')) throw httpError(400, 'name must be a single remote filename')
  return filename
}

function requireInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw httpError(400, `${label} must be an integer between ${min} and ${max}`)
  return value
}

function optionalInteger(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return requireInteger(value, 'value', min, max)
}

function httpError(status: number, message: string): Error { return Object.assign(new Error(message), { status }) }

function assertProfileEndpointAvailable(profiles: readonly SshProfile[], candidate: Pick<SshProfile, 'host' | 'port'>, excludeId?: string): void {
  const duplicate = findDuplicateProfileEndpoint(profiles, candidate, excludeId)
  if (duplicate === undefined) return
  throw Object.assign(new Error(`该主机地址和端口已存在：${duplicate.name}`), { status: 409, code: 'DUPLICATE_PROFILE_ENDPOINT' })
}

async function streamSftpFile(res: ServerResponse, url: URL, runtime: SshApiRuntime, profileId: string, requestedPath: string): Promise<void> {
  const concurrency = effectiveTransferConcurrency(runtime.store.settings().sftpDownloadConcurrency, defaultDownloadConcurrency)
  const file = await openSftpFile(runtime.connector, profileId, requestedPath, undefined, concurrency)
  const filename = file.path.replaceAll('\\', '/').split('/').at(-1) || 'download'
  res.statusCode = 200
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Content-Length', String(file.size))
  res.setHeader('Content-Disposition', `${url.searchParams.get('inline') === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  try { await pipeline(file.stream, res) } finally { file.close() }
}

async function streamLocalFile(res: ServerResponse, url: URL, file: Awaited<ReturnType<typeof openLocalWorkspaceFile>>): Promise<void> {
  const filename = file.path.replaceAll('\\', '/').split('/').at(-1) || 'download'
  res.statusCode = 200
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Content-Length', String(file.size))
  res.setHeader('Content-Disposition', `${url.searchParams.get('inline') === '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  await pipeline(file.stream, res)
}

async function streamRemoteEndpointFile(req: IncomingMessage, res: ServerResponse, runtime: SshApiRuntime, endpointId: string, requestedPath: string, concurrency: number): Promise<void> {
  const controller = new AbortController()
  let session: Awaited<ReturnType<RemoteFileSystems['connect']>> | undefined
  const abortRequest = (): void => controller.abort()
  const abortResponse = (): void => { if (!res.writableEnded) controller.abort() }
  req.once('aborted', abortRequest)
  res.once('close', abortResponse)
  try {
    session = await runtime.files.connect(endpointId, controller.signal)
    const entry = await session.stat(requestedPath, controller.signal)
    const query = new URL(req.url ?? '/', 'http://ssh.local').searchParams
    const scopedSession = query.get('sessionId')
    if (scopedSession !== null) {
      const access = runtime.store.injection(scopedSession)
      if (!access || !fileEndpointIds(access).includes(endpointId)) throw httpError(403, '当前会话未授权此文件连接')
      const mime = mimeTypeFor(entry.path)
      const mediaPreview = query.get('inline') === '1' && entry.kind === 'file' && (mime.startsWith('image/') || mime === 'application/pdf') && Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= MAX_MEDIA_PREVIEW_BYTES
      if (!canTransferFiles(access, endpointId) && !mediaPreview) throw httpError(403, '当前会话仅允许浏览此文件连接')
    }
    const resolvedFtpEntry = session.endpoint.kind === 'ftp' && typeof entry.navigable === 'boolean'
    if (entry.kind !== 'file' && entry.kind !== 'directory' && !resolvedFtpEntry) throw httpError(400, 'this remote entry cannot be downloaded')
    const basename = remoteName(entry.path) || remoteName(requestedPath) || 'download'
    const directory = entry.kind === 'directory' || (resolvedFtpEntry && entry.navigable === true)
    const tasks = directory ? await scanRemoteTree(session, [entry.path], controller.signal) : undefined
    const filename = directory ? `${basename}.tar` : basename
    res.statusCode = 200
    res.setHeader('Cache-Control', 'private, no-store')
    const inline = !directory && new URL(req.url ?? '/', 'http://ssh.local').searchParams.get('inline') === '1'
    res.setHeader('Content-Type', directory ? 'application/x-tar' : inline ? mimeTypeFor(entry.path) : 'application/octet-stream')
    if (entry.kind === 'file' && Number.isSafeInteger(entry.size) && entry.size >= 0) res.setHeader('Content-Length', String(entry.size))
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`)
    if (inline) res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (tasks !== undefined) await streamRemoteTar(session, tasks, res, controller.signal)
    else {
      const options = session.endpoint.kind === 'sftp' && entry.kind === 'file' && Number.isSafeInteger(entry.size) && entry.size >= 0
        ? { size: entry.size, concurrency }
        : undefined
      await session.download(entry.path, res, controller.signal, options)
    }
    if (!res.writableEnded) res.end()
  } finally {
    req.off('aborted', abortRequest)
    res.off('close', abortResponse)
    session?.close()
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(value === undefined ? '' : JSON.stringify(value))
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) { res.destroy(); return }
  const value = (error !== null && typeof error === 'object' ? error : {}) as Error & { status?: number; code?: string | number }
  const permissionDenied = value.code === 3 || value.code === '3' || value.code === 'EACCES' || value.code === 'EPERM'
    || value.code === 550 && /permission denied|access denied|not permitted|not allowed|insufficient.*(?:permission|privilege)|read.only/i.test(value.message ?? '')
  const status = Number.isInteger(value.status) ? value.status! : value instanceof HostKeyRequiredError ? 409 : permissionDenied ? 403 : 500
  sendJson(res, status, {
    error: value instanceof Error ? value.message : String(error),
    ...value.code === undefined ? {} : { code: value.code },
    ...value instanceof HostKeyRequiredError ? value.details : {},
  })
}

async function handleBrowserUpload(req: IncomingMessage, res: ServerResponse, url: URL, uploads: Map<string, number>,
  perform: (signal: AbortSignal, length: number | undefined, options: UploadOptions) => Promise<unknown>): Promise<void> {
  const length = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length'])
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) throw httpError(400, 'Invalid upload length')
  const concurrency = Number(url.searchParams.get('concurrency') ?? defaultUploadConcurrency)
  if (!transferConcurrencyChoices.includes(concurrency)) throw httpError(400, 'Invalid upload concurrency')
  const id = url.searchParams.get('transferId')
  if (id !== null && !/^[a-f0-9]{32}$/.test(id)) throw httpError(400, 'Invalid transfer id')
  if (id && uploads.has(id)) throw httpError(409, 'Transfer already active')
  const controller = new AbortController()
  const idle = setTimeout(() => controller.abort(new Error('上传长时间没有进展')), 300_000)
  const abort = (): void => { if (!res.writableEnded) controller.abort(new Error('上传连接已断开')) }
  req.once('aborted', abort)
  res.once('close', abort)
  if (id) uploads.set(id, 0)
  let previous = 0
  try {
    const result = await perform(controller.signal, length, { concurrency, onProgress(bytes) {
      if (bytes <= previous) return
      previous = bytes
      idle.refresh()
      if (id) uploads.set(id, bytes)
    } })
    sendJson(res, 201, result)
  } finally {
    clearTimeout(idle)
    if (id) uploads.delete(id)
    req.off('aborted', abort)
    res.off('close', abort)
  }
}
