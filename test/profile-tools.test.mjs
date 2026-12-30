import {createServer} from 'node:http'
import {registerSshApi} from '../lib/api.js'
import {SshConnector} from '../lib/connector.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {SshStore} from '../lib/store.js'
import {SshCredentialVault} from '../lib/credentials.js'
import {registerSshTools} from '../lib/tools.js'
import {Context} from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import {dispatchTool} from './runtime-022.mjs'

async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'ssh-profile-tools-'))
 const store=await SshStore.open(join(root,'state.json'),{allowPublicBind:false,defaultCommandTimeoutMs:30000,maxOutputChars:32000})
 const records=new Map()
 const provider={readRecord:async key=>records.get(key),describeRecord:async key=>({configured:records.has(key),writable:true}),
  modifyRecord:async(key,update)=>{records.set(key,await update(records.get(key)))},deleteRecord:async key=>{records.delete(key)}}
 const vault=new SshCredentialVault(provider),registered=new Map()
 const ctx={provide:()=>()=>{},agents:{list:()=>[]},on:()=>()=>{},tools:{register:tool=>{registered.set(tool.name,tool);return()=>registered.delete(tool.name)}}}
 const connector={connect:async()=>assert.fail('saving must not connect')}
 const dispose=registerSshTools(ctx,store,connector,{},{},{endpoint:()=>undefined},{},vault)
 t.after(async()=>{dispose();await rm(root,{recursive:true,force:true})})
 const exec={agent:{session:{id:'owner',header:{cwd:root}}},signal:new AbortController().signal}
 const entry=registered.get('ssh')
 const call=(tool,args,execution=exec)=>entry.execute({action:'call',tool,arguments:args},execution)
 return {store,vault,records,registered,entry,call,exec,root}
}
const ssh=(host='ssh.example.test',authType='password')=>({name:'测试主机',host,username:'test',authType,group:'开发组',tags:['AI新增']})
const ftp=(protocol='ftp')=>({name:'测试文件连接',host:'files.example.test',protocol,username:'ftp-user',initialPath:'/uploads'})

test('unmounted sessions discover both creation operations through the single ssh entry without gaining access',async t=>{
 const f=await fixture(t)
 assert.deepEqual([...f.registered.keys()],['ssh'])
 const list=JSON.parse(await f.entry.execute({action:'list'},f.exec)).operations.map(x=>x.name)
 assert.ok(list.includes('ssh_profile_create'));assert.ok(list.includes('ftp_profile_create'));assert.ok(!list.includes('ssh_exec'))
 const schema=JSON.parse(await f.entry.execute({action:'describe',tool:'ssh_profile_create'},f.exec))
 assert.ok(schema.parameters.required.includes('profile'))
 assert.ok(schema.parameters.properties.profile.required.includes('host'))
 const created=JSON.parse(await f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'saved-secret'}}))
 assert.equal(created.created,true);assert.equal(created.mounted,false);assert.equal(created.connected,false)
 assert.equal(created.endpointId,'sftp:'+created.profile.id)
 assert.equal(f.store.injection('owner'),undefined)
 await assert.rejects(f.call('ssh_exec',{profileId:created.profile.id,command:'true'}),/permission mode/)
 await assert.rejects(f.call('file_directory_list',{endpointId:created.endpointId,path:'/'}),/permission mode/)
})

test('SSH creation persists group and connection settings while storing passwords and keys only in the connection credential provider',async t=>{
 const f=await fixture(t)
 const samples=[['password',{password:'password-DO-NOT-ECHO'}],['private-key',{privateKey:'PEM-DO-NOT-ECHO',passphrase:'phrase-DO-NOT-ECHO'}],['agent',{}]]
 for(const [authType,secrets] of samples){
  const output=await f.call('ssh_profile_create',{profile:{...ssh(authType+'.example.test',authType),port:2222},secrets})
  const result=JSON.parse(output),saved=f.store.profile(result.profile.id)
  assert.equal(saved.port,2222);assert.equal(saved.group,'开发组');assert.deepEqual(saved.tags,['AI新增'])
  assert.deepEqual(await f.vault.read(saved.id),secrets)
  for(const secret of Object.values(secrets)){assert.ok(!output.includes(secret));assert.ok(!(await readFile(join(f.root,'state.json'),'utf8')).includes(secret))}
 }
 const reopened=await SshStore.open(join(f.root,'state.json'),f.store.settings())
 assert.equal(reopened.profiles().length,3)
 assert.equal(reopened.injection('owner'),undefined)
})

