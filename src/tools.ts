import type { TerminalSignal } from '@deepseek-ai/dsh-terminal'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { executeSshCommand } from './exec.js'
import { sessionDirectory, setSessionDirectory } from './directory.js'
import { ForwardManager } from './forwards.js'
import { SshConnector } from './connector.js'
import { SshStore } from './store.js'
import { AiTerminalManager, type SshTerminalSession } from './terminal.js'
import { registerFileTransferTools } from './file-transfer-tools.js'
import { RemoteFileSystems } from './remote-file-systems.js'
import { FileTransferManager } from './file-transfer-manager.js'
import { registerTemporaryAccess } from './temporary-access.js'
import { sshEntry, sshOperation } from './tool-entry.js'
import {profileCreationTools} from './profile-tools.js'
import type {SshCredentialVault} from './credentials.js'
import {commandAuthorized} from './chat-authorization.js'
import { canAskNativeAuthorization, confirmTerminalPassword, type NativeUserQuestions } from './authorization-question.js'

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

const APPROVAL_TOOLS = new Set(['ssh_exec', 'ssh_terminal_open', 'ssh_terminal_send', 'ssh_terminal_signal', 'ssh_forward_start', 'ssh_forward_stop'])
export function registerSshTools(ctx: Context, store: SshStore, connector: SshConnector, forwards: ForwardManager, terminals: AiTerminalManager, files?: RemoteFileSystems, transfers?: FileTransferManager, credentials?:SshCredentialVault): () => void {
  const tools: ToolDefinition[] = [
    listTool(store),
    cwdTool(store, connector),
    execTool(store, connector),
    terminalOpenTool(store, terminals),
    terminalSendTool(ctx, store, terminals, credentials),
    terminalReadTool(store, terminals),
    terminalSignalTool(store, terminals),
    terminalCloseTool(store, terminals),
    forwardListTool(store, forwards),
    forwardStartTool(store, forwards),
    forwardStopTool(store, forwards),
  ]
  const operations = new Map<string, ToolDefinition>(tools.map(tool => [tool.name, tool]))
  const register = (tool: ToolDefinition): (() => void) => { operations.set(tool.name, tool); return () => { operations.delete(tool.name) } }
  const disposers = [registerTemporaryAccess(ctx, store, connector, register)]
  if(credentials)for(const definition of profileCreationTools(store,credentials))disposers.push(register(definition))

  const disposeApproval = ctx.on('tools/pre-execute', async (exec, next) => {
    const operation = sshOperation(exec)
    if (!APPROVAL_TOOLS.has(operation.name)) return next()
    const sessionId = exec.agent?.session.id
    if (sessionId === undefined) return next()
    const injection = store.injection(sessionId)
    if (injection?.requireCommandApproval !== true) return next()
    const args=operation.arguments as {profileId?:string;terminalId?:string}|undefined
    const profileId=args?.profileId??(args?.terminalId?terminals.activity(sessionId).find(item=>item.terminalId===args.terminalId)?.profileId:undefined)
    const profile=profileId?store.profile(profileId):undefined
    if(operation.name.startsWith('ssh_')&&!operation.name.startsWith('ssh_forward_')&&profile&&commandAuthorized(injection,profile))return next()
    return { kind: 'ask', reason: `SSH access to an injected remote host was requested by ${operation.name}.` }
  })
  const disposeVisibility = installModeToolVisibility(ctx, store)
  const disposeFileTools = files === undefined || transfers === undefined ? () => {} : registerFileTransferTools(ctx, store, files, transfers, register)
  disposers.push(ctx.tools.register(sshEntry(store, operations)))
  return () => {
    disposeFileTools()
    disposeVisibility()
    disposeApproval()
    for (const dispose of disposers.reverse()) dispose()
  }
}

function listTool(store: SshStore): ToolDefinition {
  return tool('ssh_list', 'List SSH connections explicitly injected into this DSH conversation. It never reveals credentials or non-injected hosts.', {}, async (_args, exec) => {
    const injection = requireInjection(store, exec)
    const profiles = injection.profileIds.map(id => store.profile(id)).filter(item => item !== undefined).map(profile => ({
      id: profile.id, name: profile.name, host: profile.host, port: profile.port, username: profile.username,
      ...(profile.group === undefined ? {} : { group: profile.group }),
      tags: profile.tags, permission: injection.permission, cwd: sessionDirectory(injection, profile.id),
      ...(injection.permission === 'terminal' && !store.subagents.has(injection.sessionId) && store.terminalCredential(profile) ? { terminalCredentialConfigured: true } : {}),
      mountedDirectories: store.remoteProjects(profile.id).filter(project => (injection.mountedProjectIds?.[profile.id] ?? [injection.workingProjectIds[profile.id]]).includes(project.id)).map(({ id, name, path }) => ({ id, name, path })),
    }))
    return json({ sessionId: injection.sessionId, profiles })
  }, true)
}

