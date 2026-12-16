import { randomUUID } from 'node:crypto'
import type { ClientChannel } from 'ssh2'
import type {
  TerminalBackend, TerminalBackendSession, TerminalBackendSpawnSpec, TerminalReadRequest,
  TerminalReadResult, TerminalSendOperation, TerminalSendRequest, TerminalSendResult,
  TerminalSessionStatus, TerminalSignal, TerminalSignalResult,
} from '@deepseek-ai/dsh-terminal'
import { SshConnector, type ManagedSshConnection } from './connector.js'
import type { SshCredentialPayload, SshProfile } from './domain.js'
import { SshStore } from './store.js'
import { directoryPrelude } from './exec.js'
import { detectPromptShell, directoryPromptHook } from './terminal-shell-integration.js'
import { TerminalBootstrapEcho } from './terminal-bootstrap-echo.js'
import { OrderedTerminalInput, TerminalOutputBuffer, type TerminalOutputListener } from './terminal-io.js'
import type { TerminalOpenedEvent } from './activity-events.js'
import { terminalControlByte } from './terminal-control.js'
import { terminalPrompt, TerminalInputMask } from './terminal-input.js'
import { openSshChannel } from './ssh-channel.js'

const MAX_SCROLLBACK_CHARS = 256_000
type SshSendRequest = TerminalSendRequest & { sensitive?: boolean }

export class SshTerminalBackend implements TerminalBackend {
  readonly type = 'ssh'
  constructor(private readonly connector: SshConnector, private readonly store: SshStore) {}

  async spawn(spec: TerminalBackendSpawnSpec): Promise<TerminalBackendSession> {
    const profileId = spec.cwd?.trim()
    if (!profileId) throw new Error('SSH terminal backend requires the injected profile id as cwd')
    const injection = this.store.injection(spec.owner.session.id)
    if (injection === undefined || !injection.profileIds.includes(profileId)) throw new Error('This SSH profile is not injected into the current DSH session')
    if (injection.permission !== 'terminal') throw new Error('This SSH injection allows one-shot commands only')
    const connection = await this.connector.connectTerminal(profileId, `session:${spec.owner.session.id}`, spec.signal)
    try {
      const channel = await openShell(connection, 120, 32, spec.signal)
      return new SshTerminalSession(connection, channel, `Connected to ${connection.profile.name} (${connection.profile.username}@${connection.profile.host})`)
    } catch (error) {
      connection.close()
      throw error
    }
  }
}

export class SshTerminalSession implements TerminalBackendSession {
  readonly motd: string
  private readonly output = new TerminalOutputBuffer(MAX_SCROLLBACK_CHARS, MAX_SCROLLBACK_CHARS)
  private terminalStatus: TerminalSessionStatus = { kind: 'running' }
  private active: SendOperation | undefined
  private readonly inputMask = new TerminalInputMask()
  private revision = 0
  private charsSinceWrite = 0
  private closing?: Promise<void>
  private orderedInput = new OrderedTerminalInput(text => this.write(text))
  private inputEpoch: string | undefined
  private subscribers = 0

  constructor(private readonly connection: ManagedSshConnection, readonly channel: ClientChannel, motd: string) {
    this.motd = motd
    channel.setEncoding('utf8')
    channel.on('data', (chunk: string | Buffer) => this.receive(String(chunk)))
    channel.stderr?.setEncoding('utf8')
    channel.stderr?.on('data', (chunk: string | Buffer) => this.receive(String(chunk)))
    channel.on('error', () => { channel.destroy() })
    channel.on('exit', (code: number | undefined, signal: string | undefined) => {
      this.inputMask.clear()
      this.terminalStatus = { kind: 'exited', exitCode: code ?? null, signal: normalizeSignal(signal) }
      this.active?.settle('session_exit')
      this.output.close()
    })
    channel.on('close', () => {
      this.inputMask.clear()
      if (this.terminalStatus.kind === 'running') this.terminalStatus = { kind: 'exited', exitCode: null, signal: null }
      this.active?.settle('session_exit')
      this.output.close()
      connection.close()
    })
  }

