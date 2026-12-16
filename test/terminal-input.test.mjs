import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerSshApi } from '../lib/api.js'
import { SshStore } from '../lib/store.js'
import { registerSshTools } from '../lib/tools.js'
import { AiTerminalManager } from '../lib/terminal.js'
import { terminalPrompt, TerminalInputMask, validatePrivateInput } from '../lib/terminal-input.js'

const host = { id:'demo', name:'Demo', host:'example.test', username:'fixture', port:22, hostFingerprint:'SHA256:fixture',
  authType:'agent', proxy:{type:'none'}, terminalType:'xterm', tags:[], connectTimeoutMs:5000, keepAliveIntervalMs:0, createdAt:1, updatedAt:1 }
const entry = {id:'dedicated', name:'Demo terminal only', username:'fixture', authType:'password', createdAt:1, updatedAt:1}
const marker = 'fixture-only-012345'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'ssh-terminal-input-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path = join(root,'state.json')
  const defaults = {allowPublicBind:false,defaultCommandTimeoutMs:30000,maxOutputChars:32000}
  const store = await SshStore.open(path,defaults)
  await store.update(state=>{
    state.profiles.push(structuredClone(host))
    state.credentialEntries.push(structuredClone(entry),{...entry,id:'key',authType:'private-key'})
    state.injections.push({sessionId:'owner',profileIds:[host.id],permission:'terminal',requireCommandApproval:true,workingDirectories:{},workingProjectIds:{},updatedAt:1})
  })
  const sent = [], reads = [], questions = []
  const channel = Object.assign(new EventEmitter(),{
    setEncoding(){}, end(){this.emit('close')}, write(text){sent.push(text)}, stderr:Object.assign(new EventEmitter(),{setEncoding(){}}),
  })
  const client = Object.assign(new EventEmitter(),{shell(_,done){queueMicrotask(()=>done(null,channel))}})
  const connector = {async connectTerminal(){return {profile:host,client,close(){}}}}
  const terminals = new AiTerminalManager(connector,undefined,session=>store.injection(session)?.profileIds.includes(host.id))
  const credentials = {
    revision(){return 1}, async read(){return {}}, async replace(){}, async describe(){return {fields:[],writable:true}},
    async describeEntry(){return {fields:['password'],writable:true}},
    async readEntry(id){reads.push(id);return {password:marker}},
  }
  let route, tool, gate
  registerSshApi({register(value){route=value;return ()=>{}}},'/ssh-local/v1',{store,credentials})
  const server = createServer((req,res)=>{void route.handler(req,res)})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const assign = async(terminalCredentialId,profile=host)=>{
    const result=await fetch('http://127.0.0.1:'+server.address().port+'/ssh-local/v1/profiles/demo',{
      method:'PUT',headers:{'X-DSH-SSH-Request':'1','Content-Type':'application/json'},body:JSON.stringify({profile,terminalCredentialId,secrets:{}}),
    })
    const body=await result.json()
    assert.ok(!JSON.stringify(body).includes(marker))
    return {status:result.status,body}
  }
  const service = {async ask({questions:[question]}){
    questions.push(question)
    return {answers:[{id:question.id,selected:[question.options[0].label]}]}
  }}
  const ctx = {
    get:key=>key==='userQuestions'?service:undefined,
    agents:{list:()=>[]},tools:{register(value){tool=value;return ()=>{}}},provide(){return ()=>{}},
    on(event,fn){if(event==='tools/pre-execute')gate=fn;return ()=>{}},
  }
  const dispose = registerSshTools(ctx,store,connector,{},terminals,undefined,undefined,credentials)
  t.after(async()=>{dispose();await terminals.closeAll();await new Promise(r=>server.close(r))})
  const exec = {agent:{session:{id:'owner',header:{},snapshotEvents:()=>[{type:'user/message',data:{source:{kind:'user',rpcId:'fixture'}}}]}},signal:new AbortController().signal}
  const call = async(name,args)=>JSON.parse(await tool.execute({action:'call',tool:name,arguments:args},exec))
  const {terminalId} = await call('ssh_terminal_open',{profileId:host.id})
  sent.length=0
  const send = args=>call('ssh_terminal_send',{terminalId,...args})
  const read = ()=>call('ssh_terminal_read',{terminalId})
  const checkApproval = args=>gate({...exec,name:'ssh',arguments:{action:'call',tool:'ssh_terminal_send',arguments:{terminalId,...args}}},()=>({kind:'allow'}))
  const approve = fn=>{service.ask=async({questions:[question]})=>{
    questions.push(question)
    await fn?.()
    return {answers:[{id:question.id,selected:[question.options[1].label]}]}
  }}
  return {assign,store,path,defaults,channel,sent,reads,terminals,terminalId,credentials,service,exec,questions,approve,send,read,call,checkApproval}
}

