import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptAssembly, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { TransferConflictPolicy } from './file-transfer-manager.js'
import { FileTransferManager } from './file-transfer-manager.js'
import { RemoteFileSystems } from './remote-file-systems.js'
import { SshStore } from './store.js'
import { SessionFileDownloads } from './session-file-download.js'
import { SessionFileUploads } from './session-file-upload.js'
import { canTransferFiles, requiresFileApproval, TRANSFER_TOOL_NAMES } from './file-access-policy.js'
import { createRemoteDirectory, parseDirectoryCreateRequest } from './remote-entry-operations.js'
import { sshOperation, type RegisterOperation } from './tool-entry.js'

const FILE_TOOL_NAMES = new Set(['file_endpoint_list', 'file_directory_list', 'file_transfer_status', ...TRANSFER_TOOL_NAMES])
const approvalReasons = new Map([
  ['file_directory_create', 'Create one folder in an authorized remote directory.'],
  ['file_transfer_start', 'The conversation requested a remote file transfer between authorized endpoints.'],
  ['file_download_to_local', 'Download an authorized remote file into the current DSH session directory.'],
  ['file_upload_from_local', 'Upload a file from the current DSH session directory to an authorized remote endpoint.'],
])
const output = { schema: { type: 'string' as const }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }] }

const DOWNLOAD_USAGE = 'Before calling file_download_to_local, determine that the task actually requires a saved local copy of this file. This tool saves remote bytes to disk; it is not a remote content-reading tool. Merely viewing, searching, or checking remote file contents is not a reason to download. If authorized remote access can satisfy that need without a local copy, do not download. Available transfer permission alone does not establish a need to download. Assess necessity before invoking the tool; this does not add a user-confirmation step or change existing approval policy.'

export function registerFileTransferTools(ctx: Context, store: SshStore, files: RemoteFileSystems, transfers: FileTransferManager, register?: RegisterOperation): () => void {
  const downloads = new SessionFileDownloads(files, () => store.settings().sftpDownloadConcurrency)
  const uploads = new SessionFileUploads(files, () => store.settings().sftpUploadConcurrency)
  const definitions = [endpointListTool(store, files), directoryListTool(store, files), directoryCreateTool(store, files), transferStartTool(store, transfers), transferStatusTool(store, transfers), transferCancelTool(store, transfers), downloadTool(store, downloads), uploadTool(store, uploads)]
  const disposers = definitions.map(definition => register ? register(definition) : ctx.tools.register(definition,{when:({agent})=>{const injection=store.injection(agent.session.id);const view={tools:[definition],sections:[],contexts:[],variables:{}};applyVisibility(view,injection);return view.tools.length>0}}))
  const disposeApproval = ctx.on('tools/pre-execute', async (exec, next) => {
    const operation = sshOperation(exec)
    const reason = approvalReasons.get(operation.name)
    if (!reason) return next()
    const injection = exec.agent === undefined ? undefined : store.injection(exec.agent.session.id)
    if (!injection) return next()
    const args = operation.arguments as Record<string, unknown> | undefined
    const ids = [args?.endpointId, args?.sourceEndpointId, args?.destinationEndpointId].filter((id): id is string => typeof id === 'string').map(id => id.trim())
    if (ids.length ? !ids.some(id => requiresFileApproval(injection, id)) : injection.requireFileApproval !== true) return next()
    return { kind: 'ask', reason }
  })
  const disposeVisibility = register ? () => {} : installVisibility(ctx, store)
  return () => { uploads.close(); downloads.close(); disposeVisibility(); disposeApproval(); for (const dispose of disposers.reverse()) dispose() }
}

function uploadTool(store: SshStore, uploads: SessionFileUploads): ToolDefinition {
  return tool('file_upload_from_local', 'Upload one regular file from the current DSH session directory to an authorized FTP/FTPS/SFTP directory. localPath must be relative to the session directory, not the browser computer. Requires file transfer permission; approval policy applies. Streams without a fixed file-size limit; stops after 5 minutes without progress. No overwrite. Returns remotePath only after saving. Prefer this over shell/encoding/temporary servers.', {
    endpointId: { type: 'string', required: true },
    localPath: { type: 'string', required: true, description: 'Relative file path within the DSH session directory.' },
    remoteDirectory: { type: 'string', required: true },
    remoteName: { type: 'string', description: 'Optional filename, no directory separators.' },
  }, async (raw, exec) => {
    const args = object(raw), endpointId = text(args.endpointId, 'endpointId', 110)
    const owner = requireEndpoint(store, exec, endpointId, true)
    const sessionDirectory = owner.session.header.cwd
    if (!sessionDirectory) throw new Error('当前会话没有本地工作目录')
    const assertAllowed = (): void => {
      requireEndpoint(store, exec, endpointId, true)
      if (owner.session.header.cwd !== sessionDirectory) throw new Error('会话目录已更新，请重试')
    }
    return json(await uploads.upload({ endpointId, sessionDirectory, localPath: rawText(args.localPath, 'localPath', 4096), remoteDirectory: rawText(args.remoteDirectory, 'remoteDirectory', 4096), ...(args.remoteName === undefined ? {} : { remoteName: rawText(args.remoteName, 'remoteName', 255) }) }, exec.signal, assertAllowed))
  })
}

