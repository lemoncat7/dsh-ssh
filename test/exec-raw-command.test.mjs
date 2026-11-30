import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {executeSshCommand} from '../lib/exec.js'
import {normalizeProfileDraft} from '../lib/domain.js'
function connector(gate){return {async connect(){return {close(){},client:{exec(command,callback){const channel=new EventEmitter();channel.stderr=new EventEmitter();channel.setEncoding=channel.stderr.setEncoding=()=>{};channel.close=()=>{};callback(null,channel);queueMicrotask(()=>{const ok=gate(command);channel.emit('data',ok?'snapshot':'DENIED');channel.emit('exit',ok?0:126);channel.emit('close')})}}}}}}
test('restricted ForceCommand receives a default-directory command byte-for-byte',async()=>{
 for(const command of ['diag','diag vm-snapshot']){
  const result=await executeSshCommand(connector(received=>{assert.equal(received,command);return !/[&;|<>"\\]/.test(received)}),'h',command,1000,1000)
  assert.equal(result.exitCode,0);assert.equal(result.stdout,'snapshot')
 }
})
test('raw profile commands ignore a selected project directory; normal directory execution stays quoted',async()=>{
 const command='diag vm-snapshot',cwd="/srv/project's files"
 assert.equal((await executeSshCommand(connector(value=>value===command),'h',command,1000,1000,undefined,cwd,true)).exitCode,0)
 assert.equal((await executeSshCommand(connector(value=>{assert.equal(value,"cd -- '/srv/project'\"'\"'s files' && diag vm-snapshot");return true}),'h',command,1000,1000,undefined,cwd)).exitCode,0)
 const base={name:'Gate',host:'127.0.0.1',username:'test',authType:'agent'}
 assert.equal(normalizeProfileDraft({...base,rawCommand:true}).rawCommand,true)
 assert.throws(()=>normalizeProfileDraft({...base,rawCommand:'yes'}),/rawCommand/)
})
