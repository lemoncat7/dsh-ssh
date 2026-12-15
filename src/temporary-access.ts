import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionInjection, SshProfile } from './domain.js'
import type { SshStore } from './store.js'
import type { SshConnector } from './connector.js'
import { executeSshCommand } from './exec.js'
import { normalizeRemoteDirectory } from './directory.js'
import { consentMatches } from './temporary-consent.js'
import {profileIdentity,commandAuthorized,humanAuthorizationContext,pendingAuthorizationChoice,explicitAuthorizationChoice,nextAuthorizationAnswer} from './chat-authorization.js'
import {TemporaryTaskScopes} from './temporary-task-scopes.js'
import {withMountedProfiles} from './project-mounts.js'
import { TemporaryTaskAccess, type PartnerTaskResolver, type TaskTarget } from './temporary-task-access.js'
import type { RegisterOperation } from './tool-entry.js'
import { askNativeAuthorization, canAskNativeAuthorization, type NativeUserQuestions } from './authorization-question.js'

/** Resolve only explicit identifiers; ambiguous numeric shortcuts never pick a host. */
export function resolveTemporaryHost(profiles: SshProfile[], target: string): SshProfile {
  const key = target.trim().toLowerCase()
  if (!key) throw new Error('请指定主机名、IP 或 IP 最后一段。')
  const matches = profiles.filter(profile => profile.id.toLowerCase() === key || profile.name.toLowerCase() === key || profile.host.toLowerCase() === key
    || (/^\d{1,3}$/.test(key) && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(profile.host) && profile.host.split('.').at(-1) === key))
  if (matches.length === 0) throw new Error('未找到已保存的 SSH 主机，请检查名称或完整 IP。')
  if (matches.length !== 1) throw new Error('主机标识不唯一，请指定完整 IP 或唯一主机名。')
  return matches[0]!
}

/** A confirmed mount uses the effective session mode, including explicit overrides. */
function mountedExecution(access: SessionInjection | undefined) {
  const terminal = access?.permission === 'terminal'
  return {
    permission: terminal ? 'terminal' : 'exec',
    tool: terminal ? 'ssh_terminal_open' : 'ssh_exec',
    instruction: terminal
      ? '主机已挂载，当前会话配置为终端控制。通过 ssh 入口 describe/call ssh_terminal_open，再用 ssh_terminal_send/read；保留返回的 terminalId。不要改用 ssh_exec 或依赖挂载授权调用 ssh_temporary_exec，也不要重复申请授权。'
      : '主机已挂载，当前会话配置为单次命令。通过 ssh 入口 describe/call ssh_exec；工作目录沿用会话配置，不需要重复申请授权。',
  }
}

