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
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'ssh-chat-auth-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const path=join(root,'state.json'),settings={allowPublicBind:false,defaultCommandTimeoutMs:1000,maxOutputChars:1000}
 const store=await SshStore.open(path,settings);await store.update(s=>s.profiles.push(host))
 const handlers=new Map(),defs=new Map(),registry=new Map(),services=new Map();let events=[],turn=0,connections=0
 const agent={session:{id:'s',header:{cwd:root},snapshotEvents:()=>events}};registry.set('s',agent)
 const ctx={agents:{list:()=>[]},get:name=>name==='agents'?{get:id=>registry.get(id)}:services.get(name),provide:(name,v)=>{services.set(name,v);return()=>{}},on:(name,fn)=>{const set=handlers.get(name)??new Set();set.add(fn);handlers.set(name,set);return()=>set.delete(fn)},tools:{register:d=>{defs.set(d.name,d);return()=>defs.delete(d.name)}}}
 const controller=new AbortController(),exec={agent,signal:controller.signal}
 const emit=async(name,...args)=>{for(const f of handlers.get(name)??[])await f(...args,async()=>({}))}
 const dispose=registerSshTools(ctx,store,{connect:async()=>{connections++;throw Error('network reached')}},{},{activity:()=>[]});t.after(dispose)
 const call=async(tool,args={},who=agent)=>JSON.parse(await defs.get('ssh').execute({action:'call',tool,arguments:args},{...exec,agent:who}))
 const input=async(text,actor='owner')=>{
  turn++;const id='message-'+turn
  events.push({type:'turn/start',data:{turn}},{type:'plugin:dsh-partner/input-origin',data:{messageId:id,channelId:'channel',userId:actor,imageRequest:text}},{type:'user/message',data:{id,source:{kind:'user'},content:[{type:'text',text}]}})
  await emit('agent/pre-step',{agent,turn,signal:controller.signal})
 }
 const request=()=>call('ssh_request_temporary_access',{target:'h',task:'检查磁盘'})
 const end=async()=>emit('session/event',agent.session,{type:'turn/end',data:{turn,reason:{kind:'completed'}}})
 return {store,path,settings,agent,registry,ctx,defs,handlers,services,input,request,call,emit,end,connections:()=>connections,controller}
}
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
