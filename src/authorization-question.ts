import { randomUUID } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { pendingAuthorizationChoice, type AuthorizationChoice } from './chat-authorization.js'

export interface NativeUserQuestions {
  ask(request: {
    agent: unknown; signal: AbortSignal
    questions: Array<{ id: string; header: string; question: string; detail: string; options: Array<{ label: string; description: string }>; multiSelect: false }>
  }): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
  registerObserver?: unknown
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