test('only a live password prompt permits a single sensitive line',()=>{
  for(const value of ['Password: ','[sudo] password for fixture: ','[sudo] fixture 的密码：','Enter passphrase for key /tmp/demo:','\x1b[32m验证码：\x1b[0m','Verification code:']) assert.ok(terminalPrompt(value),value)
  for(const value of ['','Password:\r\n','Password: \n$ ','normal output','password changed:','user@demo:~$ ']) assert.equal(terminalPrompt(value),undefined,value)
  for(const value of ['', 'x\ny','x\ry','x\x1b','x'.repeat(1025)]) assert.throws(()=>validatePrivateInput(value))
})

test('direct echoes are masked across every split, including before and inside ANSI colors',()=>{
  for(const [line,expected] of [[marker,'[redacted]'],['\x1b[32m'+marker+'\x1b[0m','\x1b[32m[redacted]\x1b[0m']]){
    const output=line+'\r\nOK'
    for(let i=0;i<=output.length;i++){
      const mask=new TerminalInputMask()
      mask.arm(marker)
      assert.equal(mask.filter(output.slice(0,i))+mask.filter(output.slice(i)),expected+'\r\nOK')
    }
  }
  const mask=new TerminalInputMask()
  mask.arm(marker)
  assert.equal(mask.filter('fixture-')+mask.filter('different'),'fixture-different')
})

test('a protected line leaves later prompts, ANSI output and coincidental matches intact',()=>{
  const mask=new TerminalInputMask()
  for(const [value,output] of [['$ example','\r\nOK\r\n$ '],['a','\r\nnormal data'],['0','\n\x1b[0m10'],['abcdef','\r\nabc']]){
    for(let i=0;i<=output.length;i++){
      mask.arm(value)
      assert.equal(mask.filter(output.slice(0,i))+mask.filter(output.slice(i)),output)
    }
  }
  mask.arm('run')
  assert.equal(mask.filter('r')+mask.filter('un\r\nrun tests\r\n$ '),'[redacted]\r\nrun tests\r\n$ ')
  assert.equal(mask.filter('run tests'),'run tests')
})

test('status text and color controls before the first newline survive every packet boundary',()=>{
  for(const [value,output] of [['0','\x1b[0m\r\nOK'],['$ example','ready $ '],['a','normal data\r\n'],['run','running\r\n'],['7','\x1b[37mOK\x1b[0m\r\n']]){
    for(let i=0;i<=output.length;i++){
      const mask=new TerminalInputMask()
      mask.arm(value)
      assert.equal(mask.filter(output.slice(0,i))+mask.filter(output.slice(i)),output)
      mask.clear()
    }
  }
})

test('one-time codes never offer the saved terminal password',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  for(const text of ['OTP: ','验证码：','Verification code: ','One-time password: ']){
    f.channel.emit('data','\r\n'+text)
    const result=await f.read()
    assert.equal(result.verificationCodePrompt,true)
    assert.doesNotMatch(result.next,/useTerminalCredential=true/)
    await assert.rejects(f.send({useTerminalCredential:true}),/verification code/i)
  }
  assert.deepEqual(f.questions,[])
  assert.deepEqual(f.reads,[])
  assert.deepEqual(f.sent,[])
})

