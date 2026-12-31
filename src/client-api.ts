import type { FileChecksumInfo, FileChecksums } from './ftp-checksums.js'
export const SSH_API = '/ssh-local/v1'
import { createBrowserTransfer, registerBrowserTransferCancellation, updateBrowserTransfer } from './browser-transfers.js'
import { readUploadConcurrency, readDownloadConcurrency, saveUploadConcurrency, saveDownloadConcurrency } from './transfer-concurrency.js'
import { createSharedRead } from './shared-read.js'
import type { MountMode, WorkspaceMountConfiguration } from './domain.js'
export function loadNativeDirectorySupport(): Promise<{ available: boolean }> { return api('/activity/native-directory') }
export function openNativeDirectory(sessionId: string, path: string): Promise<{ opened: boolean }> {
  return api('/activity/native-directory', { method: 'POST', body: JSON.stringify({ sessionId, path }) })
}

export interface CredentialView { configured: boolean; writable: boolean; fields: string[]; source: 'profile' | 'vault'; entryId?: string; entryName?: string }
export interface ProfileView {
  terminalCredentialId?: string
  rawCommand?: boolean
  sftpPathMappings?: import('./sftp-path-mapping.js').SftpPathMapping[]
  id: string; name: string; host: string; port: number; username: string
  group?: string
  authType: 'password' | 'private-key' | 'agent'; hostFingerprint?: string
  credentialId?: string
  proxy: { type: 'none' } | { type: 'http' | 'socks5'; host: string; port: number; username?: string } | { type: 'saved'; proxyId: string } | { type: 'jump'; profileIds: string[] }
  keepAliveIntervalMs: number; connectTimeoutMs: number; terminalType: string; tags: string[]
  useDefaultConnectTimeout?: boolean
  credential: CredentialView
}
export interface VaultEntryView {
  id: string; name: string; username: string; authType: 'password' | 'private-key'; createdAt: number; updatedAt: number; references: number
  usedForLogin: boolean
  credential: { configured: boolean; writable: boolean; fields: string[] }
}
export interface ProxyEntryView {
  id: string; name: string; proxyType: 'http' | 'socks5'; host: string; port: number; username?: string
  createdAt: number; updatedAt: number; references: number
  credential: { configured: boolean; writable: boolean; fields: string[] }
}
export interface ForwardView {
  id: string; profileId: string; name: string; kind: 'local' | 'remote' | 'dynamic'
  bindHost: string; bindPort: number; targetHost?: string; targetPort?: number; autoStart: boolean
}
export interface ForwardStatus { ruleId: string; state: 'stopped' | 'starting' | 'running' | 'error'; bindHost: string; bindPort: number; connections: number; error?: string }
export interface InjectionView {
  mountMode?: MountMode
  mountSource?: Pick<WorkspaceMountConfiguration, 'workspaceId' | 'revision'>
  sessionId: string; profileIds: string[]; permission: 'exec' | 'terminal'; requireCommandApproval: boolean
  fileEndpointIds: string[]; filePermission: 'browse' | 'transfer'; requireFileApproval: boolean
  allowLocalUpload?: boolean; allowLocalDownload?: boolean
  workingDirectories: Record<string, string>; workingProjectIds: Record<string, string>; updatedAt: number
  mountedProjectIds?: Record<string, string[]>
}
export interface FtpProfileView {
  authMode?: 'password' | 'anonymous'
  id: string; name: string; group?: string; protocol: 'ftp' | 'ftps-explicit' | 'ftps-implicit'
  tags: string[]
  host: string; port: number; username: string; credentialId?: string
  proxy: { type: 'none' } | { type: 'saved'; proxyId: string }
  initialPath: string; connectTimeoutMs: number; tlsServerName?: string
  credential: CredentialView
}
export type FileEndpointView = import('./remote-files.js').RemoteEndpointView
export interface TransferJobView {
  id: string; ownerId: string; state: 'queued' | 'scanning' | 'transferring' | 'completed' | 'failed' | 'cancelled'
  request: { sourceEndpointId: string; sourcePaths: string[]; destinationEndpointId: string; destinationDirectory: string; conflictPolicy: 'fail' | 'skip' | 'overwrite' | 'rename' }
  totalFiles: number; completedFiles: number; skippedFiles: number; totalBytes: number; transferredBytes: number
  currentPath?: string; error?: string; createdAt: number; startedAt?: number; completedAt?: number
}
export interface RemoteProjectView { id: string; profileId: string; name: string; path: string; createdAt: number; updatedAt: number }
export interface SettingsView { allowPublicBind: boolean; defaultCommandTimeoutMs: number; defaultConnectTimeoutMs?: number; reuseTerminalConnections?: boolean; maxOutputChars: number; githubProxy?: string }
export interface GistSyncView {
  authPaused?: boolean
  lastErrorAt?: number
  autoSync: boolean
  strategy: 'smart' | 'local-first' | 'cloud-first'
  backupRetention: number
  gistId?: string
  oauthClientId?: string
  tokenConfigured: boolean
  encryptionConfigured: boolean
  running: boolean
  lastSyncAt?: number
  lastResult?: 'uploaded' | 'downloaded' | 'merged' | 'unchanged'
  lastError?: string
  gistUrl?: string
  githubLogin?: string
  cloudVersion?: string
  oauthAvailable: boolean
}
export interface GitHubDeviceFlowStart { id: string; userCode: string; verificationUri: string; expiresAt: number; retryAfterMs: number }
export type GitHubDeviceFlowStatus = { state: 'pending'; retryAfterMs: number } | { state: 'complete'; login: string }
export interface ActivityProfileView { id: string; name: string; host: string; port: number; username: string; cwd: string; endpointId?: string; kind?: 'sftp' | 'ftp'; protocol?: FileEndpointView['protocol']; mountedDirectories?: Array<{ id: string; name: string; path: string }> }
export interface ActivityCommandView { id: string; command: string; submitted: boolean; startedAt: number; completedAt: number; output: string; waitReason: string; truncated: boolean }
export interface ActivityTerminalView {
  terminalId: string; profileId: string; name: string; cwd: string; createdAt: number
  status: { kind: 'running' } | { kind: 'exited'; exitCode: number | null; signal: string | null }
  scrollback?: string; commands?: ActivityCommandView[]
}
export interface ActivityView { injection: InjectionView | null; profiles: ActivityProfileView[]; terminals: ActivityTerminalView[]; browsingRevision?: string }
export interface TerminalOpenedEvent { type: 'terminal-opened'; sessionId: string; terminalId: string; profileId: string; createdAt: number }
export interface SftpEntryView extends FileChecksumInfo { name: string; path: string; kind: 'directory' | 'file' | 'symlink' | 'other'; navigable?: boolean; size: number; modifiedAt: number; modifiedAtText?: string }
export interface SftpDirectoryView { path: string; parent: string | null; entries: SftpEntryView[] }
export interface SftpFilePreviewView extends FileChecksumInfo { modifiedAt?: number; modifiedAtText?: string; path: string; name: string; size: number; mimeType: string; kind: 'text' | 'image' | 'pdf' | 'binary'; text?: string; truncated?: boolean; contentHash?: string; previewUnavailable?: 'too-large' | 'unreadable' }