function cwdTool(store: SshStore, connector: SshConnector): ToolDefinition {
  return tool('ssh_set_cwd', 'Set and verify the working directory used by subsequent ssh_exec and ssh_terminal_open calls for one injected connection in this conversation.', {
    profileId: { type: 'string', required: true, description: 'Exact injected profile id returned by ssh_list.' },
    cwd: { type: 'string', required: true, description: 'Remote directory path. Supports absolute paths and paths under ~.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const profileId = string(args.profileId, 'profileId', 100)
    requireProfile(store, exec, profileId, 'any')
    const sessionId = exec.agent!.session.id
    const cwd = await setSessionDirectory(store, connector, sessionId, profileId, rawString(args.cwd, 'cwd', 4096), exec.signal)
    return json({ profileId, cwd })
  })
}

function execTool(store: SshStore, connector: SshConnector): ToolDefinition {
  return tool('ssh_exec', 'Run one non-interactive command only when this conversation is injected in exec mode. This tool is not for file upload, download, or transfer; use the dedicated file_* tools or direct the user to SSH → 文件传输. If ssh_list reports terminal permission, use ssh_terminal_open and ssh_terminal_send instead so activity remains visible.', {
    profileId: { type: 'string', required: true, description: 'Exact injected profile id returned by ssh_list.' },
    command: { type: 'string', required: true, description: 'Command to execute on the remote host.' },
    timeoutMs: { type: 'integer', description: 'Optional timeout between 1000 and 300000 milliseconds.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const profileId = string(args.profileId, 'profileId', 100)
    const injection = requireInjection(store, exec)
    requireProfile(store, exec, profileId, 'exec')
    const settings = store.settings()
    const timeout = optionalInteger(args.timeoutMs, 'timeoutMs', 1000, 300_000) ?? settings.defaultCommandTimeoutMs
    return json(await executeSshCommand(connector, profileId, string(args.command, 'command', 100_000), timeout, settings.maxOutputChars, exec.signal, sessionDirectory(injection, profileId), store.profile(profileId)?.rawCommand === true))
  })
}

function terminalOpenTool(store: SshStore, terminals: AiTerminalManager): ToolDefinition {
  return tool('ssh_terminal_open', 'Open or reuse an interactive terminal on an SSH connection injected with terminal permission. Do not open a terminal for file upload, download, or transfer; use the dedicated file_* tools or direct the user to SSH → 文件传输. Repeated calls for the same conversation, connection, and working directory are idempotent; exited duplicates are removed automatically. Returns an owner-scoped terminal id and whether it was reused.', {
    profileId: { type: 'string', required: true, description: 'Exact injected profile id returned by ssh_list.' },
    name: { type: 'string', description: 'Optional terminal display name.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const profileId = string(args.profileId, 'profileId', 100)
    const injection = requireInjection(store, exec)
    const owner = requireProfile(store, exec, profileId, 'terminal')
    const name = args.name === undefined ? undefined : string(args.name, 'name', 80)
    return json(await terminals.create(owner.session.id, profileId, sessionDirectory(injection, profileId), name, exec.signal))
  })
}

const privateInputHint = 'Password detection is advisory. Check the task, destination and program before using a secret. For authorized password input, prefer ssh_terminal_send with useTerminalCredential=true and no text for a configured preset. For one password explicitly provided by the user for this task, choose sensitive=true. DSH may retain raw tool arguments. Never print secrets, embed them in commands or retry a rejected password automatically.'

function terminalResult(session: SshTerminalSession, result: object): string {
  const prompt = session.inputPrompt
  if (prompt?.kind === 'verification-code') {
    return json({ ...result, verificationCodePrompt: true, next: 'A verification code is requested. Never use a stored password here. Only use sensitive=true with a code explicitly provided for this task.' })
  }
  return json(prompt ? { ...result, passwordPrompt: true, next: privateInputHint } : result)
}

async function sendPresetPassword(ctx: Context, store: SshStore, terminals: AiTerminalManager,
  credentials: SshCredentialVault | undefined, exec: ToolRunContext, terminalId: string) {
  const owner = requireTerminalInjection(store, exec)
  const sessionId = owner.session.id
  if (!credentials || owner.session.header?.origin === 'subagent' || store.subagents.has(sessionId)) {
    throw new Error('Preset passwords require the owning user session')
  }
  const session = terminals.get(sessionId, terminalId)
  const prompt = session.inputPrompt
  if (!prompt) throw new Error('No active password prompt in this terminal')
  if (prompt.kind !== 'password') throw new Error('A stored password cannot be sent to a verification code prompt')
  const entry = store.terminalCredentialForConnection(session.profile)
  if (!entry) throw new Error('No dedicated terminal password is assigned to this verified host')
  const questions = ctx.get('userQuestions' as never) as NativeUserQuestions | undefined
  if (typeof questions?.ask !== 'function' || !canAskNativeAuthorization(owner.session.snapshotEvents(), questions)) {
    throw new Error('This channel cannot confirm preset terminal input')
  }
  const vaultRevision = credentials.revision()
  const { username, host, port } = session.profile
  const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(120_000)])
  const approved = await confirmTerminalPassword(questions, owner, `${username}@${host}:${port} · ${terminalId}`, entry.name, signal)
  if (!approved) return

  // Check both sides of the asynchronous vault read. No await between the
  // last check and the terminal write, even if another UI has taken over.
  const recheck = () => {
    signal.throwIfAborted()
    requireProfile(store, exec, session.profile.id, 'terminal')
    const current = store.terminalCredentialForConnection(session.profile)
    if (terminals.get(sessionId, terminalId) !== session || session.inputPrompt?.revision !== prompt.revision
      || current?.bindingId !== entry.bindingId || current.id !== entry.id || current.updatedAt !== entry.updatedAt
      || credentials.revision() !== vaultRevision) {
      throw new Error('Terminal, password prompt or assignment changed. No input was sent.')
    }
  }
  recheck()
  const { password } = await credentials.readEntry(entry.id)
  recheck()
  if (!password) throw new Error('Assigned credential has no password')
  return terminals.send(sessionId, terminalId, { text: password, submit: true, sensitive: true, signal: exec.signal })
}

function terminalSendTool(ctx: Context, store: SshStore, terminals: AiTerminalManager, credentials?: SshCredentialVault): ToolDefinition {
  return tool('ssh_terminal_send', 'Send text to an owned SSH terminal and wait until output becomes idle, the command exits, or timeout is reached. ' + privateInputHint, {
    terminalId: { type: 'string', required: true },
    text: { type: 'string', description: 'Required unless using the configured terminal credential.' },
    sensitive: { type: 'boolean', description: 'Opt in to masking a single user-provided password in SSH activity and its immediate echo. Requires a password prompt. DSH may retain tool arguments.' },
    useTerminalCredential: { type: 'boolean', description: 'Use the dedicated preset assigned to this host with one-time user confirmation. Omit text. Never uses the SSH login credential.' },
    submit: { type: 'boolean', description: 'Append Enter after text. Defaults to true.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const owner = requireTerminalInjection(store, exec)
    const terminalId = string(args.terminalId, 'terminalId', 200)
    const sessionId = owner.session.id
    const session = terminals.get(sessionId, terminalId)
    const preset = args.useTerminalCredential === true
    if (preset && (args.text !== undefined || args.submit === false || args.sensitive === false)) {
      throw new Error('Omit text and keep Enter and masking enabled when using the assigned password')
    }
    if ((preset || args.sensitive === true) && !store.terminalMatchesProfile(session.profile)) {
      throw new Error('The host or account changed. Reopen the terminal before sending sensitive input.')
    }
    const result = preset
      ? await sendPresetPassword(ctx, store, terminals, credentials, exec, terminalId)
      : await terminals.send(sessionId, terminalId, {
        text: rawString(args.text, 'text', 100_000), submit: args.submit !== false, signal: exec.signal, sensitive: args.sensitive === true,
      })
    if (!result) return json({ inputWritten: false, cancelled: true })
    return terminalResult(session, result)
  })
}

function terminalReadTool(store: SshStore, terminals: AiTerminalManager): ToolDefinition {
  return tool('ssh_terminal_read', 'Read bounded scrollback from an owned SSH terminal.', {
    terminalId: { type: 'string', required: true },
    offset: { type: 'integer' },
    count: { type: 'integer' },
  }, async (raw, exec) => {
    const args = object(raw)
    const owner = requireTerminalInjection(store, exec)
    const session = terminals.get(owner.session.id, string(args.terminalId, 'terminalId', 200))
    const result = session.read({
      ...args.offset === undefined ? {} : { offset: integer(args.offset, 'offset', 0, 1_000_000) },
      ...args.count === undefined ? {} : { count: integer(args.count, 'count', 1, 2000) },
    })
    return terminalResult(session, result)
  }, true)
}

function terminalSignalTool(store: SshStore, terminals: AiTerminalManager): ToolDefinition {
  return tool('ssh_terminal_signal', 'Write a conventional PTY control key: SIGINT=Ctrl-C, SIGQUIT=Ctrl-\\, SIGTSTP=Ctrl-Z. Returns inputWritten, NOT verified signal delivery or a PGID. Raw mode/custom stty can change handling. SIGTERM/SIGKILL/SIGHUP are unsupported; use ssh_terminal_close to close a session.', {
    terminalId: { type: 'string', required: true },
    signal: { type: 'string', required: true, enum: ['SIGINT', 'SIGQUIT', 'SIGTSTP'] },
  }, async (raw, exec) => {
    const args = object(raw)
    const owner = requireTerminalInjection(store, exec)
    const signal = string(args.signal, 'signal', 16) as TerminalSignal
    return json(await terminals.get(owner.session.id, string(args.terminalId, 'terminalId', 200)).sendControlSignal(signal))
  })
}

function terminalCloseTool(store: SshStore, terminals: AiTerminalManager): ToolDefinition {
  return tool('ssh_terminal_close', 'Close an owned SSH terminal.', { terminalId: { type: 'string', required: true } }, async (raw, exec) => {
    const owner = requireTerminalInjection(store, exec)
    const args = object(raw)
    return json({ closed: await terminals.close(owner.session.id, string(args.terminalId, 'terminalId', 200)) })
  })
}

function forwardListTool(store: SshStore, forwards: ForwardManager): ToolDefinition {
  return tool('ssh_forward_list', 'List port-forward rules belonging to SSH connections injected into this conversation.', {}, async (_raw, exec) => {
    const injection = requireInjection(store, exec)
    const statuses = new Map(forwards.list().map(item => [item.ruleId, item]))
    const rules = store.forwards().filter(rule => injection.profileIds.includes(rule.profileId)).map(rule => ({ ...rule, status: statuses.get(rule.id) }))
    return json({ rules })
  }, true)
}

function forwardStartTool(store: SshStore, forwards: ForwardManager): ToolDefinition {
  return tool('ssh_forward_start', 'Start an existing port-forward rule whose SSH profile is injected into this conversation. Public binds remain subject to plugin policy.', {
    ruleId: { type: 'string', required: true },
  }, async (raw, exec) => {
    const ruleId = string(object(raw).ruleId, 'ruleId', 100)
    requireForward(store, exec, ruleId)
    return json(await forwards.start(ruleId))
  })
}

function forwardStopTool(store: SshStore, forwards: ForwardManager): ToolDefinition {
  return tool('ssh_forward_stop', 'Stop a running port-forward rule whose SSH profile is injected into this conversation.', {
    ruleId: { type: 'string', required: true },
  }, async (raw, exec) => {
    const ruleId = string(object(raw).ruleId, 'ruleId', 100)
    requireForward(store, exec, ruleId)
    return json(await forwards.stop(ruleId))
  })
}

function tool(
  name: string,
  description: string,
  properties: ParameterSchemaSpec,
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>,
  concurrencySafe = false,
): ToolDefinition {
  return defineTool({
    name, description,
    parameters: properties,
    output: textOutput,
    execute: (args, exec) => execute(args, exec),
    isConcurrencySafe: () => concurrencySafe,
    presentCall: args => ({ card: 'terminal', title: presentTitle(name, args) }),
  })
}

function presentTitle(name: string, value: unknown): string {
  const args = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  if (name === 'ssh_exec' && typeof args.command === 'string') return args.command
  if (typeof args.profileId === 'string') return `${name} · ${args.profileId}`
  return name
}

function requireInjection(store: SshStore, exec: ToolRunContext) {
  const sessionId = exec.agent?.session.id
  if (sessionId === undefined) throw new Error('SSH tools require an owning DSH session')
  const injection = store.injection(sessionId)
  if (injection === undefined || injection.profileIds.length === 0) throw new Error('No SSH connection is injected into this DSH session. Ask the user to open 远端 and inject one.')
  return injection
}

function requireTerminalInjection(store: SshStore, exec: ToolRunContext) {
  const injection = requireInjection(store, exec)
  if (injection.permission !== 'terminal') throw new Error('This session injection permits one-shot commands but not interactive terminals')
  if (exec.agent === undefined) throw new Error('SSH tools require an owning agent')
  return exec.agent
}

function requireProfile(store: SshStore, exec: ToolRunContext, profileId: string, permission: 'exec' | 'terminal' | 'any') {
  const injection = requireInjection(store, exec)
  if (!injection.profileIds.includes(profileId)) throw new Error('The requested SSH profile is not injected into this DSH session')
  if (permission === 'exec' && injection.permission !== 'exec') throw new Error('This session uses terminal control. Open an SSH terminal and send the command there instead of using ssh_exec')
  if (permission === 'terminal' && injection.permission !== 'terminal') throw new Error('This session injection permits one-shot commands but not interactive terminals')
  if (exec.agent === undefined) throw new Error('SSH tools require an owning agent')
  return exec.agent
}

function installModeToolVisibility(ctx: Context, store: SshStore): () => void {
  const attached = new Map<Agent, () => void>()
  const inheritance = new Map<string, Promise<void>>()
  const ensureInheritedAccess = (agent: Agent): Promise<void> => {
    const childSessionId = String(agent.session.id)
    const current = inheritance.get(childSessionId)
    if (current !== undefined) return current
    const parentSessionId = agent.session.header?.origin === 'subagent' ? undefined : agent.session.header?.parentSession
    if (parentSessionId === undefined) return Promise.resolve()
    const operation = store.inheritInjection(String(parentSessionId), childSessionId)
      .then(inherited => {
        if (inherited) ctx.logger.info(`dsh-ssh: inherited session access ${String(parentSessionId)} -> ${childSessionId}`)
      })
      .finally(() => { inheritance.delete(childSessionId) })
    inheritance.set(childSessionId, operation)
    return operation
  }
  const attach = (agent: Agent): void => {
    if (attached.has(agent)) return
    const dispose = agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      await ensureInheritedAccess(agent)
      const result = await next()
      const access = store.injection(agent.session.id)
      applyModeToolVisibility(result, access?.profileIds.length ? access.permission : undefined, agent.session.header?.origin === 'subagent', !!access?.fileEndpointIds.length)
      return result
    })
    attached.set(agent, dispose)
    void ensureInheritedAccess(agent).catch(error => {
      ctx.logger.warn(`dsh-ssh: failed to inherit access for session ${String(agent.session.id)}: ${String(error)}`)
    })
  }
  for (const agent of ctx.agents.list()) attach(agent)
  const disposeCreated = ctx.on('agent/created', ({ agent }) => { attach(agent); return undefined })
  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    attached.get(agent)?.()
    attached.delete(agent)
  })
  return () => {
    disposeDisposed()
    disposeCreated()
    for (const dispose of attached.values()) dispose()
    attached.clear()
    inheritance.clear()
  }
}

