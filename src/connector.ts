import ssh2, { type Client as SshClient, type ConnectConfig, type ClientChannel } from 'ssh2'
import type { Duplex } from 'node:stream'
import { connectHttpProxy, connectSocks5Proxy } from './proxy.js'
import { SshCredentialVault } from './credentials.js'
import type { SshCredentialPayload, SshProfile } from './domain.js'
import { SshStore } from './store.js'
import { effectiveHostProxy } from './group-proxy.js'
import { connectionProfile } from './connection-policy.js'
import { TerminalConnectionPool } from './terminal-connection-pool.js'
import { openSshChannel } from './ssh-channel.js'

export class HostKeyRequiredError extends Error {
  readonly code = 'HOST_KEY_REQUIRED'
  constructor(readonly profileId: string, readonly fingerprint: string, readonly previousFingerprint?: string, readonly profileName?: string) {
    super(`Host key ${previousFingerprint ? 'changed' : 'confirmation required'} for ${profileName ?? profileId}. Open Edit host and Test connection to verify and confirm the fingerprint: ${fingerprint}`)
    this.name = 'HostKeyRequiredError'
  }
  get details() { return { profileId: this.profileId, fingerprint: this.fingerprint, previousFingerprint: this.previousFingerprint, profileName: this.profileName } }
}

export class SshConnector {
  private readonly pool = new TerminalConnectionPool()
  private poolIdentity = ''
  private readonly unsubscribe: () => void
  constructor(private readonly store: SshStore, private readonly credentials: SshCredentialVault) {
    this.unsubscribe = store.subscribe?.(() => this.refreshPool()) ?? (() => {})
  }

  private refreshPool(): void {
    const identity = JSON.stringify([this.store.profiles(), this.store.credentialEntries(), this.store.proxyEntries(), this.store.groupProxies(), this.store.settings().defaultConnectTimeoutMs, this.store.settings().reuseTerminalConnections, this.credentials.revision()])
    if (identity !== this.poolIdentity) { this.pool.drain(); this.poolIdentity = identity }
  }

  async connectTerminal(profileId: string, owner: string, signal?: AbortSignal): Promise<ManagedSshConnection> {
    this.refreshPool()
    if (this.store.settings().reuseTerminalConnections !== true) return this.connect(profileId, signal)
    return this.pool.acquire(JSON.stringify([owner, profileId]), sharedSignal => this.connect(profileId, sharedSignal), signal)
  }

  close(): void { this.unsubscribe(); this.pool.close() }

  async connect(profileId: string, signal?: AbortSignal): Promise<ManagedSshConnection> {
    return this.connectRecursive(profileId, new Set(), signal)
  }

  async connectDraft(profile: SshProfile, secrets: SshCredentialPayload, signal?: AbortSignal): Promise<ManagedSshConnection> {
    profile = connectionProfile(profile, this.store.settings())
    const identity = profile.credentialId === undefined ? { profile, secrets } : await this.resolveIdentity(profile, secrets)
    return this.connectResolved(identity.profile, identity.secrets, new Set([profile.id]), signal)
  }

  private async connectRecursive(profileId: string, chain: Set<string>, signal?: AbortSignal): Promise<ManagedSshConnection> {
    signal?.throwIfAborted()
    if (chain.has(profileId)) throw new Error(`SSH jump proxy cycle detected at ${profileId}`)
    const storedProfile = this.store.profile(profileId)
    if (storedProfile === undefined) throw Object.assign(new Error(`SSH profile ${profileId} was not found`), { status: 404 })
    const { profile, secrets } = await this.resolveIdentity(storedProfile)
    const nextChain = new Set(chain).add(profileId)
    return this.connectResolved(profile, secrets, nextChain, signal)
  }