test('FTP, explicit and implicit FTPS use their default ports and support password and anonymous authentication',async t=>{
 const f=await fixture(t)
 for(const [protocol,port] of [['ftp',21],['ftps-explicit',21],['ftps-implicit',990]]){
  const output=await f.call('ftp_profile_create',{profile:ftp(protocol),secrets:{password:'ftp-DO-NOT-ECHO'}})
  const result=JSON.parse(output),saved=f.store.ftpProfile(result.profile.id)
  assert.equal(saved.port,port);assert.equal(saved.initialPath,'/uploads')
  assert.equal(result.endpointId,'ftp:'+saved.id)
  assert.deepEqual(await f.vault.readFtp(saved.id),{password:'ftp-DO-NOT-ECHO'})
  assert.ok(!output.includes('ftp-DO-NOT-ECHO'))
 }
 const before=f.records.size
 const {username,...anonymousDraft}=ftp()
 const anonymous=JSON.parse(await f.call('ftp_profile_create',{profile:{...anonymousDraft,authMode:'anonymous'}}))
 assert.equal(anonymous.profile.username,'anonymous');assert.equal(f.records.size,before)
 assert.equal(f.store.injection('owner'),undefined)
 assert.ok(!(await readFile(join(f.root,'state.json'),'utf8')).includes('ftp-DO-NOT-ECHO'))
})

test('bad schemas, missing credentials, foreign credential types, absent ownership and cancellation do not save profiles',async t=>{
 const f=await fixture(t)
 for(const args of [{profile:{...ssh(),port:0},secrets:{password:'x'}},{profile:ssh()},{profile:{...ssh(),authType:'invalid'}},{profile:{...ssh(),credentialId:'unknown'}},{profile:{...ssh(),extra:'invalid'},secrets:{password:'x'}}]){
  await assert.rejects(f.call('ssh_profile_create',args))
 }
 await assert.rejects(f.call('ftp_profile_create',{profile:ftp()}),/password/)
 await assert.rejects(f.call('ftp_profile_create',{profile:{...ftp(),protocol:'sftp'}}))
 await assert.rejects(f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'x'}},{...f.exec,agent:undefined}),/owning DSH session/)
 await assert.rejects(f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'x'}},{...f.exec,signal:AbortSignal.abort()}))
 assert.equal(f.store.profiles().length,0);assert.equal(f.store.ftpProfiles().length,0);assert.equal(f.records.size,0)
})

test('concurrent duplicate SSH creation commits once and removes the losing credential record',async t=>{
 const f=await fixture(t)
 const results=await Promise.allSettled([f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'first'}}),f.call('ssh_profile_create',{profile:{...ssh(),'name':'第二个名字'},secrets:{password:'second'}})])
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
 assert.equal(f.store.profiles().length,1);assert.equal(f.records.size,1)
 const rejected=results.find(r=>r.status==='rejected').reason
 assert.equal(rejected.code,'DUPLICATE_PROFILE_ENDPOINT')
 assert.doesNotMatch(rejected.message,/测试主机|第二个名字|first|second/)
})

test('failed configuration persistence rolls back newly saved SSH and FTP secrets',async t=>{
 const f=await fixture(t)
 f.store.update=async()=>{throw Error('save failed')}
 await assert.rejects(f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'rollback-secret'}}),/save failed/)
 await assert.rejects(f.call('ftp_profile_create',{profile:ftp(),secrets:{password:'rollback-secret'}}),/save failed/)
 assert.equal(f.records.size,0);assert.equal(f.store.profiles().length,0);assert.equal(f.store.ftpProfiles().length,0)
})

