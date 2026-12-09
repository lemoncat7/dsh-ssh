import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {SshStore} from '../lib/store.js'
import {registerSshTools} from '../lib/tools.js'
import {TemporaryTaskScopes} from '../lib/temporary-task-scopes.js'
import {humanAuthorizationContext,commandAuthorized,profileIdentity} from '../lib/chat-authorization.js'
const host={id:'h',name:'开发 VM',host:'127.0.0.1',port:22,username:'test',authType:'agent',proxy:{type:'none'},keepAliveIntervalMs:0,connectTimeoutMs:5000,terminalType:'xterm',tags:[],createdAt:1,updatedAt:1}
async function fixture(t,workspaceId,defaults={}){
 const root=await mkdtemp(join(tmpdir(),'ssh-chat-auth-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const path=join(root,'state.json'),settings={allowPublicBind:false,defaultCommandTimeoutMs:1000,maxOutputChars:1000,...defaults}
 const store=await SshStore.open(path,settings,()=>workspaceId);await store.update(s=>s.profiles.push(host))
 const handlers=new Map(),defs=new Map(),registry=new Map(),services=new Map();let events=[],turn=0,connections=0
 const agent={session:{id:'s',header:{cwd:root},snapshotEvents:()=>events}};registry.set('s',agent)
 const ctx={agents:{list:()=>[]},get:name=>name==='agents'?{get:id=>registry.get(id)}:services.get(name),provide:(name,v)=>{services.set(name,v);return()=>{}},on:(name,fn)=>{const set=handlers.get(name)??new Set();set.add(fn);handlers.set(name,set);return()=>set.delete(fn)},tools:{register:d=>{defs.set(d.name,d);return()=>defs.delete(d.name)}}}
 const controller=new AbortController(),exec={agent,signal:controller.signal}
 const emit=async(name,...args)=>{for(const f of handlers.get(name)??[])await f(...args,async()=>({}))}
 const terminalOpens=[]
 const terminals={activity:()=>[],create:async(owner,profileId,cwd)=>{terminalOpens.push({owner,profileId,cwd});return {terminalId:'terminal-fixture',reused:false}}}
 const dispose=registerSshTools(ctx,store,{connect:async()=>{connections++;throw Error('network reached')}},{},terminals);t.after(dispose)
 const call=async(tool,args={},who=agent)=>JSON.parse(await defs.get('ssh').execute({action:'call',tool,arguments:args},{...exec,agent:who}))
 const input=async(text,actor='owner',transport='legacy-channel')=>{
  turn++;const id='message-'+turn
  events.push({type:'turn/start',data:{turn}})
  if(!['web','anywhere','anywhere-api'].includes(transport))events.push({type:'plugin:dsh-partner/input-origin',data:{messageId:id,channelId:'channel',userId:actor,imageRequest:text,...(transport==='channel'?{routeId:'channel-route'}:{})}})
  events.push({type:'user/message',data:{id,source:{kind:'user',...(transport==='web'?{rpcId:'web-rpc'}:transport==='anywhere-api'?{rpcId:'bridge-rpc',clientMessageId:'aa-message'}:{})},content:[{type:'text',text}]}})
  await emit('agent/pre-step',{agent,turn,signal:controller.signal})
 }
 const request=()=>call('ssh_request_temporary_access',{target:'h',task:'检查磁盘'})
 const end=async()=>emit('session/event',agent.session,{type:'turn/end',data:{turn,reason:{kind:'completed'}}})
 const notice=(kind,text)=>events.push({type:'user/message',data:{id:'notice-'+events.length,source:{kind},content:[{type:'text',text}]}})
 return {store,path,settings,agent,registry,ctx,defs,handlers,services,input,notice,request,call,emit,end,connections:()=>connections,terminalOpens,controller}
}
test('catalog, clock and model-switch notices preserve the pending request and accept the first human 1',async t=>{
 const f=await fixture(t);await f.input('连接开发 VM')
 for(const kind of ['skill-catalog','time-context','model-selection'])f.notice(kind,'系统通知：1')
 assert.equal((await f.request()).granted,false)
 await f.end();await f.input('1')
 f.notice('time-context','系统时间更新');f.notice('model-selection','模型已切换')
 assert.equal((await f.request()).mode,'mount')
 assert.deepEqual(f.store.injection('s').profileIds,['h'])
})
test('confirmed chat mount detaches project inheritance and retains its existing hosts and directories',async t=>{
 const f=await fixture(t,'workspace')
 await f.store.update(s=>{
  s.profiles.push({...host,id:'inherited',name:'Inherited'})
  s.remoteProjects.push({id:'project',profileId:'inherited',name:'app',path:'/srv/app',createdAt:1,updatedAt:1})
  s.workspaceMounts=[{workspaceId:'workspace',revision:'one',profileIds:['inherited'],mountedProjectIds:{inherited:['project']},workingProjectIds:{inherited:'project'}}]
 })
 const before=f.store.workspaceMounts('s')
 assert.equal(f.store.sessionAccess('s').mountMode,'inherit')
 await f.input('检查磁盘');await f.request();await f.end();await f.input('1')
 assert.equal((await f.request()).mode,'mount')
 const access=f.store.injection('s')
 assert.equal(access.mountMode,'independent');assert.deepEqual(access.profileIds,['inherited','h'])
 assert.deepEqual(access.mountedProjectIds.inherited,['project']);assert.equal(access.workingDirectories.inherited,'/srv/app')
 assert.deepEqual(f.store.workspaceMounts('s'),before)
 assert.deepEqual(f.store.injection('other').profileIds,['inherited'])
})
test('native Web and channel options mount in one call and reuse access without asking twice',async t=>{
 for(const transport of ['web','channel']){
  const f=await fixture(t,'workspace');let asked=0
  f.services.set('userQuestions',{async ask(request){
   asked++;assert.equal(request.agent,f.agent);assert.equal(request.signal.aborted,false)
   const question=request.questions[0];assert.match(question.detail,/开发 VM/);assert.match(question.detail,/检查磁盘/)
   return {answers:[{id:question.id,selected:['挂载到当前会话']}]}
  }})
  await f.input('检查磁盘','owner',transport)
  const result=await f.request();assert.equal(result.mode,'mount');assert.equal(result.authorization,'native-user-choice')
  assert.equal(f.store.injection('s').mountMode,'independent')
  assert.equal((await f.request()).authorization,'existing-scope');assert.equal(asked,1)
 }
})
test('native temporary, cancel and skipped answers do not save mounts',async t=>{
 for(const selected of [['临时授权本次任务'],['取消'],[]]){
  const f=await fixture(t)
  f.services.set('userQuestions',{ask:async request=>({answers:[{id:request.questions[0].id,selected}]})})
  await f.input('检查磁盘','owner','web');const result=await f.request()
  if(selected[0]==='临时授权本次任务')assert.equal(result.mode,'temporary');else assert.equal(result.cancelled,true)
  assert.equal(f.store.injection('s'),undefined);assert.equal(f.connections(),0)
 }
})
test('unavailable native Web questions and older Anywhere bridges fall back to one numbered message answer',async t=>{
 for(const transport of ['web','anywhere','anywhere-api']){
  const f=await fixture(t);let asked=0
  f.services.set('userQuestions',{async ask(){asked++;throw Object.assign(new Error('No answerer'),{code:'NO_PROVIDER'})}})
  await f.input('检查磁盘','owner',transport)
  assert.equal((await f.request()).presentation,'message-options')
  assert.equal(asked,transport==='web'?1:0)
  await f.end();await f.input('1','owner',transport);assert.equal((await f.request()).mode,'mount')
  assert.equal(asked,transport==='web'?1:0)
 }
})
test('an Anywhere bridge with the native observer can present host options',async t=>{
 const f=await fixture(t);let asked=0
 f.services.set('userQuestions',{registerObserver(){},async ask(request){asked++;return {answers:[{id:request.questions[0].id,selected:['临时授权本次任务']}]}}})
 await f.input('检查磁盘','owner','anywhere-api');assert.equal((await f.request()).mode,'temporary');assert.equal(asked,1)
 assert.equal(f.store.injection('s'),undefined)
})
test('host changes, cancellation and malformed native answers never authorize a stale request',async t=>{
 for(const action of ['changed','cancelled','wrong-id','multiple']){
  const f=await fixture(t)
  f.services.set('userQuestions',{async ask(request){
   if(action==='changed')await f.store.update(s=>{s.profiles[0].port=2222})
   if(action==='cancelled')f.controller.abort()
   return {answers:[{id:action==='wrong-id'?'forged':request.questions[0].id,selected:action==='multiple'?['挂载到当前会话','临时授权本次任务']:['挂载到当前会话']}]}
  }})
  await f.input('检查磁盘','owner','web')
  if(['changed','cancelled'].includes(action))await assert.rejects(f.request());else assert.equal((await f.request()).granted,false)
  assert.equal(f.store.injection('s'),undefined);assert.equal(f.connections(),0)
 }
})
test('chat choice mounts durably, avoids repeated approval only for that host, and unmount removes its consent',async t=>{
 const f=await fixture(t);await f.input('检查磁盘');const pending=await f.request()
 assert.deepEqual(pending.choices.map(x=>x.value),['1','2','0']);assert.equal(f.store.injection('s'),undefined)
 await f.end();await f.input('1');assert.equal((await f.request()).mode,'mount')
 assert.deepEqual(f.store.injection('s').profileIds,['h']);assert.equal(f.store.injection('s').requireCommandApproval,true)
 assert.equal(commandAuthorized(f.store.injection('s'),host),true)
 const pre=[...f.handlers.get('tools/pre-execute')][0];let proceeded=false
 await pre({...{agent:f.agent},name:'ssh',arguments:{action:'call',tool:'ssh_exec',arguments:{profileId:'h',command:'diag'}}},async()=>{proceeded=true})
 assert.equal(proceeded,true)
 assert.equal(commandAuthorized((await SshStore.open(f.path,f.settings)).injection('s'),host),true)
 await f.end();await f.input('继续检查');assert.equal((await f.request()).authorization,'existing-scope')
 await f.store.update(s=>{s.injections[0].profileIds=[]})
 assert.equal(commandAuthorized(f.store.injection('s'),host),false);assert.deepEqual(f.store.injection('s').commandAuthorizations,{})
})
test('another speaker cannot answer a pending request; 0 cancels without any network or mount',async t=>{
 const f=await fixture(t);await f.input('检查磁盘','alice');await f.request();await f.end()
 await f.input('1','bob');assert.equal((await f.request()).granted,false);assert.equal(f.store.injection('s'),undefined)
 await f.end();await f.input('0','bob');assert.equal((await f.request()).cancelled,true)
 assert.equal(f.connections(),0);assert.equal(f.store.injection('s'),undefined)
})
test('temporary choice follows the real native child beyond foreground completion and ends on confirmed cleanup',async t=>{
 const f=await fixture(t);await f.input('检查磁盘');await f.request();await f.end();await f.input('2')
 assert.equal((await f.request()).mode,'temporary');assert.equal(f.store.injection('s'),undefined)
 const child={session:{id:'child',header:{parentSession:'s'},snapshotEvents:()=>[]}};f.registry.set('child',child)
 await f.emit('subagent/start',{id:'child',runId:'run',local:true,provider:'partner-background'})
 await f.end();await f.emit('agent/status',{agent:f.agent,status:'idle'})
 await f.emit('agent/pre-step',{agent:child,turn:1,signal:new AbortController().signal})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/network reached/)
 await f.emit('subagent/end',{id:'child',runId:'run',provider:'partner-background',stopReason:'completed'})
 await f.emit('agent/disposed',{agent:child})
 await f.emit('agent/pre-step',{agent:child,turn:2,signal:new AbortController().signal})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/network reached/)
 await f.emit('session/event',f.agent.session,{type:'plugin:dsh-partner/subagent-cleaned',data:{childId:'child'}})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/没有有效/)
})
test('native leases reject guessed ancestry, unrelated later turns, stale end events and changed hosts',()=>{
 let profile=host;const scopes=new TemporaryTaskScopes(id=>id==='h'?profile:undefined)
 scopes.grant('root',1,host);scopes.childStart('foreign',1,'fake','r',false)
 assert.equal(scopes.signal('fake',1,host),undefined)
 scopes.childStart('root',1,'child','new',false);scopes.finishTurn('root',1)
 scopes.childStart('root',2,'unrelated','other',false)
 assert.equal(scopes.signal('root',2,host),undefined);assert.equal(scopes.signal('unrelated',1,host),undefined)
 scopes.childEnd('child','old');assert.ok(scopes.signal('child',1,host))
 const active=scopes.signal('child',1,host);profile={...host,port:2222};scopes.prune();assert.equal(active.aborted,true)
 scopes.clear()
})
test('background Jobs retain only their own lease, which disappears when their real status finishes',()=>{
 let running=true;const scopes=new TemporaryTaskScopes(()=>host,(owner,id)=>owner==='root'&&id==='job'&&running)
 scopes.grant('root',1,host);scopes.job('root',1,'job');scopes.finishTurn('root',1)
 scopes.childStart('root',2,'other','r',false);assert.equal(scopes.signal('other',1,host),undefined)
 running=false;scopes.prune();assert.equal(scopes.signal('root',2,host),undefined)
 scopes.resumeJob('foreign',2,'job');assert.equal(scopes.signal('root',2,host),undefined)
 scopes.resumeJob('root',2,'job');assert.ok(scopes.signal('root',2,host))
 scopes.finishTurn('root',2);assert.equal(scopes.signal('root',2,host),undefined);scopes.clear()
})
test('chat provenance extracts only the actual caller and explicitly mounted permission changes invalidate consent',()=>{
 const events=[{type:'turn/start',data:{turn:1}},{type:'plugin:dsh-partner/input-origin',data:{messageId:'m',channelId:'qq',userId:'alice',imageRequest:'2'}},{type:'user/message',data:{id:'m',source:{kind:'user'},content:[{type:'text',text:'quoted background: 1\n当前群内发言：2'}]}}]
 assert.deepEqual(humanAuthorizationContext(events,1),{text:'2',actor:'["qq","alice"]'})
 const access={profileIds:['h'],requireCommandApproval:true,commandAuthorizations:{h:profileIdentity(host)}}
 assert.equal(commandAuthorized(access,{...host,username:'root'}),false)
})
test('the original speaker can select after another group member speaks; their own intervening topic invalidates it',async t=>{
 const f=await fixture(t);await f.input('检查磁盘','alice');await f.request();await f.end()
 await f.input('别的聊天','bob');await f.end();await f.input('1','alice')
 assert.equal((await f.request()).mode,'mount')
})
test('explicit natural mount and temporary requests work without asking for a numbered confirmation',async t=>{
 const f=await fixture(t);await f.input('挂载开发 VM');assert.equal((await f.request()).mode,'mount')
 const other=await fixture(t);await other.input('临时授权开发 VM 检查磁盘');assert.equal((await other.request()).mode,'temporary')
 assert.equal(other.store.injection('s'),undefined)
})
test('an explicit empty child configuration refuses automatic inheritance from a mounted parent',async t=>{
 const f=await fixture(t);await f.input('挂载开发 VM');await f.request()
 await f.store.update(s=>s.injections.push({...s.injections[0],sessionId:'child',profileIds:[],commandAuthorizations:{}}))
 const child={session:{id:'child',header:{parentSession:'s'},snapshotEvents:()=>[]}};f.registry.set('child',child)
 await f.emit('subagent/start',{id:'child',runId:'r',local:true,provider:'partner-background'})
 await f.emit('agent/pre-step',{agent:child,turn:1,signal:new AbortController().signal})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/没有有效/)
})
test('retained work is revoked at its deadline and ordinary child completion releases its lease',t=>{
 t.mock.timers.enable({apis:['setTimeout'],now:0})
 const scopes=new TemporaryTaskScopes(()=>host)
 scopes.grant('root',1,host);scopes.childStart('root',1,'child','run',true);scopes.finishTurn('root',1)
 const signal=scopes.signal('child',1,host);assert.ok(signal)
 t.mock.timers.tick(3600000);assert.equal(signal.aborted,true);assert.equal(scopes.signal('child',1,host),undefined)
 scopes.grant('root',2,host);scopes.childStart('root',2,'ordinary','next',false);scopes.finishTurn('root',2)
 scopes.childEnd('ordinary','next');assert.equal(scopes.signal('ordinary',1,host),undefined);scopes.clear()
})
test('only an actual native Jobs completion resumes the task authority in a later foreground turn',async t=>{
 const f=await fixture(t);await f.input('临时授权开发 VM 检查磁盘');await f.request()
 let running=true;f.services.set('jobs',{list:()=>[{id:'native-job',owner:'s',status:running?'running':'completed'}]})
 await f.emit('session/event',f.agent.session,{type:'job/registered',data:{jobId:'native-job',owner:'s'}})
 await f.end();running=false
 const pre=[...f.handlers.get('agent/pre-step')][0]
 await pre({agent:f.agent,turn:2,signal:new AbortController().signal},async()=>({kind:'enter',messages:[{source:{kind:'user'},content:[{type:'text',text:'background job native-job (completed)'}]}]}))
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'}),/没有有效/)
 await pre({agent:f.agent,turn:3,signal:new AbortController().signal},async()=>({kind:'enter',messages:[{source:{kind:'tool-jobs'},content:[{type:'text',text:'background job native-job (completed)'}]}]}))
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'}),/network reached/)
 await f.emit('session/event',f.agent.session,{type:'turn/end',data:{turn:3,reason:{kind:'completed'}}})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'}),/没有有效/)
})
test('unmounting an approved parent immediately revokes its inherited child commands',async t=>{
 const f=await fixture(t);await f.input('挂载开发 VM');await f.request()
 const child={session:{id:'child',header:{parentSession:'s'},snapshotEvents:()=>[]}};f.registry.set('child',child)
 await f.emit('subagent/start',{id:'child',runId:'r',local:true,provider:'partner-background'})
 await f.emit('agent/pre-step',{agent:child,turn:1,signal:new AbortController().signal})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/network reached/)
 await f.store.update(s=>{s.injections[0].profileIds=[]})
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'},child),/没有有效/)
})