  private async connectResolved(profile: SshProfile, secrets: SshCredentialPayload, chain: Set<string>, signal?: AbortSignal): Promise<ManagedSshConnection> {
    signal?.throwIfAborted()
    let socket: Duplex | undefined
    let parent: ManagedSshConnection | undefined
    try {
      const resolvedProxy = await this.resolveProxy(profile, secrets)
      if (resolvedProxy.config.type === 'http') {
        socket = await connectHttpProxy(resolvedProxy.config.host, resolvedProxy.config.port, profile.host, profile.port, {
          ...resolvedProxy.config.username === undefined ? {} : { username: resolvedProxy.config.username },
          ...resolvedProxy.password === undefined ? {} : { password: resolvedProxy.password },
        }, profile.connectTimeoutMs, signal)
      } else if (resolvedProxy.config.type === 'socks5') {
        socket = await connectSocks5Proxy(resolvedProxy.config.host, resolvedProxy.config.port, profile.host, profile.port, {
          ...resolvedProxy.config.username === undefined ? {} : { username: resolvedProxy.config.username },
          ...resolvedProxy.password === undefined ? {} : { password: resolvedProxy.password },
        }, profile.connectTimeoutMs, signal)
      } else if (profile.proxy.type === 'jump') {
        parent = await this.connectJumpChain(profile.proxy.profileIds, chain, signal)
        socket = await forwardOut(parent.client, profile.host, profile.port, profile.connectTimeoutMs, signal)
      }
      const client = await connectClient(profile, secrets, socket, signal)
      return new ManagedSshConnection(client, profile, parent)
    } catch (error) {
      socket?.destroy()
      parent?.close()
      throw error
    }
  }

  private async resolveProxy(profile: SshProfile, secrets: SshCredentialPayload): Promise<{
    config: Exclude<SshProfile['proxy'], { type: 'saved' }>
    password?: string
  }> {
    const proxy = effectiveHostProxy(profile, this.store.groupProxies?.() ?? [])
    if (proxy.type !== 'saved') return { config: proxy, ...(secrets.proxyPassword === undefined ? {} : { password: secrets.proxyPassword }) }
    const entry = this.store.proxyEntry(proxy.proxyId)
    if (entry === undefined) throw Object.assign(new Error(`SSH proxy entry ${proxy.proxyId} was not found`), { status: 404 })
    const proxySecrets = await this.credentials.readProxyEntry(entry.id)
    return {
      config: { type: entry.proxyType, host: entry.host, port: entry.port, ...(entry.username === undefined ? {} : { username: entry.username }) },
      ...(proxySecrets.proxyPassword === undefined ? {} : { password: proxySecrets.proxyPassword }),
    }
  }

  private async connectJumpChain(profileIds: string[], chain: Set<string>, signal?: AbortSignal): Promise<ManagedSshConnection> {
    let parent: ManagedSshConnection | undefined
    let visited = new Set(chain)
    try {
      for (const profileId of profileIds) {
        signal?.throwIfAborted()
        if (visited.has(profileId)) throw new Error(`SSH jump proxy cycle detected at ${profileId}`)
        if (parent === undefined) {
          parent = await this.connectRecursive(profileId, visited, signal)
        } else {
          const storedProfile = this.store.profile(profileId)
          if (storedProfile === undefined) throw Object.assign(new Error(`SSH profile ${profileId} was not found`), { status: 404 })
          const { profile, secrets } = await this.resolveIdentity(storedProfile)
          const socket = await forwardOut(parent.client, profile.host, profile.port, profile.connectTimeoutMs, signal)
          try {
            const client = await connectClient(profile, secrets, socket, signal)
            parent = new ManagedSshConnection(client, profile, parent)
          } catch (error) {
            socket.destroy()
            throw error
          }
        }
        visited = new Set(visited).add(profileId)
      }
      if (parent === undefined) throw new Error('SSH jump proxy chain is empty')
      return parent
    } catch (error) {
      parent?.close()
      throw error
    }
  }