test('changing from a vault login to an independent account clears the old login and terminal binding',async t=>{
  const f=await fixture(t)
  const login={...entry,id:'login',username:'shared-user'}
  await f.store.update(state=>{state.credentialEntries.push(login)})
  const linked={...host,username:login.username,authType:'password',credentialId:login.id}
  assert.equal((await f.assign(undefined,linked)).body.username,login.username)
  assert.equal((await f.assign(entry.id,linked)).body.terminalCredentialId,entry.id)
  const saved=await f.assign(undefined,host)
  assert.equal(saved.status,200)
  assert.equal(saved.body.username,host.username)
  assert.equal(saved.body.credentialId,undefined)
  assert.equal(f.store.terminalCredentialForConnection(linked),undefined)
  assert.equal(f.store.terminalCredential(host),undefined)
})

test('a terminal opened under a previous account accepts neither kind of sensitive input',async t=>{
  const f=await fixture(t)
  const changed={...host,username:'new-account'}
  assert.equal((await f.assign(undefined,changed)).status,200)
  assert.equal((await f.assign(entry.id,changed)).status,200)
  f.channel.emit('data','Password: ')
  await assert.rejects(f.send({useTerminalCredential:true}),/changed|No dedicated/)
  await assert.rejects(f.send({text:marker,sensitive:true}),/changed/)
  assert.deepEqual(f.sent,[])
  assert.deepEqual(f.reads,[])
  assert.deepEqual(f.questions,[])
})

test('revoking and reassigning the same entry cannot revive a pending approval',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  f.channel.emit('data','Password: ')
  f.approve(async()=>{await f.assign(null);await f.assign(entry.id)})
  await assert.rejects(f.send({useTerminalCredential:true}),/changed/)
  assert.deepEqual(f.sent,[])
  assert.deepEqual(f.reads,[])
})

test('manual keystrokes queued out of order take priority over pending sensitive input',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  f.channel.emit('data','Password: ')
  f.approve(()=>f.terminals.writeOrdered('owner',f.terminalId,1,'b'))
  await assert.rejects(f.send({useTerminalCredential:true}),/changed/)
  assert.deepEqual(f.reads,[])
  f.terminals.writeOrdered('owner',f.terminalId,0,'a')
  assert.deepEqual(f.sent,['a','b'])
})

test('a password-like line is advisory and does not block or change ordinary input',async t=>{
  const f=await fixture(t)
  f.channel.emit('data','Password: ')
  assert.equal((await f.read()).passwordPrompt,true)
  const request=f.send({text:'leave this field empty',submit:false})
  await new Promise(r=>setImmediate(r))
  f.channel.emit('data','leave this field empty')
  assert.equal((await request).viewport,'leave this field empty')
  assert.deepEqual(f.sent,['leave this field empty'])
  assert.equal(f.terminals.activity('owner',true)[0].commands[0].command,'leave this field empty')
  assert.deepEqual(f.reads,[])
  assert.deepEqual(f.questions,[])
})

test('the next input ends masking even if the server never echoed or sent a newline',async t=>{
  const f=await fixture(t)
  f.channel.emit('data','Password: ')
  await f.send({text:'run',sensitive:true})
  const request=f.send({text:'run tests'})
  await new Promise(r=>setImmediate(r))
  f.channel.emit('data','run tests\r\nOK\r\n$ ')
  assert.equal((await request).viewport,'run tests\r\nOK\r\n$ ')
  assert.deepEqual(f.terminals.activity('owner',true)[0].commands.map(item=>item.command),['[redacted]','run tests'])
})

