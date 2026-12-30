import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { credentialKey, type CredentialProvider, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import {
  normalizeCredentialEntryDraft,
  normalizeFtpProfileDraft,
  normalizeProfileDraft,
  normalizeProxyEntryDraft,
  normalizeRemoteProjectDraft,
  normalizeForwardDraft,
  type CredentialEntry,
  type FtpProfile,
  type ProxyEntry,
  type RemoteProject,
  type SshProfile,
  type SshCredentialPayload,
  type SshState,
  type SavedCommand,
  type GroupProxy,
  type ForwardRule,
} from './domain.js'
import { SshCredentialVault } from './credentials.js'
import { GitHubDeviceAuthService, type GitHubDeviceFlowStart, type GitHubDeviceFlowStatus } from './github-device-auth.js'
import { createGitHubHttpTransport, type GitHubHttpTransport } from './github-http.js'
import { SshStore } from './store.js'
import { commandDraft } from './commands.js'
import { parseGroupProxy } from './group-proxy.js'
import { forwardHostEndpoint, forwardRoute, portableForward, restoreForwardPreferences } from './portable-forwards.js'

const MAIN_FILE = 'dsh-ssh.config.json'
const BACKUP_PREFIX = 'dsh-ssh.backup.'
const MAX_GIST_BYTES = 1_048_576
const AUTO_SYNC_DELAY_MS = 3_000
const AUTO_PULL_INTERVAL_MS = 5 * 60_000
const GIST_CREDENTIAL_SCOPE = 'dsh-ssh-gist-sync'
const COLLECTION_NAMES = ['profiles', 'ftpProfiles', 'remoteProjects', 'credentialEntries', 'proxyEntries', 'commands', 'groupProxies', 'forwardRules'] as const

export type GistSyncStrategy = 'smart' | 'local-first' | 'cloud-first'
type CollectionName = typeof COLLECTION_NAMES[number]
type PortableItem = SshProfile | FtpProfile | RemoteProject | CredentialEntry | ProxyEntry | SavedCommand | GroupProxy | ForwardRule
type SecretScope = 'ssh-profile' | 'ftp-profile' | 'vault-entry' | 'proxy-entry'

export interface GistSyncSettings {
  autoSync: boolean
  strategy: GistSyncStrategy
  backupRetention: number
  gistId?: string
  oauthClientId?: string
}

export interface GistSyncView extends GistSyncSettings {
  tokenConfigured: boolean
  encryptionConfigured: boolean
  running: boolean
  lastSyncAt?: number
  lastResult?: 'uploaded' | 'downloaded' | 'merged' | 'unchanged'
  lastError?: string
  lastErrorAt?: number
  authPaused?: boolean
  gistUrl?: string
  githubLogin?: string
  cloudVersion?: string
  oauthAvailable: boolean
}

export interface PortableSshSnapshot {
  schemaVersion: 1
  exportedAt: number
  sourceDeviceId: string
  collections: {
    profiles: SshProfile[]
    ftpProfiles: FtpProfile[]
    remoteProjects: RemoteProject[]
    credentialEntries: CredentialEntry[]
    proxyEntries: ProxyEntry[]
    commands?: SavedCommand[]
    groupProxies?: GroupProxy[]
    forwardRules?: ForwardRule[]
  }
  tombstones: Record<CollectionName, Record<string, number>>
  secrets: EncryptedSecretRecord[]
}

export interface EncryptedSecretRecord {
  scope: SecretScope
  id: string
  updatedAt: number
  contentHash: string
  salt: string
  iv: string
  authTag: string
  ciphertext: string
}

interface SyncMetadata {
  schemaVersion: 1
  deviceId: string
  settings: GistSyncSettings
  tombstones: PortableSshSnapshot['tombstones']
  lastSyncedDigest?: string
  lastSyncAt?: number
  lastResult?: GistSyncView['lastResult']
  lastError?: string
  lastErrorAt?: number
  authPaused?: boolean
  githubLogin?: string
  lastCloudVersion?: string
}

interface GistFile { filename: string; content?: string; raw_url?: string; truncated?: boolean }
interface GistDocument { id: string; html_url: string; public: false; version?: string; files: Record<string, GistFile> }

export class GitHubApiError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super(`GitHub Gist 请求失败：${detail}`)
    this.name = 'GitHubApiError'
  }
}

export class GistTokenVault {
  constructor(private readonly provider: CredentialProvider) {}

  async configured(): Promise<{ token: boolean; encryption: boolean }> {
    const record = await this.readRecord()
    return { token: record.token !== undefined, encryption: record.encryptionPassphrase !== undefined }
  }

  async readToken(): Promise<string | undefined> { return (await this.readRecord()).token }
  async readEncryptionPassphrase(): Promise<string | undefined> { return (await this.readRecord()).encryptionPassphrase }

  private async readRecord(): Promise<{ token?: string; encryptionPassphrase?: string }> {
    const record = await this.provider.readRecord(credentialKey(GIST_CREDENTIAL_SCOPE, 'default'))
    if (record === undefined) return {}
    if (record.kind !== 'grant') throw new Error('Gist 同步凭据格式无效')
    return parseGistCredentialPayload(record.payload)
  }

  async write(value: { token?: string; encryptionPassphrase?: string }): Promise<void> {
    await this.provider.modifyRecord(credentialKey(GIST_CREDENTIAL_SCOPE, 'default'), async current => {
      if (current !== undefined && current.kind !== 'grant') throw new Error('Gist 同步凭据格式无效')
      const previous = current === undefined ? {} : parseGistCredentialPayload(current.payload)
      const payload = {
        ...previous,
        ...(value.token === undefined ? {} : { token: normalizeToken(value.token) }),
        ...(value.encryptionPassphrase === undefined ? {} : { encryptionPassphrase: normalizeEncryptionPassphrase(value.encryptionPassphrase) }),
      }
      return { kind: 'grant', payload } satisfies GrantRecord
    })
  }

  async delete(): Promise<void> {
    await this.provider.deleteRecord(credentialKey(GIST_CREDENTIAL_SCOPE, 'default'))
  }

  async clearToken(): Promise<void> {
    const key = credentialKey(GIST_CREDENTIAL_SCOPE, 'default')
    const current = await this.provider.readRecord(key)
    if (current === undefined) return
    if (current.kind !== 'grant') throw new Error('Gist 同步凭据格式无效')
    const previous = parseGistCredentialPayload(current.payload)
    if (previous.encryptionPassphrase === undefined) {
      await this.provider.deleteRecord(key)
      return
    }
    await this.provider.modifyRecord(key, async () => ({
      kind: 'grant', payload: { encryptionPassphrase: previous.encryptionPassphrase },
    }))
  }
}

export class GitHubGistClient {
  constructor(private readonly token: string, private readonly request: typeof fetch = fetch) {}

  async identify(): Promise<{ login: string }> {
    const value = await this.json('https://api.github.com/user') as Record<string, unknown>
    if (typeof value.login !== 'string') throw new Error('GitHub 未返回有效账号')
    return { login: value.login }
  }

  async get(id: string): Promise<GistDocument> {
    return parseGist(await this.json(`https://api.github.com/gists/${normalizeGistId(id)}`))
  }

  async create(content: string): Promise<GistDocument> {
    return parseGist(await this.json('https://api.github.com/gists', {
      method: 'POST',
      body: JSON.stringify({ description: 'DSH SSH portable configuration', public: false, files: { [MAIN_FILE]: { content } } }),
    }))
  }

  async update(id: string, files: Record<string, { content: string } | null>): Promise<GistDocument> {
    return parseGist(await this.json(`https://api.github.com/gists/${normalizeGistId(id)}`, {
      method: 'PATCH', body: JSON.stringify({ files }),
    }))
  }