test('native mounting follows terminal defaults, returns the terminal tool and never falls back to command execution',async t=>{
 for(const transport of ['web','channel']){
  const f=await fixture(t,undefined,{defaultSessionPermission:'terminal'});let asked=0
  f.services.set('userQuestions',{ask:async request=>{asked++;return {answers:[{id:request.questions[0].id,selected:['挂载到当前会话']}]}}})
  await f.input('检查磁盘','owner',transport)
  const result=await f.request()
  assert.equal(f.store.injection('s').permission,'terminal')
  assert.equal(result.permission,'terminal');assert.equal(result.tool,'ssh_terminal_open')
  assert.equal((await f.call(result.tool,{profileId:'h'})).terminalId,'terminal-fixture')
  assert.deepEqual(f.terminalOpens,[{owner:'s',profileId:'h',cwd:'~'}])
  await assert.rejects(f.call('ssh_exec',{profileId:'h',command:'diag'}),/permission mode/)
  await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'}),/ssh_terminal_open/)
  const reused=await f.request();assert.equal(reused.authorization,'existing-scope');assert.equal(reused.tool,'ssh_terminal_open')
  assert.equal(asked,1);assert.equal(f.connections(),0)
 }
})

test('message mounting preserves the explicit session mode over opposite defaults',async t=>{
 for(const permission of ['terminal','exec']){
  const f=await fixture(t,undefined,{defaultSessionPermission:permission==='terminal'?'exec':'terminal'})
  const existing={...f.store.sessionAccess('s'),permission}
  await f.store.update(s=>s.injections.push(existing))
  await f.input('检查磁盘','owner','anywhere');assert.equal((await f.request()).granted,false)
  await f.end();await f.input('1','owner','anywhere')
  const result=await f.request();assert.equal(f.store.injection('s').permission,permission)
  assert.equal(result.permission,permission);assert.equal(result.tool,permission==='terminal'?'ssh_terminal_open':'ssh_exec')
  assert.equal((await SshStore.open(f.path,f.settings)).injection('s').permission,permission)
  assert.equal(f.connections(),0)
 }
})