test('provided input respects normal approval and masks the activity history, stream, tool results and scrollback',async t=>{
  const f=await fixture(t)
  const args={text:marker,sensitive:true}
  assert.equal((await f.checkApproval(args)).kind,'ask')
  await assert.rejects(f.send(args),/password prompt/)
  f.channel.emit('data','Password: ')
  assert.equal((await f.read()).passwordPrompt,true)
  await assert.rejects(f.send({...args,submit:false}),/password prompt/)
  await assert.rejects(f.send({...args,text:'one\ntwo'}),/single nonempty/)
  assert.deepEqual(f.sent,[])
  const live=[]
  f.terminals.get('owner',f.terminalId).subscribeOutput(out=>live.push(out.data))
  const request=f.send(args)
  await new Promise(r=>setImmediate(r))
  assert.deepEqual(f.sent,[marker+'\n'])
  f.channel.emit('data',marker.slice(0,8))
  f.channel.stderr.emit('data',marker.slice(8)+'\r\nOK\r\n$ ')
  const result=await request
  assert.equal(result.viewport,'[redacted]\r\nOK\r\n$ ')
  const history=f.terminals.activity('owner',true)
  assert.equal(history[0].commands[0].command,'[redacted]')
  assert.equal(live.join(''),'[redacted]\r\nOK\r\n$ ')
  assert.ok(!JSON.stringify([history,await f.read(),f.terminals.readOutput('owner',f.terminalId,0)]).includes(marker))
  assert.ok(!(await readFile(f.path,'utf8')).includes(marker))
})

test('the preset is an explicit local assignment to a verified profile and a separate vault password',async t=>{
  const f=await fixture(t)
  assert.equal((await f.assign('key')).status,400)
  assert.equal((await f.assign(entry.id,{...host,host:'different.test'})).status,409)
  assert.equal((await f.assign(entry.id,{...host,credentialId:entry.id})).status,400)
  assert.equal((await f.assign(entry.id)).body.terminalCredentialId,entry.id)
  const reopened=await SshStore.open(f.path,f.defaults)
  assert.equal(reopened.terminalCredential(host),entry.id)
  assert.deepEqual(reopened.credentialUsage(entry.id),{references:1,usedForLogin:false})
  const list=await f.call('ssh_list',{})
  assert.equal(list.profiles[0].terminalCredentialConfigured,true)
  assert.ok(!JSON.stringify(list).includes(entry.id))
  await f.store.update(state=>{state.credentialEntries[0].updatedAt++})
  assert.equal(f.store.terminalCredential(host),undefined)
  await f.assign(entry.id)
  await f.store.update(state=>{state.profiles[0].hostFingerprint='SHA256:changed'})
  assert.equal(f.store.terminalCredential(host),undefined)
  await f.store.update(state=>{state.profiles[0].hostFingerprint=host.hostFingerprint})
  assert.equal(f.store.terminalCredential(host),undefined)
  await f.assign(entry.id)
  assert.equal((await f.assign(null)).body.terminalCredentialId,undefined)
  assert.deepEqual(f.store.credentialUsage(entry.id),{references:0,usedForLogin:false})
  assert.deepEqual(f.reads,[])
})

test('a credential used for another SSH or FTP login cannot serve as a terminal password',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  await f.store.update(state=>state.profiles.push({...host,id:'other',host:'other.test',authType:'password',credentialId:entry.id}))
  assert.equal(f.store.terminalCredential(host),undefined)
  assert.deepEqual(f.store.credentialUsage(entry.id),{references:1,usedForLogin:true})
  assert.equal((await f.assign(entry.id)).status,400)
  await f.store.update(state=>{
    state.profiles.pop()
    state.ftpProfiles.push({id:'files',credentialId:entry.id,proxy:{type:'none'},protocol:'ftp',username:'fixture'})
  })
  assert.equal((await f.assign(entry.id)).status,400)
  assert.deepEqual(f.reads,[])
})