test('existing credential references stay in the vault and do not copy their secret into a new profile',async t=>{
 const f=await fixture(t),now=Date.now()
 await f.store.update(s=>s.credentialEntries.push({id:'saved',name:'用户给定凭据',username:'test',authType:'password',createdAt:now,updatedAt:now}))
 await f.vault.replaceEntry('saved',{password:'existing-DO-NOT-ECHO'})
 const before=f.records.size
 const {username,...ftpDraft}=ftp()
 for(const [tool,profile] of [['ssh_profile_create',{...ssh(),credentialId:'saved'}],['ftp_profile_create',{...ftpDraft,credentialId:'saved'}]]){
  const text=await f.call(tool,{profile}),result=JSON.parse(text)
  assert.equal(result.profile.credentialId,'saved');assert.equal(result.profile.username,'test');assert.ok(!text.includes('existing-DO-NOT-ECHO'))
 }
 assert.equal(f.records.size,before)
})

test('the native tool runtime dispatches connection creation through ssh and validates the nested operation schema',async t=>{
 const f=await fixture(t),ctx=new Context()
 const prompt=ctx.plugin(SystemPrompt);await prompt
 const runtime=ctx.plugin(ToolRuntime);await runtime
 t.after(async()=>{await runtime.dispose();await prompt.dispose()})
 const unregister=ctx.tools.register(f.entry);t.after(unregister)
 const created=await dispatchTool(ctx.tools,{...f.exec,callId:'create-host',name:'ssh',arguments:{action:'call',tool:'ssh_profile_create',arguments:{profile:ssh('native.example.test','agent')}}})
 assert.equal(created.isError,false,JSON.stringify(created.content))
 assert.equal(f.store.profiles().length,1)
 const run=(tool,args)=>dispatchTool(ctx.tools,{...f.exec,callId:tool,name:'ssh',arguments:{action:'call',tool,arguments:args}})
 const saved=await run('ssh_profile_create',{profile:ssh('native-password.example.test'),secrets:{password:'native-DO-NOT-ECHO'}})
 assert.equal(saved.isError,false)
 const promoted=await run('ssh_profile_save_to_vault',{profileId:f.store.profiles()[1].id})
 assert.equal(promoted.isError,false)
 assert.doesNotMatch(JSON.stringify([saved.content,promoted.content]),/DO-NOT-ECHO/)
 assert.equal(f.store.profiles()[1].credentialId,f.store.credentialEntries()[0].id)
 const bad=await dispatchTool(ctx.tools,{...f.exec,callId:'bad-profile',name:'ssh',arguments:{action:'call',tool:'ftp_profile_create',arguments:{profile:{name:'missing host'}}}})
 assert.equal(bad.isError,true)
 assert.equal(f.store.ftpProfiles().length,0)
})

test('ssh saves and links a named vault login with only the proxy password remaining local',async t=>{
 const f=await fixture(t)
 const profile={...ssh(),proxy:{type:'http',host:'proxy.example.test',port:8080,username:'proxy'}}
 const secrets={password:'login-DO-NOT-ECHO',proxyPassword:'proxy-DO-NOT-ECHO'}
 const text=await f.call('ssh_profile_create',{profile,secrets,saveToVault:true,vaultName:'共享登录'})
 const {profile:saved,credential,mounted}=JSON.parse(text)
 assert.deepEqual(credential,{source:'vault',entryId:saved.credentialId,entryName:'共享登录',created:true})
 assert.equal(mounted,false)
 assert.equal(f.store.injection('owner'),undefined)
 assert.deepEqual(await f.vault.readEntry(saved.credentialId),{password:secrets.password})
 assert.deepEqual(await f.vault.read(saved.id),{proxyPassword:secrets.proxyPassword})
 const path=join(f.root,'state.json')
 assert.doesNotMatch(text+await readFile(path,'utf8'),/DO-NOT-ECHO/)
 const store=await SshStore.open(path,f.store.settings())
 assert.equal(store.profile(saved.id).credentialId,saved.credentialId)
 assert.deepEqual(store.credentialUsage(saved.credentialId),{references:1,usedForLogin:true})
 const connector=new SshConnector(store,f.vault)
 t.after(()=>connector.close())
 connector.connectResolved=async (profile,secrets)=>secrets
 assert.deepEqual(await connector.connect(saved.id),secrets)
 await f.vault.replaceEntry(saved.credentialId,{password:'rotated',proxyPassword:'never-share'})
 assert.deepEqual(await connector.connect(saved.id),{password:'rotated',proxyPassword:secrets.proxyPassword})
 assert.deepEqual(await connector.connectDraft(saved,{proxyPassword:'preview'}),{password:'rotated',proxyPassword:'preview'})
})