  async content(gist: GistDocument, filename = MAIN_FILE): Promise<string | undefined> {
    const file = gist.files[filename]
    if (file === undefined) return undefined
    if (file.truncated !== true && typeof file.content === 'string') return boundedContent(file.content)
    if (typeof file.raw_url !== 'string' || !file.raw_url.startsWith('https://gist.githubusercontent.com/')) {
      throw new Error(`Gist 文件 ${filename} 缺少可信下载地址`)
    }
    const response = await this.request(file.raw_url, { headers: this.headers(), signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`读取 Gist 文件失败（HTTP ${response.status}）`)
    return boundedContent(await response.text())
  }

  private async json(url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.request(url, {
      ...init,
      headers: { ...this.headers(), ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
      signal: AbortSignal.timeout(15_000),
    })
    const value = await response.json().catch(() => undefined) as unknown
    if (!response.ok) {
      const detail = typeof value === 'object' && value !== null && typeof (value as { message?: unknown }).message === 'string'
        ? (value as { message: string }).message
        : `HTTP ${response.status}`
      throw new GitHubApiError(response.status, detail)
    }
    return value
  }

  private headers(): Record<string, string> {
    return {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.token}`,
      'user-agent': 'dsh-ssh-gist-sync',
      'x-github-api-version': '2022-11-28',
    }
  }
}

export class GistSyncService {
  /** Installed by the runtime to stop changed routes without racing a local Start click. */
  forwardUpdateGuard: ((ids: string[], apply: () => Promise<void>) => Promise<void>) | undefined
  private metadata: SyncMetadata
  private persistQueue: Promise<void> = Promise.resolve()
  private syncQueue: Promise<unknown> = Promise.resolve()
  private unsubscribe: (() => void) | undefined
  private autoTimer: NodeJS.Timeout | undefined
  private pullTimer: NodeJS.Timeout | undefined
  private applying = false
  private running = false
  private authGeneration = 0
  private readonly oauth: GitHubDeviceAuthService

  private constructor(
    private readonly store: SshStore,
    private readonly credentials: SshCredentialVault,
    private readonly vault: GistTokenVault,
    private readonly metadataPath: string,
    metadata: SyncMetadata,
    private readonly clientFactory: (token: string) => GitHubGistClient,
    private readonly githubHttp: GitHubHttpTransport,
  ) {
    this.metadata = metadata
    this.oauth = new GitHubDeviceAuthService(
      () => this.metadata.settings.oauthClientId,
      async token => {
        const identity = await this.clientFactory(token).identify()
        this.authGeneration++
        await this.vault.write({ token })
        this.metadata.githubLogin = identity.login
        delete this.metadata.lastError
        delete this.metadata.lastErrorAt
        delete this.metadata.authPaused
        await this.persist()
        return identity
      },
      githubHttp.request,
    )
  }

  static async open(
    store: SshStore,
    credentials: SshCredentialVault,
    vault: GistTokenVault,
    metadataPath: string,
    clientFactory?: (token: string) => GitHubGistClient,
  ): Promise<GistSyncService> {
    const metadata = await readMetadata(metadataPath)
    const githubHttp = createGitHubHttpTransport(() => store.settings().githubProxy)
    const factory = clientFactory ?? (token => new GitHubGistClient(token, githubHttp.request))
    const service = new GistSyncService(store, credentials, vault, metadataPath, metadata, factory, githubHttp)
    service.unsubscribe = store.subscribe((previous, next) => { service.onStoreChanged(previous, next) })
    service.configureAutomaticSync()
    if (metadata.settings.autoSync) service.scheduleAutoSync(1_500)
    return service
  }

  async close(): Promise<void> {
    this.oauth.close()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    if (this.autoTimer !== undefined) clearTimeout(this.autoTimer)
    if (this.pullTimer !== undefined) clearInterval(this.pullTimer)
    await this.persistQueue
    await this.syncQueue.catch(() => {})
    await this.githubHttp.close()
  }

  async testNetwork(): Promise<{ route: 'direct' | 'proxy' }> {
    const response = await this.githubHttp.request('https://api.github.com/meta', {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-ssh-github-network-test' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`GitHub 网络测试失败（HTTP ${response.status}）`)
    await response.body?.cancel()
    return { route: this.githubHttp.route() }
  }

  async view(): Promise<GistSyncView> {
    const settings = this.metadata.settings
    const configured = await this.vault.configured()
    return {
      ...settings,
      tokenConfigured: configured.token,
      encryptionConfigured: configured.encryption,
      running: this.running,
      ...(this.metadata.lastSyncAt === undefined ? {} : { lastSyncAt: this.metadata.lastSyncAt }),
      ...(this.metadata.lastResult === undefined ? {} : { lastResult: this.metadata.lastResult }),
      ...(this.metadata.lastError === undefined ? {} : { lastError: this.metadata.lastError }),
      ...(this.metadata.lastErrorAt === undefined ? {} : { lastErrorAt: this.metadata.lastErrorAt }),
      authPaused: this.metadata.authPaused === true,
      ...(settings.gistId === undefined ? {} : { gistUrl: `https://gist.github.com/${settings.gistId}` }),
      ...(this.metadata.githubLogin === undefined ? {} : { githubLogin: this.metadata.githubLogin }),
      ...(this.metadata.lastCloudVersion === undefined ? {} : { cloudVersion: this.metadata.lastCloudVersion }),
      oauthAvailable: settings.oauthClientId !== undefined,
    }
  }

  async configure(value: unknown): Promise<GistSyncView> {
    const input = asRecord(value, 'Gist 同步设置')
    const previousGistId = this.metadata.settings.gistId
    const settings = normalizeSettings(input.settings ?? input)
    const credentialUpdate: { token?: string; encryptionPassphrase?: string } = {}
    if (typeof input.token === 'string' && input.token.trim().length > 0) credentialUpdate.token = input.token
    if (typeof input.encryptionPassphrase === 'string' && input.encryptionPassphrase.length > 0) credentialUpdate.encryptionPassphrase = input.encryptionPassphrase
    if (Object.keys(credentialUpdate).length > 0) {
      if (credentialUpdate.token !== undefined) this.authGeneration++
      await this.vault.write(credentialUpdate)
      if (credentialUpdate.token !== undefined) {
        delete this.metadata.githubLogin
        this.clearAuthFailure()
      }
    }
    if (input.clearToken === true) {
      this.authGeneration++
      await this.vault.clearToken()
      delete this.metadata.githubLogin
      this.clearAuthFailure()
    }
    this.metadata.settings = settings
    if (previousGistId !== settings.gistId) delete this.metadata.lastSyncedDigest
    await this.persist()
    this.configureAutomaticSync()
    if (settings.autoSync) this.scheduleAutoSync(500)
    return this.view()
  }

  async testConnection(accountOnly = false): Promise<{ login: string; gistId?: string }> {
    const generation = this.authGeneration
    try {
      const client = await this.client()
      const identity = await client.identify()
      const gistId = accountOnly ? undefined : this.metadata.settings.gistId
      if (gistId !== undefined) {
        const gist = await client.get(gistId)
        if (gist.version !== undefined) this.metadata.lastCloudVersion = gist.version
        const content = await client.content(gist)
        if (content !== undefined) {
          const snapshot = parsePortableSnapshot(content)
          await decryptSecretRecords(snapshot.secrets, await this.encryptionPassphrase())
        }
      }
      if (generation === this.authGeneration) {
        this.metadata.githubLogin = identity.login
        this.clearAuthFailure()
      }
      await this.persist()
      return { login: identity.login, ...(gistId === undefined ? {} : { gistId }) }
    } catch (error) {
      throw await this.recordFailure(error, generation)
    }
  }

  startOAuth(): Promise<GitHubDeviceFlowStart> { return this.oauth.start() }

  pollOAuth(id: string): Promise<GitHubDeviceFlowStatus> { return this.oauth.poll(id) }

  async disconnectGitHub(): Promise<GistSyncView> {
    this.authGeneration++
    await this.vault.clearToken()
    delete this.metadata.githubLogin
    this.clearAuthFailure()
    await this.persist()
    return this.view()
  }

  /** Serialize file transfers with cloud sync so a download cannot replace a fresh import. */
  withConfigurationTransfer<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.syncQueue.catch(() => undefined).then(operation)
    this.syncQueue = pending
    return pending
  }

