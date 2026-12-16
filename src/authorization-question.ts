import { randomUUID } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { pendingAuthorizationChoice, type AuthorizationChoice } from './chat-authorization.js'

export interface NativeUserQuestions {
  ask(request: {
    agent: unknown; signal: AbortSignal
    questions: Array<{
      id: string; header: string; question: string; detail: string
      options: Array<{ label: string; description: string }>; multiSelect: false
      intent?: { kind: 'approval'; approve: string; reject: string }
    }>
  }): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
  registerObserver?: unknown
}

/** A terminal can print a fake password prompt. Only a fresh user choice
 * may release a preset, even for a session with command approval disabled. */
export async function confirmTerminalPassword(service: NativeUserQuestions, agent: unknown, target: string, credential: string, signal: AbortSignal): Promise<boolean> {
  const id = 'ssh-terminal-password-' + randomUUID()
  const approve = '仅发送这一次'
  const reject = '取消'
  let result: Awaited<ReturnType<NativeUserQuestions['ask']>>
  try {
    result = await service.ask({ agent, signal, questions: [{
      id, header: 'SSH 终端密码', question: '向当前远程程序发送专用密码？',
      detail: `目标 ${target}，凭据「${credential}」。请先在远程活动中核对程序和提示，远程程序会收到密码。仅在确认可信时发送。`,
      options: [{ label: reject, description: '保留终端，不发送密码。' }, { label: approve, description: '插件输入密码并遮蔽终端中的原样回显。' }],
      multiSelect: false, intent: { kind: 'approval', approve, reject },
    }] })
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code === 'ASK_CANCELLED') return false
    if (code === 'NO_PROVIDER') throw new Error('This channel cannot confirm preset terminal input')
    throw error
  }
  signal.throwIfAborted()
  const answer = result?.answers?.[0]
  return result?.answers?.length === 1 && answer?.id === id && !answer.custom?.trim()
    && Array.isArray(answer.selected) && answer.selected.length === 1 && answer.selected[0] === approve
}

/** Native web input and channel routes with a question adapter can use the host seam.
 * Older Anywhere bridges have neither Web RPC provenance nor a question observer:
 * keep their choice in the message instead of opening an unrelated browser UI.
 */
export function canAskNativeAuthorization(events: readonly SessionEvent[], service: NativeUserQuestions): boolean {
  const message = [...events].reverse().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
  if (message?.type !== 'user/message') return false
  const origin = [...events].reverse().find(e => String(e.type) === 'plugin:dsh-partner/input-origin' && (e.data as unknown as { messageId?: string }).messageId === message.data.id)
  if (origin) {
    const data = origin.data as unknown as { channelId?: string; routeId?: string }
    return data.channelId === '@local' || typeof data.routeId === 'string' && data.routeId.length > 0
  }
  const source = message.data.source as unknown as { rpcId?: string; clientMessageId?: string }
  if (typeof source.clientMessageId === 'string') return typeof service.registerObserver === 'function'
  return typeof source.rpcId === 'string' || typeof service.registerObserver === 'function'
}

/** Only the host's returned answer can choose a mode; no model argument does. */
export async function askNativeAuthorization(service: NativeUserQuestions, agent: unknown, scope: string, signal: AbortSignal): Promise<AuthorizationChoice | undefined> {
  const id = 'ssh-access-' + randomUUID()
  const labels = ['挂载到当前会话', '临时授权本次任务', '取消']
  let result: Awaited<ReturnType<NativeUserQuestions['ask']>>
  try {
    result = await service.ask({ agent, signal, questions: [{ id, header: 'SSH 授权', question: '如何访问这台主机？', detail: scope,
      options: labels.map((label, index) => ({ label, description: [
        '保存到本会话；继承项目时保留现有挂载并切换为单独配置。',
        '只授权当前任务及其真实子任务和后台任务，不保存挂载。',
        '不授权、不连接。',
      ][index]! })), multiSelect: false }] })
  } catch (error) {
    if ((error as { code?: string })?.code === 'NO_PROVIDER') return undefined
    throw error
  }
  signal.throwIfAborted()
  if (!Array.isArray(result?.answers) || result.answers.length !== 1) return undefined
  const answer = result.answers[0]!
  if (answer.id !== id || !Array.isArray(answer.selected) || answer.selected.length > 1) return undefined
  if (answer.selected.length && answer.custom?.trim()) return undefined
  if (!answer.selected.length) return answer.custom?.trim() ? pendingAuthorizationChoice(answer.custom) : 'cancel'
  const index = labels.indexOf(answer.selected[0]!)
  return index < 0 ? undefined : (['mount', 'temporary', 'cancel'] as const)[index]
}