export interface MarkdownSaveInput { path: string; text: string; expectedHash: string }
export function saveLocalWorkspaceMarkdown(sessionId: string, input: MarkdownSaveInput): Promise<{ contentHash: string }> {
  return api(`/activity/local-markdown?${new URLSearchParams({ sessionId })}`, { method: 'PUT', body: JSON.stringify(input), signal: AbortSignal.timeout(60_000) })
}
export function saveActivityMarkdown(sessionId: string, profileId: string, input: MarkdownSaveInput): Promise<{ contentHash: string }> {
  return api(`/activity/markdown?${new URLSearchParams({ sessionId, profileId })}`, { method: 'PUT', body: JSON.stringify(input), signal: AbortSignal.timeout(60_000) })
}
export function saveProfileMarkdown(profileId: string, input: MarkdownSaveInput): Promise<{ contentHash: string }> {
  return api(`/profiles/${encodeURIComponent(profileId)}/sftp/markdown`, { method: 'PUT', body: JSON.stringify(input), signal: AbortSignal.timeout(60_000) })
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body?: Record<string, unknown>) { super(message); this.name = 'ApiError' }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? 'GET'
  const response = await fetch(`${SSH_API}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-DSH-SSH-Request': '1' },
      ...init.headers,
    },
  })
  if (method !== 'GET' && method !== 'HEAD' && response.ok) profilesRead.invalidate()
  if (response.status === 204) return undefined as T
  const body = await response.json().catch((error: unknown) => {
    init.signal?.throwIfAborted()
    if (response.ok) throw error
    return {}
  }) as Record<string, unknown>
  if (!response.ok) throw new ApiError(response.status, typeof body.error === 'string' ? body.error : `HTTP ${response.status}`, body)
  return body as T
}

const profilesRead = createSharedRead(() => api<ProfileView[]>('/profiles'))
export function loadProfiles(): Promise<ProfileView[]> { return profilesRead.read() }
export function moveProfileToGroup(profileId: string, group?: string): Promise<ProfileView> {
  return api(`/profiles/${encodeURIComponent(profileId)}/group`, { method: 'PUT', body: JSON.stringify({ group: group ?? null }) })
}
export function loadFtpProfiles(): Promise<FtpProfileView[]> { return api('/ftp-profiles') }
export function loadFileEndpoints(): Promise<FileEndpointView[]> { return api('/file-transfer/endpoints') }
export function inspectFileEndpointEntry(paneId: string, endpointId: string, path: string): Promise<SftpEntryView> {
  return api(`/file-transfer/stat?${new URLSearchParams({ paneId, endpointId, path })}`)
}
export function loadFileEndpointDirectory(paneId: string, endpointId: string, path?: string): Promise<SftpDirectoryView> {
  const query = new URLSearchParams({ paneId, endpointId }); if (path !== undefined) query.set('path', path)
  return api(`/file-transfer/directory?${query.toString()}`)
}
export interface FilePaneTarget { paneId: string; endpointId: string; sessionId?: string }
function filePaneQuery(target: FilePaneTarget): URLSearchParams {
  const query = new URLSearchParams({ paneId: target.paneId, endpointId: target.endpointId })
  if (target.sessionId !== undefined) query.set('sessionId', target.sessionId)
  return query
}
export function loadFileChecksums(target: FilePaneTarget, file: { path: string; size: number; modifiedAt: number }, signal: AbortSignal): Promise<FileChecksums> {
  const query = filePaneQuery(target)
  query.set('path', file.path)
  query.set('size', String(file.size))
  query.set('modifiedAt', String(file.modifiedAt))
  return api(`/file-transfer/checksums?${query}`, { signal })
}
export function renameFileEndpointEntry(target: FilePaneTarget, directory: string, sourceName: string, name: string, signal: AbortSignal): Promise<{ path: string }> {
  return api(`/file-transfer/rename?${filePaneQuery(target)}`, { method: 'POST', body: JSON.stringify({ directory, sourceName, name }), signal })
}
export function createFileEndpointDirectory(target: FilePaneTarget, directory: string, name: string, signal: AbortSignal): Promise<{ path: string }> {
  return api(`/file-transfer/directory?${filePaneQuery(target)}`, { method: 'POST', body: JSON.stringify({ directory, name }), signal })
}
export function activityFileQuery(sessionId: string, endpointId: string, paneId: string, path: string): string {
  return new URLSearchParams({ sessionId, endpointId, paneId, path }).toString()
}
export interface TransferPreferences { uploadConcurrency: number; downloadConcurrency: number }
let initializingTransferPreferences: Promise<TransferPreferences> | undefined
export async function saveTransferPreferences(patch: Partial<TransferPreferences> & { onlyIfUnset?: boolean }): Promise<TransferPreferences> {
  const result = await api<TransferPreferences>('/file-transfer/preferences', { method: 'PUT', body: JSON.stringify(patch) })
  saveUploadConcurrency(result.uploadConcurrency); saveDownloadConcurrency(result.downloadConcurrency)
  return result
}
export function initializeTransferPreferences(): Promise<TransferPreferences> {
  return initializingTransferPreferences ??= saveTransferPreferences({ uploadConcurrency: readUploadConcurrency(), downloadConcurrency: readDownloadConcurrency(), onlyIfUnset: true }).finally(() => { initializingTransferPreferences = undefined })
}
export function loadActivityFileDirectory(sessionId: string, endpointId: string, paneId: string, path: string, signal?: AbortSignal): Promise<SftpDirectoryView> {
  return api(`/file-transfer/directory?${activityFileQuery(sessionId, endpointId, paneId, path)}`, { signal: signal ?? null })
}
export function loadActivityFileEntry(sessionId: string, endpointId: string, paneId: string, path: string, signal?: AbortSignal): Promise<SftpEntryView> {
  return api(`/file-transfer/stat?${activityFileQuery(sessionId, endpointId, paneId, path)}`, { signal: signal ?? null })
}
export function loadActivityFilePreview(sessionId: string, endpointId: string, paneId: string, path: string, signal?: AbortSignal): Promise<SftpFilePreviewView> {
  return api(`/file-transfer/preview?${activityFileQuery(sessionId, endpointId, paneId, path)}`, { signal: signal ?? null })
}
export function activityFileUrl(sessionId: string, endpointId: string, paneId: string, path: string, inline = false): string {
  return `${SSH_API}/file-transfer/download?${activityFileQuery(sessionId, endpointId, paneId, path)}${inline ? '&inline=1' : ''}`
}
export function uploadActivityFtpFile(sessionId: string, endpointId: string, directory: string, file: File): Promise<{ path: string; name: string; size: number }> {
  const query = new URLSearchParams({ sessionId, endpointId, directory, name: file.name })
  return uploadBrowserFile(`${SSH_API}/file-transfer/upload?${query}`, file)
}
export function fileEndpointDownloadUrl(endpointId: string, path: string, concurrency: number): string {
  return `${SSH_API}/file-transfer/download?${new URLSearchParams({ endpointId, path, concurrency: String(concurrency) }).toString()}`
}
export function deleteFileEndpointEntries(request: { paneId: string; endpointId: string; directory: string; paths: string[] }): Promise<void> {
  return api('/file-transfer/delete', { method: 'POST', body: JSON.stringify(request) })
}
export function moveFileEndpointEntries(request: { paneId: string; endpointId: string; sourceDirectory: string; destinationDirectory: string; paths: string[] }): Promise<void> {
  return api('/file-transfer/move', { method: 'POST', body: JSON.stringify(request) })
}
export function loadTransferJobs(): Promise<TransferJobView[]> { return api('/file-transfer/jobs') }
export function startFileTransfer(request: TransferJobView['request']): Promise<TransferJobView> { return api('/file-transfer/jobs', { method: 'POST', body: JSON.stringify(request) }) }
export function cancelFileTransfer(jobId: string): Promise<TransferJobView> { return api(`/file-transfer/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE', signal: AbortSignal.timeout(15_000) }) }
export function dismissFileTransferJob(jobId: string): Promise<void> { return api(`/file-transfer/jobs/${encodeURIComponent(jobId)}/history`, { method: 'DELETE' }) }
export function loadVaultEntries(): Promise<VaultEntryView[]> { return api('/vault') }
export function loadProxyEntries(): Promise<ProxyEntryView[]> { return api('/proxies') }
export function loadForwards(): Promise<{ rules: ForwardView[]; statuses: ForwardStatus[] }> { return api('/forwards') }
export function loadInjection(sessionId: string): Promise<InjectionView | null> { return api(`/injections?sessionId=${encodeURIComponent(sessionId)}&defaults=1`) }
export function loadWorkspaceMounts(sessionId: string): Promise<WorkspaceMountConfiguration> {
  return api(`/project-mounts?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
}
export function saveWorkspaceMounts(sessionId: string, mounts: WorkspaceMountConfiguration): Promise<WorkspaceMountConfiguration> {
  return api(`/project-mounts?sessionId=${encodeURIComponent(sessionId)}`, { method: 'PUT', body: JSON.stringify(mounts) })
}
export function saveMountMode(sessionId: string, workspaceId: string | null, mode: MountMode): Promise<InjectionView> {
  return api(`/injections/${encodeURIComponent(sessionId)}/mount-mode`, { method: 'PUT', body: JSON.stringify({ workspaceId, mode }) })
}
export function loadRemoteProjects(profileId: string): Promise<RemoteProjectView[]> { return api(`/profiles/${encodeURIComponent(profileId)}/projects`) }
export function createRemoteProject(profileId: string, project: { name: string; path: string }): Promise<RemoteProjectView> {
  return api(`/profiles/${encodeURIComponent(profileId)}/projects`, { method: 'POST', body: JSON.stringify({ project }) })
}
export function updateRemoteProject(profileId: string, projectId: string, project: { name: string; path: string }): Promise<RemoteProjectView> {
  return api(`/profiles/${encodeURIComponent(profileId)}/projects/${encodeURIComponent(projectId)}`, { method: 'PUT', body: JSON.stringify({ project }) })
}
export function deleteRemoteProject(profileId: string, projectId: string): Promise<void> {
  return api(`/profiles/${encodeURIComponent(profileId)}/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
}
export function saveSessionAccess(value: InjectionView, detachProjectMounts?: InjectionView['mountSource']): Promise<InjectionView> {
  return api(`/injections/${encodeURIComponent(value.sessionId)}`, { method: 'PUT', body: JSON.stringify({ ...value, ...(detachProjectMounts ? { detachProjectMounts } : {}) }) })
}
export function loadActivity(sessionId: string, signal?: AbortSignal): Promise<ActivityView> { return api(`/activity?sessionId=${encodeURIComponent(sessionId)}`, signal ? { signal } : {}) }
export function activityEventStreamUrl(sessionId: string): string {
  return `${SSH_API}/activity/events?sessionId=${encodeURIComponent(sessionId)}`
}
export function loadSftpDirectory(sessionId: string, profileId: string, path?: string): Promise<SftpDirectoryView> {
  const query = new URLSearchParams({ sessionId, profileId })
  if (path !== undefined) query.set('path', path)
  return api(`/activity/files?${query.toString()}`)
}
export function loadSftpPathEntry(sessionId: string, profileId: string, path: string, signal?: AbortSignal): Promise<SftpEntryView> {
  return api(`/activity/stat?${new URLSearchParams({ sessionId, profileId, path })}`, { signal: signal ?? null })
}
export function loadLocalWorkspacePathEntry(sessionId: string, path: string, signal?: AbortSignal): Promise<SftpEntryView> {
  return api(`/activity/local-stat?${new URLSearchParams({ sessionId, path })}`, { signal: signal ?? null })
}
export function loadProfileSftpPathEntry(profileId: string, path: string, signal?: AbortSignal): Promise<SftpEntryView> {
  return api(`/profiles/${encodeURIComponent(profileId)}/sftp/stat?${new URLSearchParams({ path })}`, { signal: signal ?? null })
}
export function loadLocalWorkspaceDirectory(sessionId: string, path?: string): Promise<SftpDirectoryView> {
  const query = new URLSearchParams({ sessionId })
  if (path !== undefined) query.set('path', path)
  return api(`/activity/local-directory?${query.toString()}`)
}
export function loadLocalWorkspaceFilePreview(sessionId: string, path: string, signal?: AbortSignal): Promise<SftpFilePreviewView> {
  const query = new URLSearchParams({ sessionId, path })
  return api(`/activity/local-file?${query.toString()}`, { signal: signal ?? null })
}
export function deleteLocalWorkspaceEntries(sessionId: string, directory: string, paths: string[]): Promise<void> {
  return api('/activity/local-delete', { method: 'POST', body: JSON.stringify({ sessionId, directory, paths }) })
}
export function localWorkspaceFileUrl(sessionId: string, path: string, inline = false): string {
  const query = new URLSearchParams({ sessionId, path })
  if (inline) query.set('inline', '1')
  return `${SSH_API}/activity/local-download?${query.toString()}`
}
export function loadSftpFilePreview(sessionId: string, profileId: string, path: string, signal?: AbortSignal): Promise<SftpFilePreviewView> {
  const query = new URLSearchParams({ sessionId, profileId, path })
  return api(`/activity/file?${query.toString()}`, { signal: signal ?? null })
}
export function sftpFileUrl(sessionId: string, profileId: string, path: string, inline = false): string {
  const query = new URLSearchParams({ sessionId, profileId, path })
  if (inline) query.set('inline', '1')
  return `${SSH_API}/activity/download?${query.toString()}`
}
export function loadProfileSftpDirectory(profileId: string, path = '~'): Promise<SftpDirectoryView> {
  const query = new URLSearchParams({ path })
  return api(`/profiles/${encodeURIComponent(profileId)}/sftp/directory?${query.toString()}`)
}
export function loadProfileSftpFilePreview(profileId: string, path: string, signal?: AbortSignal): Promise<SftpFilePreviewView> {
  const query = new URLSearchParams({ path })
  return api(`/profiles/${encodeURIComponent(profileId)}/sftp/file?${query.toString()}`, { signal: signal ?? null })
}
export function profileSftpFileUrl(profileId: string, path: string, inline = false): string {
  const query = new URLSearchParams({ path })
  if (inline) query.set('inline', '1')
  return `${SSH_API}/profiles/${encodeURIComponent(profileId)}/sftp/download?${query.toString()}`
}
export async function uploadProfileSftpFile(profileId: string, directory: string, file: File, overwrite = false): Promise<{ path: string; name: string; size: number }> {
  const query = new URLSearchParams({ directory, name: file.name })
  if (overwrite) query.set('overwrite', '1')
  return uploadBrowserFile(`${SSH_API}/profiles/${encodeURIComponent(profileId)}/sftp/upload?${query.toString()}`, file)
}
export function uploadFileEndpointFile(endpointId: string, directory: string, file: File): Promise<{ path: string; name: string; size: number }> {
  const query = new URLSearchParams({ endpointId, directory, name: file.name })
  return uploadBrowserFile(`${SSH_API}/file-transfer/upload?${query.toString()}`, file)
}
function uploadBrowserFile(url: string, file: File): Promise<{ path: string; name: string; size: number }> {
  const id = createBrowserTransfer(file.name, 'upload', file.size)
  return new Promise((resolve, reject) => {
    const polling = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let unregister = (): void => {}
    function cleanup(): void { polling.abort(); clearTimeout(timer); unregister() }
    function failed(error: Error): void {
      if (settled) return
      settled = true
      cleanup()
      updateBrowserTransfer(id, error.name === 'AbortError' ? { state: 'cancelled' } : { state: 'failed', error: error.message })
      reject(error)
    }
    async function poll(): Promise<void> {
      try {
        const result = await api<{ bytes: number | null }>(`/upload-progress?id=${id}`, { signal: polling.signal })
        if (!polling.signal.aborted && typeof result.bytes === 'number') updateBrowserTransfer(id, { remoteBytes: result.bytes })
      } catch {}
      if (!polling.signal.aborted) timer = setTimeout(() => { void poll() }, 1500)
    }
    try {
      const xhr = new XMLHttpRequest()
      xhr.open('PUT', `${url}&transferId=${id}&concurrency=${readUploadConcurrency()}`)
      xhr.setRequestHeader('Accept', 'application/json')
      xhr.setRequestHeader('Content-Type', 'application/octet-stream')
      xhr.setRequestHeader('X-DSH-SSH-Request', '1')
      xhr.upload.onprogress = event => { if (!settled) updateBrowserTransfer(id, { transferredBytes: event.loaded }) }
      xhr.upload.onload = () => { if (!settled) updateBrowserTransfer(id, { state: 'waiting', transferredBytes: file.size }) }
      xhr.onerror = () => failed(new Error('上传连接失败'))
      xhr.onabort = () => failed(new DOMException('上传已取消', 'AbortError'))
      xhr.onload = () => {
        if (settled) return
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(xhr.responseText) as Record<string, unknown> } catch {}
        if (xhr.status < 200 || xhr.status >= 300) { failed(new ApiError(xhr.status, typeof body.error === 'string' ? body.error : `HTTP ${xhr.status}`, body)); return }
        if (typeof body.path !== 'string' || body.size !== file.size) { failed(new Error('上传回执大小不匹配')); return }
        settled = true; cleanup()
        updateBrowserTransfer(id, { state: 'completed', transferredBytes: file.size })
        resolve(body as { path: string; name: string; size: number })
      }
      unregister = registerBrowserTransferCancellation(id, () => {
        xhr.abort()
        failed(new DOMException('上传已取消', 'AbortError'))
      })
      updateBrowserTransfer(id, { state: 'transferring' })
      if (settled) return
      timer = setTimeout(() => { void poll() }, 1200)
      xhr.send(file)
    } catch (error) { failed(error instanceof Error ? error : new Error(String(error))) }
  })
}
export interface TerminalOutputDelta { data: string; cursor: number; truncated: boolean; closed: boolean }

export function sendActivityTerminalInput(sessionId: string, terminalId: string, text: string, sequence?: number): Promise<void> {
  return api(`/activity/terminals/${encodeURIComponent(terminalId)}/input`, { method: 'POST', body: JSON.stringify({ sessionId, text, sequence }) })
}
export function readActivityTerminalOutput(sessionId: string, terminalId: string, cursor: number): Promise<TerminalOutputDelta> {
  const query = new URLSearchParams({ sessionId, cursor: String(cursor) })
  return api(`/activity/terminals/${encodeURIComponent(terminalId)}/output?${query.toString()}`)
}
export function activityTerminalStreamUrl(sessionId: string, terminalId: string, cursor = 0): string {
  const query = new URLSearchParams({ sessionId, cursor: String(cursor) })
  return `${SSH_API}/activity/terminals/${encodeURIComponent(terminalId)}/stream?${query.toString()}`
}
export interface TemporaryTerminalView {
  id: string
  profileId: string
  username: string
  host: string
  port: number
}

export function createTemporaryTerminal(command: string, password: string, fingerprint: string | undefined, signal: AbortSignal): Promise<TemporaryTerminalView> {
  return api('/terminals/temporary', { method: 'POST', body: JSON.stringify({ command, password, fingerprint }), signal })
}
export function browserTerminalStreamUrl(terminalId: string, cursor = 0): string {
  const query = new URLSearchParams({ cursor: String(cursor) })
  return `${SSH_API}/terminals/${encodeURIComponent(terminalId)}/stream?${query.toString()}`
}
export function resizeActivityTerminal(sessionId: string, terminalId: string, cols: number, rows: number): Promise<void> {
  return api(`/activity/terminals/${encodeURIComponent(terminalId)}/resize`, { method: 'POST', body: JSON.stringify({ sessionId, cols, rows }) })
}
export function closeActivityTerminal(sessionId: string, terminalId: string): Promise<void> {
  const query = new URLSearchParams({ sessionId })
  return api(`/activity/terminals/${encodeURIComponent(terminalId)}?${query.toString()}`, { method: 'DELETE' })
}
export function updateActivityDirectory(sessionId: string, profileId: string, cwd: string): Promise<{ cwd: string }> {
  return api('/activity/directory', { method: 'PUT', body: JSON.stringify({ sessionId, profileId, cwd }) })
}

export function profileAddress(profile: Pick<ProfileView, 'username' | 'host' | 'port'>): string { return `${profile.username}@${profile.host}:${profile.port}` }