function downloadTool(store: SshStore, downloads: SessionFileDownloads): ToolDefinition {
  return tool('file_download_to_local', `${DOWNLOAD_USAGE} Download one file from an authorized FTP, FTPS or SFTP endpoint into the current DSH session directory. Default: preserve the remote filename directly in that directory. Optional localPath is relative to the session directory; its parent must already exist. Never overwrite existing files. Returns the actual saved localPath only after completion. This is DSH-host local storage, NOT the browser Downloads folder. Requires file transfer permission/approval. Streams without a fixed file-size limit; stops after 5 minutes without progress. Cancellation/failure removes staging data. Directory download is not supported.`, {
    endpointId: { type: 'string', required: true, description: 'Exact authorized endpoint id from file_endpoint_list.' },
    remotePath: { type: 'string', required: true, description: 'Remote file path, not a directory.' },
    localPath: { type: 'string', description: 'Optional relative filename/path under the current session directory. Defaults to the remote filename. Parent directory must exist.' },
  }, async (raw, exec) => {
    const args = object(raw), endpointId = text(args.endpointId, 'endpointId', 110)
    const owner = requireEndpoint(store, exec, endpointId, true)
    const sessionDirectory = owner.session.header.cwd
    if (!sessionDirectory) throw new Error('当前会话没有本地工作目录，不能下载')
    const assertAllowed = (): void => {
      requireEndpoint(store, exec, endpointId, true)
      if (owner.session.header.cwd !== sessionDirectory) throw new Error('会话目录已更新，请重新下载')
    }
    return json(await downloads.download({ endpointId, remotePath: rawText(args.remotePath, 'remotePath', 4096), sessionDirectory,
      ...(args.localPath === undefined ? {} : { localPath: rawText(args.localPath, 'localPath', 4096) }) }, exec.signal, assertAllowed))
  })
}

function endpointListTool(store: SshStore, files: RemoteFileSystems): ToolDefinition {
  return tool('file_endpoint_list', 'List remote file endpoints explicitly authorized for this DSH conversation. Credentials and unauthorized endpoints are never returned.', {}, async (_raw, exec) => {
    const injection = requireFileInjection(store, exec)
    const endpoints = injection.fileEndpointIds.flatMap(id => {
      const endpoint = files.endpoint(id)
      return endpoint ? [{ ...endpoint, permission: canTransferFiles(injection, id) ? 'transfer' : 'browse', requireFileApproval: requiresFileApproval(injection, id) }] : []
    })
    const transfer = endpoints.some(endpoint => endpoint.permission === 'transfer')
    return json({ permission: endpoints.every(endpoint => endpoint.permission === 'transfer') ? 'transfer' : transfer ? 'mixed' : 'browse', allowLocalUpload: transfer, allowLocalDownload: transfer, endpoints })
  }, true)
}