  sync(automatic = false): Promise<GistSyncView> {
    const operation = this.syncQueue.catch(() => undefined as never).then(() => automatic && this.metadata.authPaused ? this.view() : this.performSync())
    this.syncQueue = operation
    return operation
  }

  private async performSync(): Promise<GistSyncView> {
    const generation = this.authGeneration
    this.running = true
    try {
      await this.persistQueue
      const client = await this.client()
      const passphrase = await this.encryptionPassphrase()
      const local = await createEncryptedPortableSnapshot(this.store.snapshot(), this.metadata.deviceId, this.metadata.tombstones, this.credentials, passphrase)
      const localDigest = snapshotDigest(local)
      const gistId = this.metadata.settings.gistId
      if (gistId === undefined) {
        const created = await client.create(serializeSnapshot(local))
        this.metadata.settings = { ...this.metadata.settings, gistId: created.id }
        this.complete(local, localDigest, 'uploaded', created.version, generation)
        await this.persist()
        return this.view()
      }

      let gist = await client.get(gistId)
      const content = await client.content(gist)
      if (content === undefined) {
        gist = await client.update(gistId, { [MAIN_FILE]: { content: serializeSnapshot(local) } })
        this.complete(local, localDigest, 'uploaded', gist.version, generation)
        await this.persist()
        return this.view()
      }

      const remote = parsePortableSnapshot(content)
      const missingCollections = (['commands', 'groupProxies', 'forwardRules'] as const).filter(name => remote.collections[name] === undefined)
      const legacyRemote = missingCollections.length ? structuredClone(remote) : undefined
      for (const name of missingCollections) {
        // Missing means an old client/backup, not an explicit deletion.
        ;(remote.collections[name] as PortableItem[]) = structuredClone(local.collections[name] ?? [])
        remote.tombstones[name] = { ...local.tombstones[name] }
      }
      if (missingCollections.includes('forwardRules')) {
        const hosts = new Set(remote.collections.profiles.map(profile => profile.id))
        remote.collections.forwardRules = remote.collections.forwardRules?.filter(rule => hosts.has(rule.profileId)) ?? []
      }
      assertPortableReferences(remote.collections)
      const remoteDigest = snapshotDigest(remote)
      const isFreshEmptyDevice = this.metadata.lastSyncedDigest === undefined
        && !snapshotHasPortableData(local)
        && snapshotHasPortableData(remote)
      const decision = isFreshEmptyDevice
        ? 'remote'
        : resolveSyncDecision(localDigest, remoteDigest, this.metadata.lastSyncedDigest, this.metadata.settings.strategy)
      if (decision === 'unchanged') {
        if (legacyRemote) gist = await this.writeMain(client, gist, remote, legacyRemote)
        this.complete(remote, remoteDigest, 'unchanged', gist.version, generation)
      } else if (decision === 'remote') {
        if (localDigest !== remoteDigest) gist = await this.writeBackup(client, gist, local)
        if (legacyRemote) gist = await this.writeMain(client, gist, remote, legacyRemote)
        await this.apply(remote, passphrase)
        this.complete(remote, remoteDigest, 'downloaded', gist.version, generation)
      } else {
        const result = decision === 'merge' ? mergePortableSnapshots(local, remote, this.metadata.deviceId) : local
        const resultDigest = snapshotDigest(result)
        if (legacyRemote || remoteDigest !== resultDigest) {
          gist = await this.writeMain(client, gist, result, legacyRemote ?? remote)
        }
        if (localDigest !== resultDigest) await this.apply(result, passphrase)
        this.complete(result, resultDigest, decision === 'merge' ? 'merged' : 'uploaded', gist.version, generation)
      }
      await this.persist()
      return this.view()
    } catch (error) {
      throw await this.recordFailure(error, generation)
    } finally {
      this.running = false
    }
  }

  private async client(): Promise<GitHubGistClient> {
    const token = await this.vault.readToken()
    if (token === undefined) throw new Error('GitHub 未连接，请先重新授权或保存有效 Token')
    return this.clientFactory(token)
  }

  private async recordFailure(error: unknown, generation: number): Promise<Error> {
    let failure = error instanceof Error ? error : new Error(String(error))
    if (generation !== this.authGeneration) return failure
    const token = await this.vault.readToken()
    if (generation !== this.authGeneration) return failure
    // Preserve the original diagnosis when a subsequent manual attempt has no token.
    if (token === undefined && this.metadata.lastError !== undefined) return new Error(this.metadata.lastError)
    if (error instanceof GitHubApiError && error.status === 401 && token !== undefined) {
      let paused = false
      try {
        await this.clientFactory(token).identify()
        failure = new Error('GitHub 请求返回 HTTP 401，但账号授权复核有效；凭据已保留，请重试', { cause: error })
      } catch (verificationError) {
        paused = verificationError instanceof GitHubApiError && verificationError.status === 401
        failure = new Error(paused
          ? 'GitHub 授权复核返回 HTTP 401，自动同步已暂停；凭据已保留，请测试连接或重新连接 GitHub'
          : `GitHub 请求返回 HTTP 401，授权复核未完成；凭据已保留，请重试。${verificationError instanceof Error ? verificationError.message : '复核请求失败'}`, { cause: error })
      }
      if (generation !== this.authGeneration) return failure
      this.metadata.authPaused = paused
    }
    this.metadata.lastError = failure.message
    this.metadata.lastErrorAt = Date.now()
    await this.persist().catch(() => {})
    return failure
  }

  private clearAuthFailure(): void {
    delete this.metadata.lastError
    delete this.metadata.lastErrorAt
    delete this.metadata.authPaused
  }

  private async encryptionPassphrase(): Promise<string> {
    const passphrase = await this.vault.readEncryptionPassphrase()
    if (passphrase === undefined) throw new Error('请先在设置中保存同步加密密码')
    return passphrase
  }

  private async writeMain(client: GitHubGistClient, gist: GistDocument, result: PortableSshSnapshot, previousRemote: PortableSshSnapshot): Promise<GistDocument> {
    const files: Record<string, { content: string } | null> = { [MAIN_FILE]: { content: serializeSnapshot(result) } }
    this.addBackupFiles(files, gist, previousRemote)
    return client.update(gist.id, files)
  }

  private async writeBackup(client: GitHubGistClient, gist: GistDocument, snapshot: PortableSshSnapshot): Promise<GistDocument> {
    const files: Record<string, { content: string } | null> = {}
    this.addBackupFiles(files, gist, snapshot)
    return Object.keys(files).length === 0 ? gist : client.update(gist.id, files)
  }

  private addBackupFiles(files: Record<string, { content: string } | null>, gist: GistDocument, snapshot: PortableSshSnapshot): void {
    const retention = this.metadata.settings.backupRetention
    const existing = Object.keys(gist.files).filter(name => name.startsWith(BACKUP_PREFIX)).sort().reverse()
    if (retention > 0) {
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
      const filename = `${BACKUP_PREFIX}${stamp}.${this.metadata.deviceId.slice(0, 8)}.${randomBytes(3).toString('hex')}.json`
      files[filename] = { content: serializeSnapshot(snapshot) }
      for (const stale of existing.slice(Math.max(0, retention - 1))) files[stale] = null
    } else {
      for (const stale of existing) files[stale] = null
    }
  }

