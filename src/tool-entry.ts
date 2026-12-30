import { defineTool, type ToolDefinition, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type { SshStore } from './store.js'
import { canTransferFiles, TRANSFER_TOOL_NAMES } from './file-access-policy.js'
import {PROFILE_CREATION_TOOLS} from './profile-tools.js'

export type RegisterOperation = (definition: ToolDefinition) => () => void
export const SSH_ENTRY = 'ssh'

/** Decode only this plugin's fixed dispatcher; discovery never asks for approval. */
export function sshOperation(exec: Pick<ToolExecution, 'name' | 'arguments'>): { name: string; arguments: unknown } {
  if (exec.name !== SSH_ENTRY) return exec
  const args = exec.arguments as Record<string, unknown> | undefined
  return args?.action === 'call' && typeof args.tool === 'string'
    ? { name: args.tool, arguments: args.arguments ?? {} } : { name: '', arguments: {} }
}

function allowed(name: string, access: ReturnType<SshStore['injection']>, delegated: boolean): boolean {
  if (delegated && name.startsWith('ssh_forward_')) return false
  if (name === 'ssh_request_temporary_access' || name === 'ssh_temporary_exec' || PROFILE_CREATION_TOOLS.has(name)) return true
  if (name.startsWith('file_')) {
    if (!access?.fileEndpointIds?.length) return false
    return !TRANSFER_TOOL_NAMES.has(name)
      || access.fileEndpointIds.some(id => canTransferFiles(access, id))
  }
  if (!access?.profileIds.length) return false
  if (name === 'ssh_exec') return access.permission === 'exec'
  if (name.startsWith('ssh_terminal_') || ['ssh_forward_start', 'ssh_forward_stop'].includes(name)) return access.permission === 'terminal'
  return true
}

export function sshEntry(store: SshStore, operations: ReadonlyMap<string, ToolDefinition>): ToolDefinition {
  return defineTool({
    name: SSH_ENTRY,
    description: 'SSH and FTP/SFTP single entry: list available operations, describe one operation to get its exact parameters, then call it. 新增 SSH 主机并存入密码库时用 ssh_profile_create，传 saveToVault=true 自动创建并引用。随后要求转存本会话刚新增的主机用 ssh_profile_save_to_vault。仅新增密码库条目用 ssh_credential_create。已有凭据用 profile.credentialId 引用。也可创建 FTP/FTPS 连接。Covers connection creation, saved-host discovery, authorized commands/terminals, temporary SSH access, port forwarding and file transfers. Use file_directory_create for new remote folders. Creating a connection saves it without granting session access. Never guess IDs or replace file transfer with shell servers/base64. Only download when a saved local copy is actually needed. When access is missing or native approvals block execution, use ssh_request_temporary_access. It adapts native Web/channel choices and falls back to message options: 1 mount, 2 temporary task access, 0 cancel. Do not ask separately or request the same consent twice. Mounting preserves inherited mounts and switches to independent configuration. Existing scope is reused. After mounting, follow the returned permission/tool: terminal mode uses ssh_terminal_open/send/read; exec mode uses ssh_exec. For interactive password prompts, describe ssh_terminal_send for the sensitive and useTerminalCredential options. All session permissions still apply.',
    parameters: {
      action: { type: 'string', enum: ['list', 'describe', 'call'], required: true },
      tool: { type: 'string', description: 'Exact operation name from list; required for describe/call.' },
      arguments: { type: 'object', additionalProperties: true, description: 'For call: parameters from describe, as a JSON object.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    isConcurrencySafe: args => args.action === 'list' || args.action === 'describe',
    presentCall: args => ({ card: 'terminal', title: `SSH · ${args.action === 'list' ? '操作目录' : args.action === 'describe' ? `操作说明 · ${args.tool ?? ''}` : args.tool ?? ''}` }),
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      if (!exec.agent) throw new Error('SSH requires an owning DSH session')
      const sessionId = exec.agent.session.id
      const access = store.injection(sessionId)
      const delegated = store.subagents?.has(sessionId) ?? false
      const visible = [...operations.values()].filter(tool => allowed(tool.name, access, delegated))
      if (args.action === 'list') return JSON.stringify({ operations: visible.map(tool => ({ name: tool.name, summary: tool.description.split(/\.\s/)[0] })), next: 'Use action=describe with a tool name, then action=call with its arguments. Unlisted operations require the relevant session access.' })
      if (!args.tool || !operations.has(args.tool)) throw new Error('Unknown SSH operation; use action=list first')
      const tool = operations.get(args.tool)!
      if (!visible.includes(tool)) throw new Error('Operation is not allowed by this session permission mode; use action=list or configure session access')
      if (args.action === 'describe') return JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })
      // Each operation was created with defineTool: its original schema is
      // validated again here, followed by live host/endpoint/owner checks.
      // The host gates the visible entry call; plugin approval hooks decode
      // this exact operation without replacing its registry-owned identity.
      // Bind in-flight calls to the affected endpoint, without interrupting unrelated hosts.
      const input = args.arguments as { profileId?: string; endpointId?: string } | undefined
      const id = tool.name.startsWith('file_') ? input?.endpointId : input?.profileId
      const lease = delegated && typeof id === 'string' && store.subagents.signal(sessionId, (tool.name.startsWith('file_') ? '' : 'sftp:') + id.trim())
      return String(await tool.execute(args.arguments ?? {}, lease ? { ...exec, signal: AbortSignal.any([exec.signal, lease]) } : exec))
    },
  })
}