export function registerTemporaryAccess(ctx: Context, store: SshStore, connector: SshConnector, register: RegisterOperation = tool => ctx.tools.register(tool)): () => void {
  // Human choices are verified against the exact pending scope; native events own child lineage.
  const turns = new Map<string, { turn: number; signal: AbortSignal; grants: Map<string, string> }>()
  const pending = new Map<string, { identity: string; taskId?: string; scope?: string; text: string; turn: number; actor: string; expiresAt: number }>()
  const tasks = new TemporaryTaskAccess(id => store.profile(id))
  const fingerprint = profileIdentity
  const scopes=new TemporaryTaskScopes(id=>store.profile(id),(owner,id)=>{
    const jobs=ctx.get('jobs' as never) as {list?:(owner:string)=>Array<{id:string;status:string}>}|undefined
    return jobs?.list?.(owner).some(job=>job.id===id&&['running','stopping'].includes(job.status))??false
  })
  const access=(id:string)=>typeof store.injection==='function'?store.injection(id):undefined
  const listen=ctx.on.bind(ctx) as unknown as (event:string,fn:(info:any)=>void)=>()=>void

  const disposers: Array<() => void> = [
    ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
      const id = agent.session.id
      if (turns.get(id)?.turn !== turn) turns.set(id, { turn, signal, grants: new Map() })
      const decision=await next()
      if(decision.kind==='enter')for(const message of decision.messages){
        if(String(message.source.kind)!=='tool-jobs')continue
        const text=message.content.find(part=>part.type==='text')
        const jobId=text?.type==='text'?/^background job ([^\s]+) \(/u.exec(text.text)?.[1]:undefined
        if(jobId)scopes.resumeJob(id,turn,jobId)
      }
      return decision
    }),
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message' && event.data.source.kind === 'user' && event.data.content.some(b => b.type === 'text' && /(?:撤销|取消|停止|不要|禁止).*(?:SSH|临时|授权|访问)/iu.test(b.text))) {
        turns.get(session.id)?.grants.clear(); for(const key of pending.keys())if(key.startsWith(session.id+':'))pending.delete(key); tasks.revokeSession(session.id, true);scopes.revoke(session.id,true)
      }
      if(String(event.type)==='plugin:dsh-partner/subagent-cleaned'){
        const data=event.data as unknown as {childId?:string};if(data.childId)scopes.childCleaned(session.id,data.childId)
      }
      if(String(event.type)==='job/registered'){
        const data=event.data as unknown as {jobId?:string;owner?:string};const turn=turns.get(session.id)?.turn
        if(data.owner===session.id&&data.jobId&&turn!==undefined)scopes.job(session.id,turn,data.jobId)
      }
      if (event.type === 'turn/end') {
        const turn=turns.get(session.id)?.turn
        if(event.data.reason.kind==='completed'){if(turn!==undefined)scopes.finishTurn(session.id,turn)}
        else scopes.revoke(session.id)
        turns.delete(session.id)
        tasks.revokeSession(session.id, event.data.reason.kind !== 'completed')
        if (event.data.reason.kind !== 'completed')for(const key of pending.keys())if(key.startsWith(session.id+':'))pending.delete(key)
      }
    }),
    ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') { const turn=turns.get(agent.session.id)?.turn;if(turn!==undefined)scopes.finishTurn(agent.session.id,turn);turns.delete(agent.session.id);tasks.revokeSession(agent.session.id);scopes.prune() } }),
    ctx.on('agent/error', ({ agent }) => { turns.delete(agent.session.id); for(const key of pending.keys())if(key.startsWith(agent.session.id+':'))pending.delete(key); tasks.revokeSession(agent.session.id, true);scopes.revoke(agent.session.id) }),
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent.session.id
      store.subagents?.end(id, undefined, agent)
      turns.delete(id)
      for (const key of pending.keys()) if (key.startsWith(id + ':')) pending.delete(key)
      tasks.revokeSession(id, true)
      scopes.revoke(id)
    }),
    listen('subagent/start', info => {
      if (info.local === false || typeof info.id !== 'string' || !info.id || typeof info.runId !== 'string' || !info.runId) return
      const child = ctx.get('agents')?.get(info.id)
      const header = child?.session.header
      const parent = header?.parentSession
      if (!child || child.session.id !== info.id || !parent || parent === info.id
        || (info.parentSessionId !== undefined && info.parentSessionId !== parent)) return
      if (store.ownInjection(info.id)) return // Even an explicitly empty configuration wins.
      const turn = turns.get(parent)?.turn ?? -1
      if (header.origin === 'subagent') {
        // A mount must never also become a one-shot command lease, especially in terminal mode.
        if (info.local !== true) return
        store.subagents.start(child, info.id, info.runId, parent)
      } else {
        // Legacy background providers without a native child header retain command-only behavior.
        for (const profileId of access(parent)?.profileIds ?? []) {
          const profile = store.profile(profileId)
          if (profile && commandAuthorized(access(parent), profile) && !scopes.signal(parent, turn, profile)) {
            scopes.grant(parent, turn, profile, () => commandAuthorized(access(parent), profile))
          }
        }
      }
      scopes.childStart(parent, turn, info.id, info.runId, info.provider === 'partner-background')
      if (turn < 0) scopes.finishTurn(parent, turn)
    }),
    listen('subagent/end', info => {
      if (typeof info.id !== 'string' || typeof info.runId !== 'string') return
      store.subagents.end(info.id, info.runId)
      scopes.childEnd(info.id, info.runId)
    }),
    ...(typeof store.subscribe==='function'?[store.subscribe(()=>scopes.prune())]:[]),
    ctx.provide('dshSshTemporaryAccess', { bind: tasks.bind.bind(tasks) }),
  ]
  const output = { schema: { type: 'string' as const }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }] }
  disposers.push(register(defineTool({
    name: 'ssh_request_temporary_access',
    description: '申请已保存主机的 SSH 访问。插件自动适配宿主原生选项：DSH 页面弹窗、支持的渠道消息选项；不支持时返回 1 挂载到当前会话、2 临时授权本次任务、0 取消。先执行申请，若返回未授权则完整展示 scope 与 choices；用户回复后以完全相同的 target/task/taskId 重试，不另调用提问工具或重复确认。只承认原发起人通过原生接口或真实消息作出的选择，不能由模型选模式或伪造同意。挂载自动切为单独配置并保留继承挂载。明确说挂载或临时访问某主机时可直接执行。临时授权覆盖当前工作及其真实原生子 agent/后台任务，完成、取消或最长60分钟后收回。已获授权不重复询问。跨伙伴看板任务先创建 autoRun=false 的任务并指定执行者，再带 taskId 申请。授权后按返回的 tool 执行。',
    parameters: { target: { type: 'string', required: true }, task: { type: 'string', required: true, description: 'The concrete task requested by the user.' }, taskId: { type: 'string', description: 'Optional exact planned board task ID for a designated executor. Create it with autoRun=false before requesting access.' } },
    output,
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'terminal', title: `SSH 临时授权 · ${args.target}` }),
    execute: async (args, exec) => {
      if (!exec.agent) throw new Error('临时授权需要所属会话。')
      const id = exec.agent.session.id, current = turns.get(id)
      if (!current || current.signal.aborted || exec.signal.aborted) throw new Error('当前任务已结束。')
      if (typeof args.target !== 'string' || typeof args.task !== 'string' || !args.task.trim() || args.task.length > 2000) throw new Error('请提供主机和明确的任务说明。')
      const profile = resolveTemporaryHost(store.profiles(), args.target)
      const identity = fingerprint(profile)
      let target: TaskTarget | undefined
      if (args.taskId !== undefined) {
        if (typeof args.taskId !== 'string' || !args.taskId.trim() || args.taskId.length > 200) throw new Error('无效的看板任务 ID')
        const resolver = ctx.get('dshPartnerSshTaskAccess') as PartnerTaskResolver | undefined
        if (!resolver) throw new Error('伙伴任务授权桥接尚未就绪，不能将当前会话权限传给其他伙伴')
        target = resolver.resolve(args.taskId, id)
      }
      const mounted=commandAuthorized(access(id),profile)
      const inherited=scopes.signal(id,current.turn,profile)||tasks.signal(id,profile)
      if(target?tasks.granted(target,profile,id):mounted||inherited||current.grants.get(profile.id)===identity)return JSON.stringify({granted:true,mode:!target&&mounted?'mount':'temporary',profileId:profile.id,...(target?{taskId:target.taskId,companion:target.companionName}:{}),authorization:'existing-scope',...(!target&&mounted?mountedExecution(access(id)):{tool:'ssh_temporary_exec'})})
      // A fork can contain old human messages. Never turn that history into fresh consent.
      if (exec.agent.session.header?.origin === 'subagent') {
        return JSON.stringify({ granted: false, code: 'SSH_PARENT_AUTHORIZATION_REQUIRED',
          instruction: '当前子任务没有这项授权。请将限制告知主会话，由主会话确认后重新委派，不要在子任务中申请新权限。' })
      }
      for (const [key, item] of pending) if (item.expiresAt <= Date.now()) pending.delete(key)
      const human=humanAuthorizationContext(exec.agent.session.snapshotEvents(),current.turn)
      const key=id+':'+(human?.actor??'unknown'),previous=pending.get(key)
      const same=!!previous&&previous.expiresAt>Date.now()&&previous.turn<current.turn&&nextAuthorizationAnswer(exec.agent.session.snapshotEvents(),previous.turn,current.turn,human!.actor)&&previous.identity===identity&&previous.taskId===target?.taskId&&previous.scope===target?.scope&&previous.text===args.task.trim()
      const reply=human&&same?pendingAuthorizationChoice(human.text):undefined
      const explicit=human?explicitAuthorizationChoice(human.text,profile):undefined
      let choice=reply??(target&&!consentMatches(human?.text,profile,target.companionName)?undefined:explicit)
      let nativeConfirmed=false
      const scope=`需要访问「${profile.name}」（${profile.username}@${profile.host}:${profile.port}），任务：${args.task.trim()}。${target?`执行伙伴：${target.companionName}；任务：${target.title}（${target.taskId}）。`:''}临时授权允许执行命令修改文件；挂载沿用本会话的命令、终端及文件权限，保留继承挂载并切为单独配置。`
      if(!choice){
        if(pending.size>=256&&!pending.has(key))throw new Error('待确认申请过多，请稍后重试')
        // An internal notice cannot replace a real human's pending authorization.
        if(human){
          const request={identity,...(target?{taskId:target.taskId,scope:target.scope}:{}),text:args.task.trim(),turn:current.turn,actor:human.actor,expiresAt:Date.now()+600000}
          pending.set(key,request)
          const questions=ctx.get('userQuestions' as never) as NativeUserQuestions|undefined
          if(typeof questions?.ask==='function'&&canAskNativeAuthorization(exec.agent.session.snapshotEvents(),questions)){
            choice=await askNativeAuthorization(questions,exec.agent,scope,AbortSignal.any([current.signal,exec.signal,AbortSignal.timeout(600000)]))
            if(pending.get(key)!==request||request.expiresAt<=Date.now())throw new Error('授权申请已失效，请重新申请。')
            nativeConfirmed=choice!==undefined
          }
        }
        if(!choice)return JSON.stringify({granted:false,code:'SSH_USER_CONSENT_REQUIRED',profileId:profile.id,presentation:'message-options',scope,
          choices:[{value:'1',label:'挂载到当前会话'},{value:'2',label:'临时授权本次任务'},{value:'0',label:'取消'}],
          instruction:'当前入口未提供可用的原生选择，直接在当前消息中完整展示 scope 和三个选项，等待原发起人回复 1、2 或 0；同意/可以按临时授权处理。不要另开弹窗或要求把数字改成长句。原发起人的下一条回复后用相同 target、task、taskId 重试，不能由模型选模式；确认有效期10分钟。'})
      }
      if(choice==='cancel'){pending.delete(key);return JSON.stringify({granted:false,cancelled:true,profileId:profile.id,instruction:'用户已取消，不执行、不重复申请。'})}
      if(turns.get(id)!==current||current.signal.aborted||exec.signal.aborted)throw new Error('任务已结束，授权未生效。')
      if(!store.profile(profile.id)||fingerprint(store.profile(profile.id)!)!==identity)throw new Error('主机配置已改变，请重新确认授权。')
      if(choice==='mount'){
        await store.update(state=>{
          if(current.signal.aborted||exec.signal.aborted)throw new Error('授权已取消')
          const latest=state.profiles.find(p=>p.id===profile.id)
          if(!latest||fingerprint(latest)!==identity)throw new Error('主机配置已改变，请重新确认')
          const effective=store.sessionAccess(id),next={...effective,...withMountedProfiles(effective,[...new Set([...effective.profileIds,profile.id])]),mountMode:'independent' as const,commandAuthorizations:{...effective.commandAuthorizations,[profile.id]:identity},updatedAt:Date.now()}
          const index=state.injections.findIndex(item=>item.sessionId===id)
          if(index<0)state.injections.push(next);else state.injections[index]=next
        })
      }else if(!target){scopes.grant(id,current.turn,profile);current.grants.set(profile.id,identity)}
      if(target)tasks.grant(target,profile,id)
      pending.delete(key)
      return JSON.stringify({granted:true,mode:choice,authorization:nativeConfirmed?'native-user-choice':reply?'human-confirmed-request':'current-human-message',profileId:profile.id,name:profile.name,host:profile.host,...(target?{taskId:target.taskId,companion:target.companionName}:{}),expires:choice==='mount'?'until-session-unmount':target?'one-task-execution-max-60-minutes':'current-work-and-native-children-max-60-minutes',...(choice==='mount'&&!target?mountedExecution(access(id)):{tool:'ssh_temporary_exec'})})
    },
  })))
  disposers.push(register(defineTool({
    name: 'ssh_temporary_exec',
    description: 'Execute a command with a verified temporary task authorization or inherited task lease. A confirmed exec-mode mount may also reuse its authorization; terminal-mode mounted access alone never permits this operation: use ssh_terminal_open and ssh_terminal_send/read instead. Do not ask again while that scope is valid. Use cwd for the working directory. Expired grants must be authorized again; never assume another session shares access.',
    parameters: { profileId: { type: 'string', required: true }, command: { type: 'string', required: true }, cwd: { type: 'string' }, timeoutMs: { type: 'integer' } },
    output,
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'terminal', title: `SSH 临时执行 · ${args.command}` }),
    execute: async (args, exec) => {
      const current = exec.agent ? turns.get(exec.agent.session.id) : undefined
      const profile = typeof args.profileId === 'string' ? store.profile(args.profileId) : undefined
      const taskSignal = exec.agent && profile && current ? tasks.signal(exec.agent.session.id, profile) ?? scopes.signal(exec.agent.session.id,current.turn,profile) : undefined
      const mountedAccess=exec.agent?access(exec.agent.session.id):undefined
      const mounted=profile&&commandAuthorized(mountedAccess,profile)
      if (!current || current.signal.aborted || exec.signal.aborted || !profile || (current.grants.get(profile.id) !== fingerprint(profile) && !taskSignal && !mounted)) throw new Error('没有有效的本轮或本任务临时授权，请先通过 ssh_request_temporary_access 核验用户授意。')
      const temporary=current.grants.get(profile.id)===fingerprint(profile)||taskSignal
      const borrowedTerminal = exec.agent && store.subagents?.has(exec.agent.session.id) && mountedAccess?.profileIds.includes(profile.id)
      if (mountedAccess?.permission === 'terminal' && (borrowedTerminal || !temporary && mounted)) throw new Error('该主机已挂载，当前会话配置为终端控制。请通过 ssh_terminal_open 和 ssh_terminal_send/read 执行；挂载授权不能用于 ssh_temporary_exec，无需再次申请授权。')
      if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 100000) throw new Error('无效命令。')
      const settings = store.settings(), timeout = args.timeoutMs ?? settings.defaultCommandTimeoutMs
      if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1000 || timeout > 300000) throw new Error('timeoutMs 必须为 1000–300000。')
      return JSON.stringify(await executeSshCommand(connector, profile.id, args.command, timeout, settings.maxOutputChars, AbortSignal.any([exec.signal, current.signal, ...(taskSignal ? [taskSignal] : [])]), normalizeRemoteDirectory(args.cwd ?? (mounted?mountedAccess?.workingDirectories?.[profile.id]:undefined) ?? '~'),profile.rawCommand===true))
    },
  })))
  return () => { store.subagents?.clear(); turns.clear(); pending.clear(); tasks.clear();scopes.clear(); for (const dispose of disposers.reverse()) dispose() }
}