  private async apply(snapshot: PortableSshSnapshot, passphrase: string): Promise<void> {
    const secrets = await decryptSecretRecords(snapshot.secrets, passphrase)
    const previous = this.store.snapshot()
    const oldHosts = new Map(previous.profiles.map(host => [host.id, host]))
    const newHosts = new Map(snapshot.collections.profiles.map(host => [host.id, host]))
    const hostChanged = (id: string): boolean => forwardHostEndpoint(oldHosts.get(id)) !== forwardHostEndpoint(newHosts.get(id))
    const forwards = restoreForwardPreferences(snapshot.collections.forwardRules ?? previous.forwardRules.filter(rule => newHosts.has(rule.profileId)), previous.forwardRules)
      .map(rule => hostChanged(rule.profileId) ? { ...rule, autoStart: false } : rule)
    const next = new Map(forwards.map(rule => [rule.id, rule]))
    const oldIds = new Set(previous.forwardRules.map(rule => rule.id))
    const changed = [...previous.forwardRules.filter(rule => !next.has(rule.id) || hostChanged(rule.profileId) || forwardRoute(rule) !== forwardRoute(next.get(rule.id)!)).map(rule => rule.id),
      ...forwards.filter(rule => !oldIds.has(rule.id)).map(rule => rule.id)]
    this.applying = true
    try {
      const apply = async (): Promise<void> => {
        await this.store.update(state => {
          state.profiles = structuredClone(snapshot.collections.profiles)
          state.ftpProfiles = structuredClone(snapshot.collections.ftpProfiles)
          state.remoteProjects = structuredClone(snapshot.collections.remoteProjects)
          state.credentialEntries = structuredClone(snapshot.collections.credentialEntries)
          state.proxyEntries = structuredClone(snapshot.collections.proxyEntries)
          if (snapshot.collections.commands !== undefined) state.commands = structuredClone(snapshot.collections.commands)
          if (snapshot.collections.groupProxies !== undefined) state.groupProxies = structuredClone(snapshot.collections.groupProxies)
          state.forwardRules = forwards
        })
        await this.replaceSecrets(previous, snapshot, secrets)
      }
      if (this.forwardUpdateGuard && changed.length) await this.forwardUpdateGuard(changed, apply)
      else await apply()
    } finally {
      this.applying = false
      // Credential replacement may finish after a UI reader sees the durable collections.
      this.store.markWorkspaceChanged()
    }
  }

  private async replaceSecrets(previous: SshState, snapshot: PortableSshSnapshot, secrets: Map<string, SshCredentialPayload>): Promise<void> {
    for (const id of uniqueIds(previous.profiles, snapshot.collections.profiles)) {
      const profile = snapshot.collections.profiles.find(item => item.id === id)
      const value = profile && profileSecrets(profile, secrets.get(secretKey('ssh-profile', id)))
      if (value === undefined) await this.credentials.delete(id)
      else await this.credentials.replace(id, value)
    }
    for (const id of uniqueIds(previous.ftpProfiles, snapshot.collections.ftpProfiles)) {
      const profile = snapshot.collections.ftpProfiles.find(item => item.id === id)
      const value = profile?.credentialId === undefined ? secrets.get(secretKey('ftp-profile', id)) : undefined
      if (value === undefined) await this.credentials.deleteFtp(id)
      else await this.credentials.replaceFtp(id, value)
    }
    for (const id of uniqueIds(previous.credentialEntries, snapshot.collections.credentialEntries)) {
      const value = secrets.get(secretKey('vault-entry', id))
      if (value === undefined) await this.credentials.deleteEntry(id)
      else await this.credentials.replaceEntry(id, value)
    }
    for (const id of uniqueIds(previous.proxyEntries, snapshot.collections.proxyEntries)) {
      const value = secrets.get(secretKey('proxy-entry', id))
      if (value === undefined) await this.credentials.deleteProxyEntry(id)
      else await this.credentials.replaceProxyEntry(id, value)
    }
  }

  private complete(snapshot: PortableSshSnapshot, digest: string, result: NonNullable<GistSyncView['lastResult']>, cloudVersion: string | undefined, generation: number): void {
    this.metadata.tombstones = structuredClone(snapshot.tombstones)
    this.metadata.lastSyncedDigest = digest
    this.metadata.lastSyncAt = Date.now()
    this.metadata.lastResult = result
    if (cloudVersion !== undefined) this.metadata.lastCloudVersion = cloudVersion
    if (generation === this.authGeneration) this.clearAuthFailure()
  }

  private onStoreChanged(previous: SshState, next: SshState): void {
    if (this.applying) return
    let changed = false
    const now = Date.now()
    for (const name of COLLECTION_NAMES) {
      const previousIds = new Set((previous[name] ?? []).map(item => item.id))
      const nextIds = new Set((next[name] ?? []).map(item => item.id))
      for (const id of previousIds) if (!nextIds.has(id)) {
        this.metadata.tombstones[name][id] = now
        changed = true
      }
      if (!changed && snapshotCollectionDigest(name === 'forwardRules' ? previous.forwardRules.map(portableForward) : previous[name] ?? []) !== snapshotCollectionDigest(name === 'forwardRules' ? next.forwardRules.map(portableForward) : next[name] ?? [])) changed = true
    }
    if (!changed) return
    void this.persist()
    if (this.metadata.settings.autoSync) this.scheduleAutoSync()
  }

  private scheduleAutoSync(delay = AUTO_SYNC_DELAY_MS): void {
    if (!this.metadata.settings.autoSync) return
    if (this.autoTimer !== undefined) clearTimeout(this.autoTimer)
    this.autoTimer = setTimeout(() => {
      this.autoTimer = undefined
      void this.runAutomaticSync().catch(() => {})
    }, delay)
    this.autoTimer.unref?.()
  }

  private configureAutomaticSync(): void {
    if (this.pullTimer !== undefined) clearInterval(this.pullTimer)
    this.pullTimer = undefined
    if (!this.metadata.settings.autoSync) return
    this.pullTimer = setInterval(() => { void this.runAutomaticSync().catch(() => {}) }, AUTO_PULL_INTERVAL_MS)
    this.pullTimer.unref?.()
  }

  private async runAutomaticSync(): Promise<void> {
    if (this.metadata.authPaused) return
    const configured = await this.vault.configured()
    if (!configured.token || !configured.encryption) return
    await this.sync(true)
  }

  private persist(): Promise<void> {
    const value = structuredClone(this.metadata)
    const operation = this.persistQueue.then(() => writeMetadata(this.metadataPath, value))
    this.persistQueue = operation.catch(() => {})
    return operation
  }
}

export function createPortableSnapshot(
  state: SshState,
  deviceId: string,
  tombstones: PortableSshSnapshot['tombstones'] = emptyTombstones(),
  exportedAt = Date.now(),
): PortableSshSnapshot {
  return {
    schemaVersion: 1,
    exportedAt,
    sourceDeviceId: deviceId,
    collections: {
      profiles: sortItems(state.profiles),
      ftpProfiles: sortItems(state.ftpProfiles),
      remoteProjects: sortItems(state.remoteProjects),
      credentialEntries: sortItems(state.credentialEntries),
      proxyEntries: sortItems(state.proxyEntries),
      commands: sortItems(state.commands ?? []),
      groupProxies: sortItems(state.groupProxies ?? []),
      forwardRules: sortItems(state.forwardRules.map(portableForward)),
    },
    tombstones: cloneTombstones(tombstones),
    secrets: [],
  }
}

function hasInlineProxy(profile: SshProfile): boolean {
  return profile.proxy.type === 'http' || profile.proxy.type === 'socks5'
}

function profileSecrets(profile: SshProfile, secrets?: SshCredentialPayload): SshCredentialPayload | undefined {
  if (!profile.credentialId) return secrets
  return hasInlineProxy(profile) && secrets?.proxyPassword ? { proxyPassword: secrets.proxyPassword } : undefined
}