  get profile(): Readonly<SshProfile> { return this.connection.profile }

  get inputPrompt() {
    if (this.active || this.closing || this.orderedInput.hasPending || this.terminalStatus.kind !== 'running' || !this.charsSinceWrite) return
    const kind = terminalPrompt(this.output.text().slice(-this.charsSinceWrite))
    return kind && { kind, revision: this.revision }
  }

  private markInput(sensitiveText?: string): void {
    if (sensitiveText !== undefined) this.inputMask.arm(sensitiveText)
    else this.inputMask.clear()
    this.charsSinceWrite = 0
    this.revision++
  }

  startSend(request: SshSendRequest): TerminalSendOperation {
    request.signal?.throwIfAborted()
    if (this.closing || this.terminalStatus.kind === 'exited') throw new Error('SSH terminal has exited')
    if (this.active !== undefined) throw new Error('SSH terminal already has an active send')
    if (request.sensitive && (!request.submit || this.inputPrompt === undefined)) {
      throw new Error('Sensitive input requires an active password prompt and Enter')
    }
    this.markInput(request.sensitive ? request.text : undefined)
    const operation = new SendOperation(this, request.signal)
    this.active = operation
    operation.done.finally(() => { if (this.active === operation) this.active = undefined }).catch(() => {})
    try {
      this.channel.write(request.submit ? `${request.text}\n` : request.text)
    } catch (error) {
      operation.settle('session_exit')
      if (request.sensitive) throw new Error('Sensitive terminal input failed. Check the terminal before continuing.')
      throw error
    }
    return operation
  }

  read(request: TerminalReadRequest): TerminalReadResult {
    const scrollback = this.output.text()
    const lines = scrollback.split(/\r?\n/)
    const totalLines = lines.length
    const offset = clamp(request.offset ?? 0, 0, totalLines)
    const count = clamp(request.count ?? 200, 1, 2000)
    const lineEnd = totalLines - offset
    const lineBegin = Math.max(0, lineEnd - count)
    return {
      text: lines.slice(lineBegin, lineEnd).join('\n'),
      totalLines,
      lineBegin,
      lineEnd,
      truncated: this.output.isTruncated() || lineBegin > 0,
    }
  }

  readOutput(cursor: number): ReturnType<TerminalOutputBuffer['read']> { return this.output.read(cursor) }

  write(text: string): void {
    if (this.terminalStatus.kind === 'exited') throw new Error('SSH terminal has exited')
    this.markInput()
    this.channel.write(text)
  }

  writeOrdered(sequence: number | undefined, text: string): void {
    this.orderedInput.push(sequence, text)
  }

  subscribeOutput(listener: TerminalOutputListener): () => void {
    return this.output.subscribe(listener)
  }

  resize(cols: number, rows: number): void {
    if (this.terminalStatus.kind === 'exited') return
    this.channel.setWindow(rows, cols, 0, 0)
  }

  async signal(_signal: TerminalSignal): Promise<TerminalSignalResult> {
    // The host contract requires a verified remote foreground PGID. SSH's
    // channel.signal targets the session shell and has no delivery receipt.
    throw new Error('SSH cannot resolve a verified foreground process group; use ssh_terminal_signal for PTY control keys or ssh_terminal_send for terminal input')
  }

  async sendControlSignal(signal: string): Promise<{ inputWritten: true; mechanism: 'pty-control-byte'; signal: string }> {
    const byte = terminalControlByte(signal)
    if (this.terminalStatus.kind === 'exited') throw new Error('SSH terminal has exited')
    this.markInput()
    await new Promise<void>((resolve, reject) => {
      this.channel.write(byte, error => error ? reject(error) : resolve())
    })
    return { inputWritten: true, mechanism: 'pty-control-byte', signal }
  }

  status(): TerminalSessionStatus { return this.terminalStatus }