test('ssh can separately create an unlinked password and reuse its ID without guessing credentials',async t=>{
 const f=await fixture(t)
 const list=JSON.parse(await f.entry.execute({action:'list'},f.exec))
 assert.ok(list.operations.some(op=>op.name==='ssh_credential_create'))
 const schema=JSON.parse(await f.entry.execute({action:'describe',tool:'ssh_credential_create'},f.exec))
 assert.deepEqual(schema.parameters.required.sort(),['name','password','username'])
 const input={name:'独立条目',username:'owner',password:'vault-DO-NOT-ECHO'}
 const text=await f.call('ssh_credential_create',input)
 assert.doesNotMatch(text,/DO-NOT-ECHO/)
 const {credentialId,linked}=JSON.parse(text)
 assert.equal(linked,false)
 assert.equal(f.store.credentialUsage(credentialId).references,0)
 assert.equal(f.store.profiles().length,0)
 const profile={name:'复用',host:'test.example.test',credentialId}
 for(const args of [{profile,saveToVault:true},{profile,secrets:{password:'another'}},{profile:{...profile,username:'different'}},{profile:ssh(),vaultName:'ignored',secrets:{password:'a'}},{profile:ssh(undefined,'agent'),saveToVault:true},{profile:ssh(),saveToVault:true}]){
  await assert.rejects(f.call('ssh_profile_create',args))
 }
 await assert.rejects(f.call('ssh_credential_create',{...input,password:'new'}),{code:'DUPLICATE_CREDENTIAL_NAME'})
 await assert.rejects(f.call('ssh_credential_create',{...input,password:''}))
 const saved=JSON.parse(await f.call('ssh_profile_create',{profile}))
 assert.equal(saved.profile.username,input.username)
 assert.equal(saved.profile.authType,'password')
 assert.deepEqual(saved.credential,{source:'vault',entryId:credentialId,entryName:input.name,created:false})
 assert.equal(f.store.credentialUsage(credentialId).references,1)
 assert.deepEqual(await f.vault.readEntry(credentialId),{password:input.password})
 assert.equal(f.records.size,1)
})

test('concurrent host and vault creation rolls back duplicate endpoints and failed persistence',async t=>{
 const f=await fixture(t)
 const create=name=>f.call('ssh_profile_create',{profile:{...ssh(),name},secrets:{password:'login'},saveToVault:true})
 const results=await Promise.allSettled([create('one'),create('two')])
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
 assert.equal(results.find(r=>r.status==='rejected').reason.code,'DUPLICATE_PROFILE_ENDPOINT')
 assert.equal(f.store.credentialEntries().length,1)
 assert.equal(f.store.credentialEntries()[0].name,f.store.profiles()[0].name)
 f.store.persist=async()=>{throw Error('failed write')}
 await assert.rejects(f.call('ssh_profile_create',{profile:ssh('other.example.test'),secrets:{password:'login',proxyPassword:'proxy'},saveToVault:true}),/failed write/)
 assert.equal(f.records.size,1)
 assert.equal(f.store.profiles().length,1)
 assert.equal(f.store.credentialEntries().length,1)
})