export async function createEncryptedPortableSnapshot(
  state: SshState,
  deviceId: string,
  tombstones: PortableSshSnapshot['tombstones'],
  credentials: SshCredentialVault,
  passphrase: string,
  exportedAt = Date.now(),
): Promise<PortableSshSnapshot> {
  const snapshot = createPortableSnapshot(state, deviceId, tombstones, exportedAt)
  const records: Array<{ scope: SecretScope; id: string; updatedAt: number; value: SshCredentialPayload }> = []
  for (const profile of state.profiles) if (!profile.credentialId || hasInlineProxy(profile)) {
    const value = profileSecrets(profile, await credentials.read(profile.id))
    if (value) records.push({ scope: 'ssh-profile', id: profile.id, updatedAt: profile.updatedAt, value })
  }
  for (const profile of state.ftpProfiles) if (profile.credentialId === undefined) {
    records.push({ scope: 'ftp-profile', id: profile.id, updatedAt: profile.updatedAt, value: await credentials.readFtp(profile.id) })
  }
  for (const entry of state.credentialEntries) records.push({ scope: 'vault-entry', id: entry.id, updatedAt: entry.updatedAt, value: await credentials.readEntry(entry.id) })
  for (const entry of state.proxyEntries) records.push({ scope: 'proxy-entry', id: entry.id, updatedAt: entry.updatedAt, value: await credentials.readProxyEntry(entry.id) })
  const salt = randomBytes(16)
  const key = await deriveEncryptionKey(passphrase, salt)
  snapshot.secrets = (await Promise.all(records.filter(item => Object.keys(item.value).length > 0).map(item => encryptSecretRecord(item, salt, key))))
    .sort((left, right) => secretKey(left.scope, left.id).localeCompare(secretKey(right.scope, right.id)))
  return snapshot
}

export function parsePortableSnapshot(content: string): PortableSshSnapshot {
  const value = JSON.parse(boundedContent(content)) as unknown
  const input = asRecord(value, 'Gist 配置')
  if (input.schemaVersion !== 1) throw new Error(`不支持的 Gist 配置版本：${String(input.schemaVersion)}`)
  const collections = asRecord(input.collections, 'Gist 配置集合')
  const result: PortableSshSnapshot = {
    schemaVersion: 1,
    exportedAt: timestamp(input.exportedAt, 'exportedAt'),
    sourceDeviceId: text(input.sourceDeviceId, 'sourceDeviceId', 8, 100),
    collections: {
      profiles: array(collections.profiles, 'profiles').map(parseProfile),
      ftpProfiles: array(collections.ftpProfiles, 'ftpProfiles').map(parseFtpProfile),
      remoteProjects: array(collections.remoteProjects, 'remoteProjects').map(parseRemoteProject),
      credentialEntries: array(collections.credentialEntries, 'credentialEntries').map(parseCredentialEntry),
      proxyEntries: array(collections.proxyEntries, 'proxyEntries').map(parseProxyEntry),
      ...(collections.commands === undefined ? {} : { commands: array(collections.commands, 'commands').map(parseSavedCommand) }),
      ...(collections.groupProxies === undefined ? {} : { groupProxies: array(collections.groupProxies, 'groupProxies').map(parseGroupProxy) }),
      ...(collections.forwardRules === undefined ? {} : { forwardRules: array(collections.forwardRules, 'forwardRules').map(parseForwardRule) }),
    },
    tombstones: parseTombstones(input.tombstones),
    secrets: input.secrets === undefined ? [] : array(input.secrets, 'secrets').map(parseEncryptedSecretRecord).sort((a, b) => secretKey(a.scope, a.id).localeCompare(secretKey(b.scope, b.id))),
  }
  assertUniqueIds(result)
  assertPortableReferences(result.collections)
  return result
}

export function mergePortableSnapshots(local: PortableSshSnapshot, remote: PortableSshSnapshot, deviceId: string, now = Date.now()): PortableSshSnapshot {
  const tombstones = emptyTombstones()
  const collections = {} as PortableSshSnapshot['collections']
  for (const name of COLLECTION_NAMES) {
    const localItems = new Map((local.collections[name] ?? []).map(item => [item.id, item] as const))
    const remoteItems = new Map((remote.collections[name] ?? []).map(item => [item.id, item] as const))
    const deleted = { ...local.tombstones[name] }
    for (const [id, deletedAt] of Object.entries(remote.tombstones[name] ?? {})) deleted[id] = Math.max(deleted[id] ?? 0, deletedAt)
    tombstones[name] = deleted
    const ids = new Set([...localItems.keys(), ...remoteItems.keys(), ...Object.keys(deleted)])
    const merged: PortableItem[] = []
    for (const id of ids) {
      const left = localItems.get(id)
      const right = remoteItems.get(id)
      const selected = selectNewest(left, right)
      if (selected !== undefined && selected.updatedAt > (deleted[id] ?? 0)) merged.push(structuredClone(selected))
    }
    ;(collections[name] as PortableItem[]) = sortItems(merged)
  }
  const result: PortableSshSnapshot = { schemaVersion: 1, exportedAt: now, sourceDeviceId: deviceId, collections, tombstones, secrets: [] }
  if ((collections.commands?.length ?? 0) > 500) throw new Error('合并后常用命令超过 500 条，请先整理后重试')
  result.secrets = mergeSecretRecords(local.secrets, remote.secrets, result)
  repairReferences(result, now)
  assertPortableReferences(result.collections)
  result.secrets = result.secrets.filter(record => secretOwnerExists(record, result.collections))
  return result
}

export function snapshotDigest(snapshot: PortableSshSnapshot): string {
  const secrets = snapshot.secrets.map(record => ({ scope: record.scope, id: record.id, updatedAt: record.updatedAt, contentHash: record.contentHash }))
  return createHash('sha256').update(stableJson({ collections: snapshot.collections, tombstones: snapshot.tombstones, secrets })).digest('hex')
}

export function resolveSyncDecision(
  localDigest: string,
  remoteDigest: string,
  baseDigest: string | undefined,
  strategy: GistSyncStrategy,
): 'local' | 'remote' | 'merge' | 'unchanged' {
  if (localDigest === remoteDigest) return 'unchanged'
  if (baseDigest !== undefined) {
    const localChanged = localDigest !== baseDigest
    const remoteChanged = remoteDigest !== baseDigest
    if (localChanged && !remoteChanged) return 'local'
    if (!localChanged && remoteChanged) return 'remote'
  }
  return strategy === 'local-first' ? 'local' : strategy === 'cloud-first' ? 'remote' : 'merge'
}

function normalizeSettings(value: unknown): GistSyncSettings {
  const input = asRecord(value, 'Gist 同步设置')
  const strategy = input.strategy
  if (strategy !== 'smart' && strategy !== 'local-first' && strategy !== 'cloud-first') throw new Error('同步策略无效')
  const backupRetention = input.backupRetention
  if (!Number.isSafeInteger(backupRetention) || (backupRetention as number) < 0 || (backupRetention as number) > 50) {
    throw new Error('备份保留数量必须是 0 到 50')
  }
  const gistId = input.gistId === undefined || input.gistId === null || input.gistId === '' ? undefined : normalizeGistId(input.gistId)
  const oauthClientId = input.oauthClientId === undefined || input.oauthClientId === null || input.oauthClientId === '' ? undefined : normalizeOAuthClientId(input.oauthClientId)
  return {
    autoSync: input.autoSync === true, strategy, backupRetention: backupRetention as number,
    ...(gistId === undefined ? {} : { gistId }),
    ...(oauthClientId === undefined ? {} : { oauthClientId }),
  }
}