  close(_reason: string): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closing = new Promise(resolve => {
      if (this.terminalStatus.kind === 'exited') { this.connection.close(); return resolve() }
      const timer = setTimeout(() => { this.channel.destroy(); this.connection.close(); resolve() }, 1500)
      this.channel.once('close', () => { clearTimeout(timer); this.connection.close(); resolve() })
      this.channel.end()
    })
    return this.closing
  }

  receive(text: string): void {
    if (this.terminalStatus.kind !== 'running') return
    text = this.inputMask.filter(text)
    if (!text) return
    this.revision++
    this.charsSinceWrite = Math.min(MAX_SCROLLBACK_CHARS, this.charsSinceWrite + text.length)
    this.output.append(text)
    this.active?.push(text)
  }

  snapshotStatus(): TerminalSessionStatus { return this.terminalStatus }
}

class SendOperation implements TerminalSendOperation {
  readonly done: Promise<TerminalSendResult>
  private resolveDone!: (value: TerminalSendResult) => void
  private buffer = ''
  private unread = ''
  private truncated = false
  private settled = false
  private idleTimer?: ReturnType<typeof setTimeout>
  private timeoutTimer?: ReturnType<typeof setTimeout>

  private readonly abort = () => {
    void this.session.sendControlSignal('SIGINT').catch(() => {})
    this.settle('timeout')
  }

  constructor(private readonly session: SshTerminalSession, private readonly signal?: AbortSignal) {
    this.done = new Promise(resolve => { this.resolveDone = resolve })
    this.timeoutTimer = setTimeout(() => this.settle('timeout'), 30_000)
    signal?.addEventListener('abort', this.abort, { once: true })
    this.armIdle()
  }

  readOutput(): { delta: string; truncated: boolean } {
    const delta = this.unread
    this.unread = ''
    return { delta, truncated: this.truncated }
  }

  cancel(): boolean {
    if (this.settled) return false
    void this.session.sendControlSignal('SIGINT').catch(() => {})
    this.settle('inferred_idle')
    return true
  }

  push(text: string): void {
    if (this.settled) return
    this.buffer += text
    this.unread += text
    if (this.buffer.length > 64_000) { this.buffer = this.buffer.slice(-64_000); this.truncated = true }
    if (this.unread.length > 64_000) { this.unread = this.unread.slice(-64_000); this.truncated = true }
    this.armIdle()
  }

  settle(reason: TerminalSendResult['waitReason']): void {
    if (this.settled) return
    this.settled = true
    this.signal?.removeEventListener('abort', this.abort)
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    if (this.timeoutTimer !== undefined) clearTimeout(this.timeoutTimer)
    this.resolveDone({
      viewport: this.buffer,
      waitReason: reason,
      sessionStatus: this.session.snapshotStatus(),
      truncated: this.truncated,
    })
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.settle('inferred_idle'), 700)
  }
}

export class BrowserTerminalManager {
  private readonly sessions = new Map<string, BrowserTerminal>()
  private pending = 0
  private closing = false
  constructor(private readonly connector: SshConnector) {}

  create(profileId: string, cols: number, rows: number, signal?: AbortSignal, cwd?: string): Promise<{ id: string; profileId: string }> {
    return this.open(profileId, () => this.connector.connectTerminal(profileId, 'browser', signal), cols, rows, signal, cwd)
  }

  createTemporary(profile: SshProfile, secrets: SshCredentialPayload, cols: number, rows: number, signal?: AbortSignal): Promise<{ id: string; profileId: string }> {
    return this.open(profile.id, () => this.connector.connectDraft(profile, secrets, signal), cols, rows, signal, undefined, true)
  }