function directoryListTool(store: SshStore, files: RemoteFileSystems): ToolDefinition {
  return tool('file_directory_list', 'List one directory on an authorized FTP, FTPS, or SFTP endpoint.', {
    endpointId: { type: 'string', required: true, description: 'Exact endpoint id returned by file_endpoint_list.' },
    path: { type: 'string', required: true, description: 'Remote directory path.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const endpointId = text(args.endpointId, 'endpointId', 110)
    requireEndpoint(store, exec, endpointId, false)
    const session = await files.connect(endpointId, exec.signal)
    try { return json(await session.list(rawText(args.path, 'path', 4096), exec.signal)) } finally { session.close() }
  }, true)
}

function directoryCreateTool(store: SshStore, files: RemoteFileSystems): ToolDefinition {
  return tool('file_directory_create', 'Create one folder inside an existing FTP, FTPS or SFTP directory. Requires transfer permission and follows the endpoint approval policy. Fails if a file or folder already exists. Returns the created path.', {
    endpointId: { type: 'string', required: true, description: 'Exact authorized endpoint id from file_endpoint_list.' },
    directory: { type: 'string', required: true, description: 'Existing parent directory on this endpoint.' },
    name: { type: 'string', required: true, description: 'One folder name without path separators or leading or trailing whitespace.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const endpointId = text(args.endpointId, 'endpointId', 110)
    const authorize = (): void => { requireEndpoint(store, exec, endpointId, true) }
    authorize()
    const request = parseDirectoryCreateRequest(args)
    const session = await files.connect(endpointId, exec.signal)
    try {
      const created = await createRemoteDirectory(session, request, exec.signal, authorize)
      return json({ endpointId, ...created })
    } finally { session.close() }
  })
}

function transferStartTool(store: SshStore, transfers: FileTransferManager): ToolDefinition {
  return tool('file_transfer_start', 'Preferred tool for copying files between two authorized FTP, FTPS, or SFTP endpoints. Never replace it with an SSH command, temporary HTTP server, open port, base64 stream, or terminal pipe. Use fail as the default conflict policy unless the user explicitly chose another policy.', {
    sourceEndpointId: { type: 'string', required: true },
    sourcePaths: { type: 'array', required: true, items: { type: 'string' }, description: 'One to 100 source paths.' },
    destinationEndpointId: { type: 'string', required: true },
    destinationDirectory: { type: 'string', required: true },
    conflictPolicy: { type: 'string', enum: ['fail', 'skip', 'overwrite', 'rename'], description: 'Defaults to fail.' },
  }, async (raw, exec) => {
    const args = object(raw)
    const sourceEndpointId = text(args.sourceEndpointId, 'sourceEndpointId', 110)
    const destinationEndpointId = text(args.destinationEndpointId, 'destinationEndpointId', 110)
    const owner = requireEndpoint(store, exec, sourceEndpointId, true)
    requireEndpoint(store, exec, destinationEndpointId, true)
    if (!Array.isArray(args.sourcePaths) || args.sourcePaths.length < 1 || args.sourcePaths.length > 100) throw new Error('sourcePaths must contain 1-100 paths')
    const conflict = args.conflictPolicy === undefined ? 'fail' : text(args.conflictPolicy, 'conflictPolicy', 16)
    if (conflict !== 'fail' && conflict !== 'skip' && conflict !== 'overwrite' && conflict !== 'rename') throw new Error('invalid conflictPolicy')
    const leases = [sourceEndpointId, destinationEndpointId]
      .map(id => store.subagents?.signal(owner.session.id, id)).filter(signal => signal !== undefined)
    return json(transfers.start(owner.session.id, {
      sourceEndpointId, sourcePaths: args.sourcePaths.map((value, index) => rawText(value, `sourcePaths[${index}]`, 4096)),
      destinationEndpointId, destinationDirectory: rawText(args.destinationDirectory, 'destinationDirectory', 4096), conflictPolicy: conflict as TransferConflictPolicy,
    }, leases.length ? AbortSignal.any(leases) : undefined))
  })
}

function transferStatusTool(store: SshStore, transfers: FileTransferManager): ToolDefinition {
  return tool('file_transfer_status', 'Read the current state and progress of a file transfer owned by this conversation.', {
    jobId: { type: 'string', required: true },
  }, async (raw, exec) => json(transfers.get(text(object(raw).jobId, 'jobId', 200), requireFileInjection(store, exec).sessionId)), true)
}

function transferCancelTool(store: SshStore, transfers: FileTransferManager): ToolDefinition {
  return tool('file_transfer_cancel', 'Stop a queued or running file transfer owned by this conversation, close its endpoint connections, and return the confirmed final job state. cancelled is true only when that state is cancelled.', {
    jobId: { type: 'string', required: true },
  }, async (raw, exec) => {
    const injection = requireFileInjection(store, exec)
    if (!injection.fileEndpointIds.some(id => canTransferFiles(injection, id))) throw new Error('This session only permits remote file browsing')
    const job = await transfers.cancelAndWait(text(object(raw).jobId, 'jobId', 200), injection.sessionId)
    return json({ cancelled: job.state === 'cancelled', state: job.state, job })
  })
}

function tool(name: string, description: string, properties: ParameterSchemaSpec, execute: (args: unknown, exec: ToolRunContext) => Promise<string>, concurrencySafe = false): ToolDefinition {
  return defineTool({
    name, description, parameters: properties, output,
    execute: (args, exec) => execute(args, exec),
    isConcurrencySafe: () => concurrencySafe, presentCall: args => ({ card: 'terminal', title: presentTitle(name, args) }),
  })
}

function requireFileInjection(store: SshStore, exec: ToolRunContext) {
  const sessionId = exec.agent?.session.id
  if (sessionId === undefined) throw new Error('Remote file tools require an owning DSH session')
  const injection = store.injection(sessionId)
  if (injection === undefined || injection.fileEndpointIds.length === 0) throw new Error('No remote file endpoint is authorized for this DSH session')
  return injection
}

function requireEndpoint(store: SshStore, exec: ToolRunContext, endpointId: string, transfer: boolean) {
  const injection = requireFileInjection(store, exec)
  if (!injection.fileEndpointIds.includes(endpointId)) throw new Error('The requested file endpoint is not authorized for this DSH session')
  if (transfer && !canTransferFiles(injection, endpointId)) throw new Error('This session only permits remote file browsing for this endpoint')
  if (exec.agent === undefined) throw new Error('Remote file tools require an owning agent')
  return exec.agent
}

function installVisibility(ctx: Context, store: SshStore): () => void {
  const attached = new Map<Agent, () => void>()
  const attach = (agent: Agent): void => {
    if (attached.has(agent)) return
    attached.set(agent, agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const result = await next(); applyVisibility(result, store.injection(agent.session.id)); return result
    }))
  }
  for (const agent of ctx.agents.list()) attach(agent)
  const created = ctx.on('agent/created', ({ agent }) => { attach(agent); return undefined })
  const disposed = ctx.on('agent/disposed', ({ agent }) => { attached.get(agent)?.(); attached.delete(agent) })
  return () => { disposed(); created(); for (const dispose of attached.values()) dispose(); attached.clear() }
}