function defaultSettings(): GistSyncSettings { return { autoSync: false, strategy: 'smart', backupRetention: 5 } }
function emptyTombstones(): PortableSshSnapshot['tombstones'] {
  return { profiles: {}, ftpProfiles: {}, remoteProjects: {}, credentialEntries: {}, proxyEntries: {}, commands: {}, groupProxies: {}, forwardRules: {} }
}
function cloneTombstones(value: PortableSshSnapshot['tombstones']): PortableSshSnapshot['tombstones'] {
  return Object.fromEntries(COLLECTION_NAMES.map(name => [name, { ...value[name] }])) as PortableSshSnapshot['tombstones']
}

async function readMetadata(path: string): Promise<SyncMetadata> {
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultMetadata()
    throw error
  }
  try {
    const input = asRecord(JSON.parse(content) as unknown, 'Gist 同步状态')
    if (input.schemaVersion !== 1) throw new Error(`不支持的 Gist 同步状态版本：${String(input.schemaVersion)}`)
    return {
      schemaVersion: 1,
      deviceId: text(input.deviceId, 'deviceId', 8, 100),
      settings: normalizeSettings(input.settings),
      tombstones: parseTombstones(input.tombstones),
      ...(typeof input.lastSyncedDigest === 'string' ? { lastSyncedDigest: input.lastSyncedDigest } : {}),
      ...(typeof input.lastSyncAt === 'number' ? { lastSyncAt: input.lastSyncAt } : {}),
      ...(input.lastResult === 'uploaded' || input.lastResult === 'downloaded' || input.lastResult === 'merged' || input.lastResult === 'unchanged' ? { lastResult: input.lastResult } : {}),
      ...(typeof input.lastError === 'string' ? { lastError: input.lastError } : {}),
      ...(typeof input.lastErrorAt === 'number' && Number.isFinite(input.lastErrorAt) ? { lastErrorAt: input.lastErrorAt } : {}),
      ...(input.authPaused === true ? { authPaused: true } : {}),
      ...(typeof input.githubLogin === 'string' ? { githubLogin: text(input.githubLogin, 'githubLogin', 1, 100) } : {}),
      ...(typeof input.lastCloudVersion === 'string' ? { lastCloudVersion: revision(input.lastCloudVersion) } : {}),
    }
  } catch (error) {
    const backupPath = `${path}.corrupt.${Date.now()}`
    const preserved = await rename(path, backupPath).then(() => true, () => false)
    const reason = error instanceof Error ? error.message : String(error)
    return defaultMetadata(`本地 Gist 同步状态损坏，已安全重置${preserved ? '并保留原文件' : ''}：${reason}`)
  }
}

function defaultMetadata(lastError?: string): SyncMetadata {
  return {
    schemaVersion: 1,
    deviceId: randomBytes(16).toString('hex'),
    settings: defaultSettings(),
    tombstones: emptyTombstones(),
    ...(lastError === undefined ? {} : { lastError }),
  }
}

async function writeMetadata(path: string, value: SyncMetadata): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally { await handle.close() }
  try {
    await rename(temporary, path)
  } catch (error) {
    if (process.platform !== 'win32') throw error
    await rm(path, { force: true })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}

function serializeSnapshot(value: PortableSshSnapshot): string {
  const content = `${JSON.stringify(value, null, 2)}\n`
  return boundedContent(content)
}

function boundedContent(content: string): string {
  if (Buffer.byteLength(content, 'utf8') > MAX_GIST_BYTES) throw new Error('Gist 配置超过 1 MB 限制')
  return content
}

function parseGist(value: unknown): GistDocument {
  const input = asRecord(value, 'GitHub Gist')
  if (typeof input.public !== 'boolean') throw new Error('GitHub 未返回 Gist 可见性')
  if (input.public) throw new Error('为避免暴露主机配置，SSH 同步只支持私有 Gist')
  const files = asRecord(input.files, 'GitHub Gist files')
  const parsedFiles: Record<string, GistFile> = {}
  for (const [name, raw] of Object.entries(files)) {
    const file = asRecord(raw, `Gist file ${name}`)
    parsedFiles[name] = {
      filename: typeof file.filename === 'string' ? file.filename : name,
      ...(typeof file.content === 'string' ? { content: file.content } : {}),
      ...(typeof file.raw_url === 'string' ? { raw_url: file.raw_url } : {}),
      ...(file.truncated === true ? { truncated: true } : {}),
    }
  }
  return {
    id: normalizeGistId(input.id),
    html_url: typeof input.html_url === 'string' ? input.html_url : `https://gist.github.com/${String(input.id)}`,
    public: false,
    ...parseGistVersion(input),
    files: parsedFiles,
  }
}

function parseProfile(value: unknown): SshProfile {
  const input = asRecord(value, 'SSH profile')
  const draft = normalizeProfileDraft(input)
  return {
    id: text(input.id, 'profile.id', 1, 100), name: draft.name, ...(draft.group === undefined ? {} : { group: draft.group }), host: draft.host,
    port: draft.port ?? 22, username: draft.username, authType: draft.authType, ...(draft.credentialId === undefined ? {} : { credentialId: draft.credentialId }),
    ...(draft.hostFingerprint === undefined ? {} : { hostFingerprint: draft.hostFingerprint }), proxy: draft.proxy ?? { type: 'none' },
    keepAliveIntervalMs: draft.keepAliveIntervalMs ?? 15_000, connectTimeoutMs: draft.connectTimeoutMs ?? 15_000,
    ...(draft.useDefaultConnectTimeout === undefined ? {} : { useDefaultConnectTimeout: draft.useDefaultConnectTimeout }),
    ...(draft.rawCommand === undefined ? {} : { rawCommand: draft.rawCommand }),
    terminalType: draft.terminalType ?? 'xterm-256color', tags: draft.tags ?? [], createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt'),
  }
}

function parseFtpProfile(value: unknown): FtpProfile {
  const input = asRecord(value, 'FTP profile')
  const draft = normalizeFtpProfileDraft(input)
  return {
    id: text(input.id, 'ftpProfile.id', 1, 100), name: draft.name, ...(draft.group === undefined ? {} : { group: draft.group }), protocol: draft.protocol,
    authMode: draft.authMode ?? 'password', host: draft.host, port: draft.port ?? (draft.protocol === 'ftps-implicit' ? 990 : 21), username: draft.username,
    ...(draft.credentialId === undefined ? {} : { credentialId: draft.credentialId }), proxy: draft.proxy ?? { type: 'none' }, initialPath: draft.initialPath ?? '/',
    connectTimeoutMs: draft.connectTimeoutMs ?? 15_000, ...(draft.tlsServerName === undefined ? {} : { tlsServerName: draft.tlsServerName }), tags: draft.tags ?? [],
    createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt'),
  }
}