  private async open(profileId: string, connect: () => Promise<ManagedSshConnection>, cols: number, rows: number, signal?: AbortSignal, cwd?: string, temporary = false): Promise<{ id: string; profileId: string }> {
    if (this.closing) throw new Error('SSH terminal service is shutting down')
    if (this.sessions.size + this.pending >= 32) throw Object.assign(new Error('终端连接已达 32 个，请先关闭不再使用的标签'), { status: 429 })
    this.pending++
    let connection: ManagedSshConnection | undefined
    try {
      connection = await connect()
      const promptShell = temporary ? undefined : await detectPromptShell(connection.client)
      const channel = await openShell(connection, clamp(cols, 20, 400), clamp(rows, 5, 200), signal)
      if (this.closing || signal?.aborted) { channel.destroy(); throw new Error('SSH terminal opening was cancelled') }
      const terminal = new BrowserTerminal(randomUUID(), profileId, connection, channel, () => this.sessions.delete(terminal.id), temporary ? 5 * 60_000 : undefined)
      this.sessions.set(terminal.id, terminal)
      if (promptShell) terminal.initializeDirectoryHook()
      if (cwd !== undefined && cwd !== '~') channel.write(`${directoryPrelude(cwd)}\n`)
      return { id: terminal.id, profileId }
    } catch (error) {
      connection?.close()
      throw error
    } finally { this.pending-- }
  }

  get(id: string): BrowserTerminal {
    const terminal = this.sessions.get(id)
    if (terminal === undefined) throw Object.assign(new Error('browser terminal was not found'), { status: 404 })
    return terminal
  }

  async closeAll(): Promise<void> {
    this.closing = true
    await Promise.all([...this.sessions.values()].map(terminal => terminal.close()))
    this.sessions.clear()
  }
}

/** Owner-scoped AI terminals for Web profiles, whose official Terminal service lives inside each Agent preset realm. */
export class AiTerminalManager {
  private readonly sessions = new Map<string, Map<string, AiTerminalRecord>>()
  private readonly pendingOpens = new Map<string, Promise<AiTerminalOpenResult>>()
  private closing = false
  constructor(
    private readonly connector: SshConnector,
    private readonly onTerminalOpened?: (event: TerminalOpenedEvent) => void,
    private readonly isAuthorized: (ownerId: string, profileId: string) => boolean = () => true,
  ) {}

  async create(ownerId: string, profileId: string, cwd: string, name?: string, signal?: AbortSignal): Promise<AiTerminalOpenResult> {
    if (this.closing) throw new Error('SSH terminal manager is closing')
    this.assertAuthorized(ownerId, profileId)
    const key = terminalIdentity(ownerId, profileId, cwd)
    const pending = this.pendingOpens.get(key)
    if (pending !== undefined) {
      const result = { ...await pending, reused: true }
      this.notifyTerminalOpened(ownerId, result.terminalId)
      return result
    }

    const opening = this.openOrReuse(ownerId, profileId, cwd, name, signal)
    this.pendingOpens.set(key, opening)
    try {
      const result = await opening
      this.notifyTerminalOpened(ownerId, result.terminalId)
      return result
    } finally {
      if (this.pendingOpens.get(key) === opening) this.pendingOpens.delete(key)
    }
  }

  private async openOrReuse(ownerId: string, profileId: string, cwd: string, name?: string, signal?: AbortSignal): Promise<AiTerminalOpenResult> {
    const matching = [...(this.sessions.get(ownerId) ?? new Map()).values()]
      .filter(record => record.profileId === profileId && record.cwd === cwd)
      .sort((left, right) => right.createdAt - left.createdAt)
    const reusable = matching.find(record => record.session.status().kind === 'running')
    const obsolete = matching.filter(record => record !== reusable)
    await this.removeRecords(ownerId, obsolete)
    this.assertAuthorized(ownerId, profileId)
    if (reusable !== undefined) return terminalOpenResult(reusable, true)

    const connection = await this.connector.connectTerminal(profileId, `session:${ownerId}`, signal)
    try {
      const channel = await openShell(connection, 120, 32, signal)
      this.assertAuthorized(ownerId, profileId)
      const terminalId = randomUUID()
      const session = new SshTerminalSession(connection, channel, `Connected to ${connection.profile.name} (${connection.profile.username}@${connection.profile.host})`)
      const record: AiTerminalRecord = {
        terminalId,
        profileId,
        name: name?.trim() || connection.profile.name,
        cwd,
        createdAt: Date.now(),
        session,
        commands: [],
      }
      const owned = this.sessions.get(ownerId) ?? new Map<string, AiTerminalRecord>()
      owned.set(terminalId, record)
      this.sessions.set(ownerId, owned)
      channel.write(`${directoryPrelude(cwd)}\n`)
      return terminalOpenResult(record, false)
    } catch (error) {
      connection.close()
      throw error
    }
  }