function applyModeToolVisibility(assembly: PromptPresentation, permission: 'exec' | 'terminal' | undefined, child: boolean, files: boolean): void {
  const unmounted = child ? 'no mounted SSH host; check existing task access with ssh_request_temporary_access before reporting missing access to the parent' : 'no mounted host; temporary access requires current human consent'
  const delegation = child ? ' Use ssh_list for mounted hosts and working directories when available. Use only your own terminal IDs. Do not request new permissions in a child session.' : ''
  const password = permission === 'terminal' && !child ? ' ' + privateInputHint : ''
  assembly.contexts.push({
    name: 'dsh-ssh:permission-mode',
    text: `Use the ssh entry for all SSH and FTP/SFTP operations: list → describe → call. Operation names are not standalone tools. Current SSH mode: ${permission === 'terminal' ? 'terminal control; keep the returned terminalId for subsequent send/read operations' : permission === 'exec' ? 'one-shot commands' : unmounted}. Discovery never grants access.${delegation}${password}${child && files ? ' Use file_endpoint_list for granted SFTP/FTP endpoints.' : ''}`,
  })
}

function requireForward(store: SshStore, exec: ToolRunContext, ruleId: string): void {
  const rule = store.forward(ruleId)
  if (rule === undefined) throw new Error('Port-forward rule was not found')
  requireProfile(store, exec, rule.profileId, 'terminal')
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('arguments must be an object')
  return value as Record<string, unknown>
}

function string(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw new Error(`${name} must be a non-empty string with at most ${max} characters`)
  return value.trim()
}

function rawString(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${name} must be a string with at most ${max} characters`)
  return value
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`)
  return value
}

function optionalInteger(value: unknown, name: string, min: number, max: number): number | undefined {
  return value === undefined ? undefined : integer(value, name, min, max)
}

function json(value: unknown): string { return JSON.stringify(value, null, 2) }