test('mount advice and execution checks use live mode changes, including a change while confirmation is open',async t=>{
 const f=await fixture(t)
 f.services.set('userQuestions',{ask:async request=>{
  await f.store.update(s=>{s.settings.defaultSessionPermission='terminal'})
  return {answers:[{id:request.questions[0].id,selected:['挂载到当前会话']}]}
 }})
 await f.input('检查磁盘','owner','web');assert.equal((await f.request()).tool,'ssh_terminal_open')
 await f.store.update(s=>{s.injections[0].permission='exec'})
 assert.equal((await f.request()).tool,'ssh_exec')
 await f.store.update(s=>{s.injections[0].permission='terminal'})
 assert.equal((await f.request()).tool,'ssh_terminal_open')
 await assert.rejects(f.call('ssh_temporary_exec',{profileId:'h',command:'diag'}),/ssh_terminal_open/)
 assert.equal(f.connections(),0)
})

test('a genuine temporary task on an unmounted host keeps its explicit one-task execution path',async t=>{
 const f=await fixture(t,undefined,{defaultSessionPermission:'terminal'})
 await f.input('检查磁盘','owner','anywhere');await f.request();await f.end();await f.input('2','owner','anywhere')
 const result=await f.request();assert.equal(result.mode,'temporary');assert.equal(result.tool,'ssh_temporary_exec')
 assert.equal(f.store.injection('s'),undefined)
 await assert.rejects(f.call(result.tool,{profileId:'h',command:'diag'}),/network reached/)
 assert.equal(f.connections(),1)
})

test('confirming an existing terminal host preserves its configured directory for the normal terminal tool',async t=>{
 const f=await fixture(t)
 const existing={...f.store.sessionAccess('s'),profileIds:['h'],permission:'terminal',workingDirectories:{h:'/srv/app'}}
 await f.store.update(s=>s.injections.push(existing))
 await f.input('挂载 开发 VM')
 const result=await f.request();assert.equal(result.tool,'ssh_terminal_open')
 await f.call(result.tool,{profileId:'h'})
 assert.deepEqual(f.terminalOpens,[{owner:'s',profileId:'h',cwd:'/srv/app'}])
 assert.equal(f.connections(),0)
})