  get(ownerId: string, terminalId: string): SshTerminalSession {
    const record = this.sessions.get(ownerId)?.get(terminalId)
    if (record === undefined) throw new Error('SSH terminal was not found in the current DSH session')
    this.assertAuthorized(ownerId, record.profileId)
    return record.session
  }

  list(ownerId: string): Array<{ terminalId: string; status: TerminalSessionStatus }> {
    return [...(this.sessions.get(ownerId) ?? new Map()).values()].filter(record => this.isAuthorized(ownerId, record.profileId)).map(record => ({ terminalId: record.terminalId, status: record.session.status() }))
  }

  async send(ownerId: string, terminalId: string, request: SshSendRequest): Promise<TerminalSendResult> {
    const record = this.sessions.get(ownerId)?.get(terminalId)
    if (record === undefined) throw new Error('SSH terminal was not found in the current DSH session')
    this.assertAuthorized(ownerId, record.profileId)
    const startedAt = Date.now()
    const result = await record.session.startSend(request).done
    record.commands.push({
      id: randomUUID(),
      command: request.sensitive ? '[redacted]' : request.text,
      submitted: request.submit !== false,
      startedAt,
      completedAt: Date.now(),
      output: result.viewport.slice(-64_000),
      waitReason: result.waitReason,
      truncated: result.truncated || result.viewport.length > 64_000,
    })
    if (record.commands.length > 80) record.commands.splice(0, record.commands.length - 80)
    return result
  }

  write(ownerId: string, terminalId: string, text: string): void {
    this.get(ownerId, terminalId).write(text)
  }

  writeOrdered(ownerId: string, terminalId: string, sequence: number | undefined, text: string): void {
    this.get(ownerId, terminalId).writeOrdered(sequence, text)
  }

  resize(ownerId: string, terminalId: string, cols: number, rows: number): void {
    this.get(ownerId, terminalId).resize(cols, rows)
  }

  readOutput(ownerId: string, terminalId: string, cursor: number): { data: string; cursor: number; truncated: boolean; closed: boolean } {
    return this.get(ownerId, terminalId).readOutput(cursor)
  }

  activity(ownerId: string, detail = false): AiTerminalActivity[] {
    return [...(this.sessions.get(ownerId) ?? new Map()).values()].filter(record => this.isAuthorized(ownerId, record.profileId)).map(record => {
      return {
        terminalId: record.terminalId,
        profileId: record.profileId,
        name: record.name,
        cwd: record.cwd,
        createdAt: record.createdAt,
        status: record.session.status(),
        ...(detail ? { scrollback: record.session.read({ count: 500 }).text.slice(-96_000), commands: structuredClone(record.commands) } : {}),
      }
    })
  }

  async close(ownerId: string, terminalId: string): Promise<boolean> {
    const owned = this.sessions.get(ownerId)
    const record = owned?.get(terminalId)
    if (record === undefined) return false
    owned!.delete(terminalId)
    if (owned!.size === 0) this.sessions.delete(ownerId)
    await record.session.close('closed by owner')
    return true
  }

  async closeProfile(ownerId: string, profileId: string): Promise<void> {
    const records = [...(this.sessions.get(ownerId) ?? new Map()).values()].filter(record => record.profileId === profileId)
    await this.removeRecords(ownerId, records, 'SSH profile access revoked')
  }