function applyVisibility(assembly: PromptPresentation & { tools?: PromptAssembly['tools'] }, injection: ReturnType<SshStore['injection']>): void {
  if (injection === undefined || (injection.fileEndpointIds ?? []).length === 0) { if (assembly.tools) assembly.tools = assembly.tools.filter(schema => !FILE_TOOL_NAMES.has(schema.name)); return }
  if (assembly.tools && !injection.fileEndpointIds.some(id => canTransferFiles(injection, id))) assembly.tools = assembly.tools.filter(schema => !TRANSFER_TOOL_NAMES.has(schema.name))
  assembly.contexts.push({
    name: 'dsh-ssh:file-access',
    text: `Remote file access is limited to authorized endpoints. Mounted SSH hosts automatically authorize their SFTP endpoints for browsing and transfer, with the host command-approval policy. FTP/FTPS permission: ${injection.filePermission}. Use file_endpoint_list for each endpoint's effective permission; do not apply SFTP permissions to FTP endpoints.
Use file_endpoint_list to discover authorized file endpoints, file_directory_list to list directories, file_directory_create to create one folder with transfer permission, and file_transfer_* to copy files between endpoints. Listing or reading remote contents is not file delivery and does not require downloading. Never guess endpoint ids or paths.
${DOWNLOAD_USAGE}
When a saved local copy is actually needed, file_download_to_local saves it in the current DSH session directory by default; report its returned localPath. Do not invent a sandbox URL or claim it was saved to the browser's Downloads folder.
Transfer permission includes file_upload_from_local and file_download_to_local within the current session directory. Endpoint restrictions and transfer approval still apply. Browser computer uploads must be selected by the user in 文件传输.
Never start an HTTP or other file server, open a temporary port, encode a file through a terminal, or invent another transport for file delivery.
For a download to the user's browser-local computer, do not run terminal commands: directly tell the user to select the file in SSH → 文件传输 and click “下载到本地”. The conversation tool cannot attach those remote bytes itself.
If the requested source or destination is not authorized, explain that directly instead of attempting a workaround.`,
  })
}

function presentTitle(name: string, value: unknown): string { const args = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}; return typeof args.sourceEndpointId === 'string' ? `${name} · ${args.sourceEndpointId}` : name }
function object(value: unknown): Record<string, unknown> { if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('arguments must be an object'); return value as Record<string, unknown> }
function text(value: unknown, name: string, max: number): string { if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw new Error(`${name} is invalid`); return value.trim() }
function rawText(value: unknown, name: string, max: number): string { if (typeof value !== 'string' || value.length < 1 || value.length > max || /[\0\r\n]/.test(value)) throw new Error(`${name} is invalid`); return value }
function json(value: unknown): string { return JSON.stringify(value, null, 2) }