function parseRemoteProject(value: unknown): RemoteProject {
  const input = asRecord(value, 'remote project')
  const draft = normalizeRemoteProjectDraft(input)
  return { id: text(input.id, 'project.id', 1, 100), profileId: text(input.profileId, 'project.profileId', 1, 100), ...draft, createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt') }
}

function parseCredentialEntry(value: unknown): CredentialEntry {
  const input = asRecord(value, 'credential entry')
  const draft = normalizeCredentialEntryDraft(input)
  return { id: text(input.id, 'credential.id', 1, 100), ...draft, createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt') }
}

function parseProxyEntry(value: unknown): ProxyEntry {
  const input = asRecord(value, 'proxy entry')
  const draft = normalizeProxyEntryDraft(input)
  return { id: text(input.id, 'proxy.id', 1, 100), ...draft, createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt') }
}

function parseSavedCommand(value: unknown): SavedCommand {
  const input = asRecord(value, 'saved command')
  return { ...commandDraft(input), id: text(input.id, 'command.id', 1, 100), createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt') }
}

function parseForwardRule(value: unknown): ForwardRule {
  const input = asRecord(value, 'forward rule')
  const draft = normalizeForwardDraft({ ...input, autoStart: false })
  return { ...draft, bindHost: draft.bindHost ?? '127.0.0.1', bindPort: draft.bindPort, autoStart: false, id: text(input.id, 'forward.id', 1, 100), createdAt: timestamp(input.createdAt, 'createdAt'), updatedAt: timestamp(input.updatedAt, 'updatedAt') }
}

function parseEncryptedSecretRecord(value: unknown): EncryptedSecretRecord {
  const input = asRecord(value, 'encrypted secret')
  const scope = input.scope
  if (scope !== 'ssh-profile' && scope !== 'ftp-profile' && scope !== 'vault-entry' && scope !== 'proxy-entry') throw new Error('加密凭据作用域无效')
  const record = {
    scope,
    id: text(input.id, 'secret.id', 1, 100),
    updatedAt: timestamp(input.updatedAt, 'secret.updatedAt'),
    contentHash: hexDigest(input.contentHash, 'secret.contentHash'),
    salt: base64(input.salt, 'secret.salt', 16),
    iv: base64(input.iv, 'secret.iv', 12),
    authTag: base64(input.authTag, 'secret.authTag', 16),
    ciphertext: base64(input.ciphertext, 'secret.ciphertext', undefined, 700_000),
  } satisfies EncryptedSecretRecord
  return record
}

async function encryptSecretRecord(
  item: { scope: SecretScope; id: string; updatedAt: number; value: SshCredentialPayload },
  salt: Buffer,
  key: Buffer,
): Promise<EncryptedSecretRecord> {
  const plaintext = Buffer.from(stableJson(parseSecretPayload(item.value)), 'utf8')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`${item.scope}:${item.id}:${item.updatedAt}`, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    scope: item.scope,
    id: item.id,
    updatedAt: item.updatedAt,
    contentHash: createHash('sha256').update(plaintext).digest('hex'),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

async function decryptSecretRecords(records: EncryptedSecretRecord[], passphrase: string): Promise<Map<string, SshCredentialPayload>> {
  const output = new Map<string, SshCredentialPayload>()
  const keys = new Map<string, Promise<Buffer>>()
  for (const record of records) {
    const salt = Buffer.from(record.salt, 'base64')
    const iv = Buffer.from(record.iv, 'base64')
    let keyPromise = keys.get(record.salt)
    if (keyPromise === undefined) { keyPromise = deriveEncryptionKey(passphrase, salt); keys.set(record.salt, keyPromise) }
    const key = await keyPromise
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(`${record.scope}:${record.id}:${record.updatedAt}`, 'utf8'))
    decipher.setAuthTag(Buffer.from(record.authTag, 'base64'))
    let plaintext: Buffer
    try { plaintext = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]) }
    catch { throw new Error('无法解密 Gist 密钥数据，请检查同步加密密码') }
    if (createHash('sha256').update(plaintext).digest('hex') !== record.contentHash) throw new Error('Gist 密钥数据完整性校验失败')
    let value: unknown
    try { value = JSON.parse(plaintext.toString('utf8')) as unknown } catch { throw new Error('Gist 密钥数据不是有效 JSON') }
    output.set(secretKey(record.scope, record.id), parseSecretPayload(value))
  }
  return output
}

export async function decryptPortableSecrets(snapshot: PortableSshSnapshot, passphrase: string): Promise<Record<string, SshCredentialPayload>> {
  const values = await decryptSecretRecords(snapshot.secrets, passphrase)
  for (const profile of snapshot.collections.profiles) {
    const key = secretKey('ssh-profile', profile.id)
    const value = profileSecrets(profile, values.get(key))
    if (values.has(key)) values.set(key, value ?? {})
  }
  return Object.fromEntries(values)
}

function mergeSecretRecords(left: EncryptedSecretRecord[], right: EncryptedSecretRecord[], snapshot: PortableSshSnapshot): EncryptedSecretRecord[] {
  const records = new Map<string, EncryptedSecretRecord>()
  for (const candidate of [...left, ...right]) {
    if (!secretOwnerExists(candidate, snapshot.collections)) continue
    const key = secretKey(candidate.scope, candidate.id)
    const previous = records.get(key)
    if (previous === undefined || candidate.updatedAt > previous.updatedAt || candidate.updatedAt === previous.updatedAt && candidate.contentHash > previous.contentHash) {
      records.set(key, structuredClone(candidate))
    }
  }
  return [...records.values()].sort((a, b) => secretKey(a.scope, a.id).localeCompare(secretKey(b.scope, b.id)))
}

function secretOwnerExists(record: EncryptedSecretRecord, collections: PortableSshSnapshot['collections']): boolean {
  if (record.scope === 'ssh-profile') return collections.profiles.some(item => item.id === record.id && (!item.credentialId || (hasInlineProxy(item) && record.updatedAt === item.updatedAt)))
  if (record.scope === 'ftp-profile') return collections.ftpProfiles.some(item => item.id === record.id && item.credentialId === undefined)
  if (record.scope === 'vault-entry') return collections.credentialEntries.some(item => item.id === record.id)
  return collections.proxyEntries.some(item => item.id === record.id)
}

function secretKey(scope: SecretScope, id: string): string { return `${scope}:${id}` }

function deriveEncryptionKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  const normalized = normalizeEncryptionPassphrase(passphrase)
  return new Promise((resolve, reject) => {
    scrypt(normalized, salt, 32, (error, key) => { if (error !== null) reject(error); else resolve(key as Buffer) })
  })
}

function parseSecretPayload(value: unknown): SshCredentialPayload {
  const input = asRecord(value, 'credential payload')
  const output: SshCredentialPayload = {}
  for (const field of ['password', 'privateKey', 'passphrase', 'proxyPassword'] as const) {
    const candidate = input[field]
    if (candidate === undefined) continue
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > (field === 'privateKey' ? 512_000 : 16_384)) throw new Error(`凭据字段 ${field} 无效`)
    output[field] = candidate
  }
  return output
}

function parseTombstones(value: unknown): PortableSshSnapshot['tombstones'] {
  const input = value === undefined ? {} : asRecord(value, 'tombstones')
  const result = emptyTombstones()
  for (const name of COLLECTION_NAMES) {
    const entries = input[name] === undefined ? {} : asRecord(input[name], `tombstones.${name}`)
    for (const [id, raw] of Object.entries(entries)) result[name][text(id, 'tombstone id', 1, 100)] = timestamp(raw, 'deletedAt')
  }
  return result
}

function assertUniqueIds(snapshot: PortableSshSnapshot): void {
  if ((snapshot.collections.commands?.length ?? 0) > 500) throw new Error('Gist 常用命令超过 500 条')
  for (const name of COLLECTION_NAMES) {
    const ids = (snapshot.collections[name] ?? []).map(item => item.id)
    if (new Set(ids).size !== ids.length) throw new Error(`Gist 配置包含重复的 ${name} ID`)
  }
  const secretIds = snapshot.secrets.map(item => secretKey(item.scope, item.id))
  if (new Set(secretIds).size !== secretIds.length) throw new Error('Gist 配置包含重复的加密凭据')
  if (snapshot.secrets.some(item => !secretOwnerExists(item, snapshot.collections))) throw new Error('Gist 配置包含无归属的加密凭据')
}