  async closeOwner(ownerId: string): Promise<void> {
    const records = [...(this.sessions.get(ownerId) ?? new Map()).values()]
    await this.removeRecords(ownerId, records, 'SSH terminal access revoked')
  }

  async revokeUnauthorized(): Promise<void> {
    await Promise.all([...this.sessions].map(([ownerId, records]) =>
      this.removeRecords(ownerId, [...records.values()].filter(record => !this.isAuthorized(ownerId, record.profileId)), 'SSH profile access revoked')))
  }

  private assertAuthorized(ownerId: string, profileId: string): void {
    if (!this.isAuthorized(ownerId, profileId)) throw Object.assign(new Error('SSH terminal access was revoked'), { status: 403 })
  }

  async closeAll(): Promise<void> {
    this.closing = true
    await Promise.allSettled(this.pendingOpens.values())
    const sessions = [...this.sessions.values()].flatMap(owned => [...owned.values()].map(record => record.session))
    this.sessions.clear()
    await Promise.all(sessions.map(session => session.close('dsh-ssh disposed').catch(() => {})))
  }

  private async removeRecords(ownerId: string, records: AiTerminalRecord[], reason = 'replaced by reusable SSH terminal'): Promise<void> {
    if (records.length === 0) return
    const owned = this.sessions.get(ownerId)
    if (owned === undefined) return
    for (const record of records) owned.delete(record.terminalId)
    if (owned.size === 0) this.sessions.delete(ownerId)
    await Promise.all(records.map(record => record.session.close(reason).catch(() => {})))
  }

  private notifyTerminalOpened(ownerId: string, terminalId: string): void {
    const record = this.sessions.get(ownerId)?.get(terminalId)
    if (record === undefined) return
    try {
      this.onTerminalOpened?.({
        type: 'terminal-opened', sessionId: ownerId, terminalId,
        profileId: record.profileId, createdAt: record.createdAt,
      })
    } catch { /* UI notification is best-effort. */ }
  }
}

export interface AiTerminalOpenResult {
  terminalId: string
  profileId: string
  cwd: string
  motd: string
  reused: boolean
}

interface AiTerminalRecord {
  terminalId: string
  profileId: string
  name: string
  cwd: string
  createdAt: number
  session: SshTerminalSession
  commands: AiTerminalCommand[]
}

function terminalIdentity(ownerId: string, profileId: string, cwd: string): string {
  return JSON.stringify([ownerId, profileId, cwd])
}

function terminalOpenResult(record: AiTerminalRecord, reused: boolean): AiTerminalOpenResult {
  return {
    terminalId: record.terminalId,
    profileId: record.profileId,
    cwd: record.cwd,
    motd: record.session.motd,
    reused,
  }
}

export interface AiTerminalCommand {
  id: string
  command: string
  submitted: boolean
  startedAt: number
  completedAt: number
  output: string
  waitReason: TerminalSendResult['waitReason']
  truncated: boolean
}

export interface AiTerminalActivity {
  terminalId: string
  profileId: string
  name: string
  cwd: string
  createdAt: number
  status: TerminalSessionStatus
  scrollback?: string
  commands?: AiTerminalCommand[]
}

export class BrowserTerminal {
  private readonly output = new TerminalOutputBuffer(1_000_000, 750_000)
  private closed = false
  private bootstrapEcho: TerminalBootstrapEcho | undefined
  private bootstrapTimer: ReturnType<typeof setTimeout> | undefined
  private idleTimer: ReturnType<typeof setTimeout>
  private orderedInput = new OrderedTerminalInput(text => this.write(text))
  private inputEpoch: string | undefined
  private subscribers = 0