test('browser API previews without saving, creates a linked host and migrates only matching usernames with rollback',async t=>{
 const f=await fixture(t)
 let route,previews=0
 const connector={async connectDraft(profile,secrets){previews++;assert.equal(profile.credentialId,undefined);assert.equal(secrets.password,'initial');return {close(){}}}}
 registerSshApi({register(r){route=r;return ()=>{}}},'/ssh-local/v1',{store:f.store,credentials:f.vault,connector})
 const server=createServer((req,res)=>{void route.handler(req,res)})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(()=>new Promise(resolve=>server.close(resolve)))
 const request=async (suffix,body,status,method='POST')=>{
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/ssh-local/v1/profiles'+suffix,{
   method,headers:{'Content-Type':'application/json','X-DSH-SSH-Request':'1'},body:JSON.stringify(body),
  })
  const value=await response.json()
  assert.equal(response.status,status,JSON.stringify(value))
  return value
 }
 const input={profile:ssh(),secrets:{password:'initial'},saveToVault:true}
 await request('/test-draft',input,200)
 assert.equal(previews,1);assert.equal(f.records.size,0)
 const linked=await request('',input,201)
 assert.equal(linked.credential.source,'vault')
 assert.equal(linked.credential.entryName,input.profile.name)
 await f.vault.replace(linked.id,{password:'legacy-login',proxyPassword:'preserve-proxy'})
 let preview
 connector.connectDraft=async (_profile,secrets)=>{preview=secrets;return {close(){}}}
 await request('/test-draft',{profileId:linked.id,profile:input.profile},200)
 assert.deepEqual(preview,{proxyPassword:'preserve-proxy'})
 const profile={...ssh('another.example.test'),name:'第二台'}
 const local=await request('',{profile,secrets:{password:'original'}},201)
 assert.equal(local.credential.source,'profile')
 const edit=(extra,status)=>request('/'+local.id,{profile,saveToVault:true,...extra},status,'PUT')
 await edit({profile:{...profile,username:'another'}},400)
 await edit({vaultName:input.profile.name},409)
 assert.deepEqual(await f.vault.read(local.id),{password:'original'})
 const persist=f.store.persist
 f.store.persist=async()=>{throw Error('disk unavailable')}
 await edit({},500)
 f.store.persist=persist
 assert.equal(f.store.credentialEntries().length,1)
 assert.equal(f.store.profile(local.id).credentialId,undefined)
 assert.deepEqual(await f.vault.read(local.id),{password:'original'})
 const migrated=await edit({},200)
 assert.equal(migrated.credential.entryName,profile.name)
 assert.deepEqual(await f.vault.readEntry(migrated.credentialId),{password:'original'})
 assert.deepEqual(await f.vault.read(local.id),{})
 const reused=await request('/'+local.id,{profile:{...profile,credentialId:linked.credentialId}},200,'PUT')
 assert.equal(reused.credential.entryId,linked.credentialId)
 assert.equal(f.store.credentialUsage(linked.credentialId).references,2)
 await request('/'+local.id,{profile},400,'PUT')
})

test('a follow-up can promote only an unchanged password login just created by the same live session',async t=>{
 const f=await fixture(t)
 const create=async host=>JSON.parse(await f.call('ssh_profile_create',{profile:ssh(host),secrets:{password:'move-DO-NOT-ECHO'}})).profile.id
 const profileId=await create('follow-up.example.test')
 const promote=(id,exec)=>f.call('ssh_profile_save_to_vault',{profileId:id,vaultName:'刚新增的账号'},exec)
 await assert.rejects(promote(profileId,{...f.exec,agent:{session:{id:'other'}}}),/仅能转存/)
 assert.deepEqual(await f.vault.read(profileId),{password:'move-DO-NOT-ECHO'})
 const text=await promote(profileId)
 assert.doesNotMatch(text,/DO-NOT-ECHO/)
 const result=JSON.parse(text)
 assert.equal(result.linked,true)
 assert.equal(result.credential.entryId,f.store.profile(profileId).credentialId)
 assert.deepEqual(await f.vault.readEntry(result.credential.entryId),{password:'move-DO-NOT-ECHO'})
 assert.deepEqual(await f.vault.read(profileId),{})
 await assert.rejects(promote(profileId),/仅能转存/)
 const changed=await create('changed.example.test')
 await f.store.update(state=>{state.profiles.find(item=>item.id===changed).updatedAt++})
 await assert.rejects(promote(changed),/仅能转存/)
 assert.equal(f.store.credentialEntries().length,1)
 assert.equal(f.store.injection('owner'),undefined)
})

test('competing follow-ups commit only one link and never restore a stale local password',async t=>{
 const f=await fixture(t)
 const {profile}=JSON.parse(await f.call('ssh_profile_create',{profile:ssh(),secrets:{password:'move-once'}}))
 const results=await Promise.allSettled(['one','two'].map(vaultName=>f.call('ssh_profile_save_to_vault',{profileId:profile.id,vaultName})))
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
 const current=f.store.profile(profile.id)
 assert.deepEqual(await f.vault.read(current.id),{})
 assert.deepEqual(await f.vault.readEntry(current.credentialId),{password:'move-once'})
 assert.equal(f.store.credentialEntries().length,1)
 assert.equal(f.records.size,1)
})