test('preset input needs fresh confirmation, checks the prompt again, and never falls back to the login password',async t=>{
  const f=await fixture(t)
  const args={useTerminalCredential:true}
  assert.equal((await f.checkApproval(args)).kind,'ask')
  f.channel.emit('data','Password: ')
  await assert.rejects(f.send(args),/No dedicated/)
  await f.assign(entry.id)
  await assert.rejects(f.send({...args,text:'x'}),/Omit text/)
  assert.equal((await f.send(args)).cancelled,true)
  assert.deepEqual(f.questions[0].intent,{kind:'approval',approve:f.questions[0].options[1].label,reject:f.questions[0].options[0].label})
  assert.ok(f.questions[0].detail.includes(host.host) && f.questions[0].detail.includes(f.terminalId))
  f.exec.agent.session.header.origin='subagent'
  await assert.rejects(f.send(args),/owning user session/)
  delete f.exec.agent.session.header.origin
  f.approve(()=>f.channel.emit('data','\r\n$ '))
  await assert.rejects(f.send(args),/changed/)
  f.channel.emit('data','\r\nPassword: ')
  f.approve(()=>f.assign(null))
  await assert.rejects(f.send(args),/changed/)
  assert.deepEqual(f.reads,[])
  assert.deepEqual(f.sent,[])
  await f.assign(entry.id)
  f.approve()
  const result=await f.send(args)
  assert.deepEqual(f.sent,[marker+'\n'])
  assert.deepEqual(f.reads,[entry.id])
  assert.ok(!JSON.stringify([result,f.questions,f.terminals.activity('owner',true)]).includes(marker))
  f.channel.emit('data',marker.slice(0,6))
  await assert.rejects(f.send(args),/No active password prompt/)
  f.channel.emit('data',marker.slice(6))
  assert.ok(!(await f.read()).text.includes(marker))
  f.channel.emit('data','\r\n')
  assert.ok((await f.read()).text.includes('[redacted]'))
  await assert.rejects(f.send(args),/No active password prompt/)
})

test('no release without a native confirmation channel or after a changed host, grant or cancelled task',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  f.channel.emit('data','Password: ')
  const send=()=>f.send({useTerminalCredential:true})
  const events=f.exec.agent.session.snapshotEvents
  f.exec.agent.session.snapshotEvents=()=>[]
  await assert.rejects(send(),/cannot confirm/)
  assert.equal(f.questions.length,0)
  f.exec.agent.session.snapshotEvents=events
  f.service.ask=async()=>{throw Object.assign(new Error(),{code:'NO_PROVIDER'})}
  await assert.rejects(send(),/cannot confirm/)
  f.service.ask=async()=>{throw Object.assign(new Error(),{code:'ASK_CANCELLED'})}
  assert.equal((await send()).cancelled,true)
  f.approve(()=>f.store.update(state=>{state.profiles[0].host='new.test'}))
  await assert.rejects(send(),/changed/)
  await f.store.update(state=>{state.profiles[0].host=host.host})
  await f.assign(entry.id)
  f.approve(()=>f.store.update(state=>{state.injections[0].permission='exec'}))
  await assert.rejects(send(),/interactive terminals/)
  await f.store.update(state=>{state.injections[0].permission='terminal'})
  const controller=new AbortController()
  f.exec.signal=controller.signal
  f.approve(()=>controller.abort())
  await assert.rejects(send(),{name:'AbortError'})
  assert.deepEqual(f.sent,[])
  assert.deepEqual(f.reads,[])
})

test('a manual takeover during the vault read cancels the pending input',async t=>{
  const f=await fixture(t)
  await f.assign(entry.id)
  f.channel.emit('data','Password: ')
  f.approve()
  f.credentials.readEntry=async()=>{
    f.terminals.write('owner',f.terminalId,'manual')
    return {password:marker}
  }
  await assert.rejects(f.send({useTerminalCredential:true}),/changed/)
  assert.deepEqual(f.sent,['manual'])
  f.channel.emit('data',' \x1b[0m')
  assert.equal((await f.read()).passwordPrompt,undefined)
})

test('normal commands remain visible, completed sends detach abort listeners, closed sessions discard late data',async t=>{
  const f=await fixture(t)
  const controller=new AbortController()
  f.exec.signal=controller.signal
  const request=f.send({text:'pwd'})
  await new Promise(r=>setImmediate(r))
  f.channel.emit('data','/home/fixture\r\n$ ')
  assert.equal((await request).viewport,'/home/fixture\r\n$ ')
  controller.abort()
  assert.deepEqual(f.sent,['pwd\n'])
  assert.equal(f.terminals.activity('owner',true)[0].commands[0].command,'pwd')
  f.channel.emit('exit',0)
  f.channel.emit('data',marker)
  assert.ok(!JSON.stringify(f.terminals.activity('owner',true)).includes(marker))
})