  constructor(
    readonly id: string,
    readonly profileId: string,
    private readonly connection: ManagedSshConnection,
    private readonly channel: ClientChannel,
    private readonly onClose: () => void,
    private readonly idleTimeoutMs = 30 * 60_000,
  ) {
    this.idleTimer = setTimeout(() => { if (this.subscribers > 0) this.touch(); else void this.close() }, this.idleTimeoutMs)
    channel.setEncoding('utf8')
    channel.on('data', (chunk: string | Buffer) => this.append(String(chunk)))
    channel.stderr?.setEncoding('utf8')
    channel.stderr?.on('data', (chunk: string | Buffer) => this.append(String(chunk)))
    channel.on('error', () => { channel.destroy() })
    channel.once('close', () => {
      this.finishBootstrap()
      this.closed = true
      clearTimeout(this.idleTimer)
      this.output.close()
      connection.close()
      onClose()
    })
  }

  initializeDirectoryHook(): void {
    const token = randomUUID()
    const start = `: 'dsh-init-${token}'; `
    const end = `; : 'dsh-init-end-${token}'`
    const completed = `\x1b]1337;DshInitDone=${token}\x07`
    const command = start + directoryPromptHook().trimEnd() + `; printf '\\033]1337;DshInitDone=${token}\\007'` + end
    this.bootstrapEcho = new TerminalBootstrapEcho(command, start, end, completed)
    this.bootstrapTimer = setTimeout(() => this.finishBootstrap(), 5000)
    // Leading space respects shells configured to omit internal commands from history.
    this.channel.write(` ${command}\n`)
  }

  private finishBootstrap(): void {
    clearTimeout(this.bootstrapTimer); this.bootstrapTimer = undefined
    const pending = this.bootstrapEcho?.flush()
    this.bootstrapEcho = undefined
    if (pending) this.output.append(pending)
  }

  write(text: string): void { this.touch(); if (this.closed) throw new Error('terminal is closed'); this.channel.write(text) }
  attach(profileId: string): { inputEpoch: string } {
    if (profileId !== this.profileId || this.closed) throw Object.assign(new Error('Terminal is unavailable for this host'), { status: 404 })
    this.inputEpoch = randomUUID()
    this.orderedInput = new OrderedTerminalInput(text => this.write(text))
    this.touch()
    return { inputEpoch: this.inputEpoch }
  }
  writeOrdered(sequence: number | undefined, text: string, inputEpoch?: string): void {
    if (this.inputEpoch !== inputEpoch) throw Object.assign(new Error('Terminal input belongs to an earlier connection; reconnect this view'), { status: 409 })
    this.orderedInput.push(sequence, text)
  }
  resize(cols: number, rows: number): void { this.touch(); this.channel.setWindow(clamp(rows, 5, 200), clamp(cols, 20, 400), 0, 0) }

  read(cursor: number): { data: string; cursor: number; truncated: boolean; closed: boolean } {
    this.touch()
    return this.output.read(cursor)
  }

  subscribeOutput(listener: TerminalOutputListener): () => void {
    this.touch()
    this.subscribers++
    const stop = this.output.subscribe(listener)
    let stopped = false
    return () => { if (stopped) return; stopped = true; stop(); this.subscribers--; this.touch() }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.finishBootstrap()
    this.closed = true
    clearTimeout(this.idleTimer)
    this.output.close()
    this.channel.end()
    this.connection.close()
    this.onClose()
  }

  private append(text: string): void {
    this.touch()
    const visible = this.bootstrapEcho?.push(text) ?? text
    if (visible) this.output.append(visible)
  }

  private touch(): void {
    if (this.closed) return
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => { if (this.subscribers > 0) this.touch(); else void this.close() }, this.idleTimeoutMs)
  }
}

function openShell(connection: ManagedSshConnection, cols: number, rows: number, signal?: AbortSignal): Promise<ClientChannel> {
  return openSshChannel(connection.client, connection.profile.connectTimeoutMs, done => connection.client.shell({ term: connection.profile.terminalType, cols, rows }, done), signal)
}

function normalizeSignal(signal: string | undefined): NodeJS.Signals | null {
  if (signal === undefined) return null
  const normalized = signal.startsWith('SIG') ? signal : `SIG${signal}`
  return normalized as NodeJS.Signals
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? Math.floor(value) : min))
}