  private async resolveIdentity(profile: SshProfile, draftSecrets?: SshCredentialPayload): Promise<{ profile: SshProfile; secrets: Awaited<ReturnType<SshCredentialVault['read']>> }> {
    profile = connectionProfile(profile, this.store.settings())
    if (profile.credentialId === undefined) return { profile, secrets: await this.credentials.read(profile.id) }
    const entry = this.store.credentialEntry(profile.credentialId)
    if (entry === undefined) throw new Error(`SSH credential entry ${profile.credentialId} was not found`)
    const { proxyPassword: _ignored, ...login } = await this.credentials.readEntry(entry.id)
    // An inline proxy belongs to this host, never to a shared SSH login.
    const proxyPassword = profile.proxy.type === 'http' || profile.proxy.type === 'socks5'
      ? (draftSecrets ?? await this.credentials.read(profile.id)).proxyPassword : undefined
    return {
      profile: { ...profile, username: entry.username, authType: entry.authType },
      secrets: { ...login, ...(proxyPassword ? { proxyPassword } : {}) },
    }
  }
}

export class ManagedSshConnection {
  private closed = false
  constructor(readonly client: SshClient, readonly profile: SshProfile, private readonly parent?: ManagedSshConnection, private readonly release?: () => void) {}
  lease(release: () => void): ManagedSshConnection { return new ManagedSshConnection(this.client, this.profile, undefined, release) }
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.release) { this.release(); return }
    this.client.end()
    this.parent?.close()
  }
}

async function connectClient(
  profile: SshProfile,
  secrets: Awaited<ReturnType<SshCredentialVault['read']>>,
  socket: Duplex | undefined,
  signal?: AbortSignal,
): Promise<SshClient> {
  const config: ConnectConfig = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: profile.connectTimeoutMs,
    keepaliveInterval: profile.keepAliveIntervalMs,
    keepaliveCountMax: 3,
    hostHash: 'sha256',
    ...socket === undefined ? {} : { sock: socket },
  }
  if (profile.authType === 'password') {
    if (!secrets.password) throw Object.assign(new Error('SSH password is not configured'), { code: 'CREDENTIAL_MISSING' })
    config.password = secrets.password
  } else if (profile.authType === 'private-key') {
    if (!secrets.privateKey) throw Object.assign(new Error('SSH private key is not configured'), { code: 'CREDENTIAL_MISSING' })
    config.privateKey = secrets.privateKey
    if (secrets.passphrase) config.passphrase = secrets.passphrase
  } else {
    const agent = process.env.SSH_AUTH_SOCK
    if (!agent) throw Object.assign(new Error('SSH_AUTH_SOCK is not available in this DSH process'), { code: 'CREDENTIAL_MISSING' })
    config.agent = agent
  }
  let observedFingerprint: string | undefined
  config.hostVerifier = (fingerprint: string) => {
    observedFingerprint = `SHA256:${fingerprint}`
    return profile.hostFingerprint !== undefined && timingSafeEqualText(profile.hostFingerprint, observedFingerprint)
  }
  const client = new ssh2.Client()
  return new Promise((resolve, reject) => {
    let settled = false
    const abort = (): void => finishReject(signal?.reason instanceof Error ? signal.reason : new Error('SSH connection was aborted'))
    const cleanup = (): void => {
      signal?.removeEventListener('abort', abort)
      client.off('ready', ready)
    }
    const finishReject = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      if (observedFingerprint !== undefined && observedFingerprint !== profile.hostFingerprint) reject(new HostKeyRequiredError(profile.id, observedFingerprint, profile.hostFingerprint, profile.name))
      else if ((error as Error & { level?: string }).level === 'client-timeout') reject(Object.assign(new Error(observedFingerprint
        ? `SSH host fingerprint verified, but authentication did not finish within ${profile.connectTimeoutMs / 1000}s. Increase the SSH connection timeout in settings or this host; check server DNS/PAM authentication delays.`
        : `SSH handshake did not finish within ${profile.connectTimeoutMs / 1000}s. Check the host/proxy route or increase the SSH connection timeout.`), { code: 'SSH_CONNECT_TIMEOUT', phase: observedFingerprint ? 'authentication' : 'handshake' }))
      else reject(error)
      client.destroy()
    }
    const ready = (): void => { if (settled) return; settled = true; cleanup(); resolve(client) }
    const failed = (error: Error): void => finishReject(error)
    const closed = (): void => {
      finishReject(new Error('SSH connection closed before handshake completed'))
      cleanup()
      // ssh2 teardown callbacks can still report an error after close.
      // This client-owned listener is collected with the client; keep it alive.
    }
    signal?.addEventListener('abort', abort, { once: true })
    client.once('ready', ready)
    // ssh2 can emit another error while tearing down a timed-out socket.
    // Keep a listener throughout the transport lifetime, including after ready.
    // Settled promises ignore later errors; operation-specific listeners still receive them.
    client.on('error', failed)
    client.once('close', closed)
    if (signal?.aborted) { abort(); return }
    if (typeof config.password === 'string') configurePasswordAuth(config, client, config.password, finishReject)
    try { client.connect(config) } catch (error) { finishReject(error instanceof Error ? error : new Error(String(error))) }
  })
}