function assertPortableReferences(collections: PortableSshSnapshot['collections']): void {
  const profiles = new Set(collections.profiles.map(item => item.id))
  const credentials = new Set(collections.credentialEntries.map(item => item.id))
  const proxies = new Set(collections.proxyEntries.map(item => item.id))
  for (const group of collections.groupProxies ?? []) if (group.proxyId !== undefined && !proxies.has(group.proxyId)) throw new Error(`分组 ${group.name} 引用了缺失的代理，请先处理代理引用后重试同步`)
  for (const profile of collections.profiles) {
    if (profile.credentialId !== undefined && !credentials.has(profile.credentialId)) throw new Error(`主机 ${profile.name} 引用了缺失的凭据条目`)
    if (profile.proxy.type === 'saved' && !proxies.has(profile.proxy.proxyId)) throw new Error(`主机 ${profile.name} 引用了缺失的代理`)
    if (profile.proxy.type === 'jump' && profile.proxy.profileIds.some(id => !profiles.has(id) || id === profile.id)) throw new Error(`主机 ${profile.name} 的跳板链无效`)
  }
  for (const profile of collections.ftpProfiles) {
    if (profile.credentialId !== undefined && !credentials.has(profile.credentialId)) throw new Error(`FTP ${profile.name} 引用了缺失的凭据条目`)
    if (profile.proxy.type === 'saved' && !proxies.has(profile.proxy.proxyId)) throw new Error(`FTP ${profile.name} 引用了缺失的代理`)
  }
  for (const project of collections.remoteProjects) if (!profiles.has(project.profileId)) throw new Error(`远端项目 ${project.name} 引用了缺失的主机`)
  for (const rule of collections.forwardRules ?? []) if (!profiles.has(rule.profileId)) throw new Error(`转发规则 ${rule.name} 引用了缺失的主机`)
}

function repairReferences(snapshot: PortableSshSnapshot, deletedAt: number): void {
  const profiles = new Set(snapshot.collections.profiles.map(item => item.id))
  const credentials = new Set(snapshot.collections.credentialEntries.map(item => item.id))
  const proxies = new Set(snapshot.collections.proxyEntries.map(item => item.id))
  const invalidProfiles = new Set(snapshot.collections.profiles.filter(profile =>
    profile.credentialId !== undefined && !credentials.has(profile.credentialId)
    || profile.proxy.type === 'saved' && !proxies.has(profile.proxy.proxyId)
    || profile.proxy.type === 'jump' && profile.proxy.profileIds.some(id => !profiles.has(id) || id === profile.id),
  ).map(item => item.id))
  for (const id of invalidProfiles) snapshot.tombstones.profiles[id] = Math.max(snapshot.tombstones.profiles[id] ?? 0, deletedAt)
  snapshot.collections.profiles = snapshot.collections.profiles.filter(item => !invalidProfiles.has(item.id))
  const survivingProfiles = new Set(snapshot.collections.profiles.map(item => item.id))
  const invalidFtp = new Set(snapshot.collections.ftpProfiles.filter(profile =>
    profile.credentialId !== undefined && !credentials.has(profile.credentialId)
    || profile.proxy.type === 'saved' && !proxies.has(profile.proxy.proxyId),
  ).map(item => item.id))
  for (const id of invalidFtp) snapshot.tombstones.ftpProfiles[id] = Math.max(snapshot.tombstones.ftpProfiles[id] ?? 0, deletedAt)
  snapshot.collections.ftpProfiles = snapshot.collections.ftpProfiles.filter(item => !invalidFtp.has(item.id))
  const invalidProjects = new Set(snapshot.collections.remoteProjects.filter(project => !survivingProfiles.has(project.profileId)).map(item => item.id))
  for (const id of invalidProjects) snapshot.tombstones.remoteProjects[id] = Math.max(snapshot.tombstones.remoteProjects[id] ?? 0, deletedAt)
  snapshot.collections.remoteProjects = snapshot.collections.remoteProjects.filter(item => !invalidProjects.has(item.id))
  const invalidForwards = new Set((snapshot.collections.forwardRules ?? []).filter(rule => !survivingProfiles.has(rule.profileId)).map(rule => rule.id))
  for (const id of invalidForwards) snapshot.tombstones.forwardRules[id] = Math.max(snapshot.tombstones.forwardRules[id] ?? 0, deletedAt)
  if (snapshot.collections.forwardRules !== undefined) snapshot.collections.forwardRules = snapshot.collections.forwardRules.filter(rule => !invalidForwards.has(rule.id))
}

function selectNewest<T extends PortableItem>(left: T | undefined, right: T | undefined): T | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? left : right
  return stableJson(left) >= stableJson(right) ? left : right
}

function sortItems<T extends PortableItem>(items: T[]): T[] { return structuredClone(items).sort((a, b) => a.id.localeCompare(b.id)) }
function uniqueIds(...groups: Array<Array<{ id: string }>>): string[] { return [...new Set(groups.flatMap(group => group.map(item => item.id)))] }
function snapshotCollectionDigest(items: PortableItem[]): string { return createHash('sha256').update(stableJson(sortItems(items))).digest('hex') }
function snapshotHasPortableData(snapshot: PortableSshSnapshot): boolean {
  return COLLECTION_NAMES.some(name => (snapshot.collections[name]?.length ?? 0) > 0 || Object.keys(snapshot.tombstones[name] ?? {}).length > 0)
    || snapshot.secrets.length > 0
}
function stableJson(value: unknown): string { return JSON.stringify(stableValue(value)) }
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableValue(item)]))
}

function normalizeToken(value: string): string {
  const token = value.trim()
  if (token.length < 20 || token.length > 512 || /\s/.test(token)) throw new Error('GitHub Token 格式无效')
  return token
}
function normalizeEncryptionPassphrase(value: string): string {
  if (value.length < 6 || value.length > 512) throw new Error('同步加密密码必须包含 6 到 512 个字符')
  return value
}
function parseGistCredentialPayload(value: unknown): { token?: string; encryptionPassphrase?: string } {
  const payload = asRecord(value, 'Gist 同步凭据')
  const token = payload.token
  const encryptionPassphrase = payload.encryptionPassphrase
  if (token !== undefined && (typeof token !== 'string' || token.length < 20 || token.length > 512)) throw new Error('Gist Token 格式无效')
  if (encryptionPassphrase !== undefined && (typeof encryptionPassphrase !== 'string' || encryptionPassphrase.length < 6 || encryptionPassphrase.length > 512)) throw new Error('同步加密密码格式无效')
  return {
    ...(typeof token === 'string' ? { token } : {}),
    ...(typeof encryptionPassphrase === 'string' ? { encryptionPassphrase } : {}),
  }
}
function normalizeGistId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{5,64}$/.test(value.trim())) throw new Error('Gist ID 格式无效')
  return value.trim().toLowerCase()
}
function normalizeOAuthClientId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{10,128}$/.test(value.trim())) throw new Error('GitHub OAuth Client ID 格式无效')
  return value.trim()
}
function parseGistVersion(input: Record<string, unknown>): { version?: string } {
  if (!Array.isArray(input.history) || input.history.length === 0) return {}
  const latest = input.history[0]
  if (typeof latest !== 'object' || latest === null || Array.isArray(latest)) return {}
  const value = (latest as Record<string, unknown>).version
  return typeof value === 'string' ? { version: revision(value) } : {}
}
function revision(value: string): string {
  if (!/^[a-fA-F0-9]{7,64}$/.test(value)) throw new Error('Gist 云端版本格式无效')
  return value.toLowerCase()
}
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label}必须是对象`)
  return value as Record<string, unknown>
}
function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new Error(`${label} 必须是有效数组`)
  return value
}
function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) throw new Error(`${label} 格式无效`)
  return value
}
function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} 格式无效`)
  return value
}
function hexDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error(`${label} 格式无效`)
  return value
}
function base64(value: unknown, label: string, exactBytes?: number, maxBytes = exactBytes): string {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error(`${label} 格式无效`)
  const decoded = Buffer.from(value, 'base64')
  if (exactBytes !== undefined && decoded.length !== exactBytes) throw new Error(`${label} 长度无效`)
  if (maxBytes !== undefined && decoded.length > maxBytes) throw new Error(`${label} 超出大小限制`)
  if (decoded.toString('base64') !== value) throw new Error(`${label} 编码无效`)
  return value
}