function configurePasswordAuth(config: ConnectConfig, client: SshClient, password: string, reject: (error: Error) => void): void {
  let selected = false
  let answered = false
  const fail = (code: string, message: string): void => {
    reject(Object.assign(new Error(message), { code, level: 'client-authentication' }))
  }
  const interactiveRequired = (): void => fail('SSH_INTERACTIVE_REQUIRED', 'SSH 服务器要求额外验证或无法识别的交互输入，无法仅凭已保存的密码登录。')

  config.tryKeyboard = true
  config.authHandler = (methods, partial, next) => {
    // ssh2 passes null initially. Ask for the server's methods before sending any password.
    if (methods == null) return next('none')
    if (partial) return interactiveRequired()
    // A rejected password must not be retried via the other method.
    if (selected) return false
    selected = true
    // Some servers return an empty method list even though password auth works.
    if (!methods.length || methods.includes('password')) return next('password')
    if (methods.includes('keyboard-interactive')) return next('keyboard-interactive')
    if (methods.includes('publickey')) return fail('SSH_PUBLIC_KEY_REQUIRED', 'SSH 服务器不接受密码登录，请使用私钥或 SSH Agent。')
    return fail('SSH_PASSWORD_UNSUPPORTED', 'SSH 服务器不支持密码登录。')
  }
  client.on('keyboard-interactive', (name, instructions, _lang, prompts, finish) => {
    const prompt = prompts[0]
    if (answered || prompts.length !== 1 || !prompt || prompt.echo !== false) return interactiveRequired()
    const challenge = [name, instructions, prompt.prompt].join(' ')
    if (/\b(?:otp|totp|2fa|mfa|pin|passcode|verification code|one[- ]time)\b|验证码|动态口令|动态密码|一次性密码/i.test(challenge)
      || !isPasswordPrompt(prompt.prompt)) return interactiveRequired()
    answered = true
    finish([password])
  })
  client.on('change password', () => fail('SSH_PASSWORD_CHANGE_REQUIRED', 'SSH 服务器要求更改密码，请先更新密码再连接。'))
}

function isPasswordPrompt(text: string): boolean {
  // Accept common PAM labels, including FreeBSD's "Password for user@host:".
  return /^(?:\([^()\s]+\)\s*)?(?:password(?:\s+for\s+[^\s:]+)?|[^\s:]+['’]s password|密码|密碼|口令)\s*[:：]?$/i.test(text.trim())
}

function forwardOut(client: SshClient, host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<ClientChannel> {
  return openSshChannel(client, timeoutMs, done => client.forwardOut('127.0.0.1', 0, host, port, done), signal)
}

function timingSafeEqualText(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let mismatch = 0
  for (let index = 0; index < left.length; index += 1) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return mismatch === 0
}
