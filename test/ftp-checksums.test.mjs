import assert from 'node:assert/strict'
import test from 'node:test'
import { createFtpServer } from './fixtures/ftp-server.mjs'
import { connectFtpProfile } from '../lib/ftp-adapter.js'
import { NetworkDialer } from '../lib/network-dialer.js'
import { readRemoteFilePreview } from '../lib/remote-file-preview.js'
import { renameRemoteEntry } from '../lib/remote-entry-operations.js'
import { checksumCommands, queryFtpChecksums } from '../lib/ftp-checksums.js'

const md5='a'.repeat(32), sha256='b'.repeat(64)
async function fixture(t,options) {
  const server=await createFtpServer(options)
  const session=await connectFtpProfile({
    id:'f',name:'FTP',protocol:'ftp',host:'127.0.0.1',port:server.port,username:'test',
    proxy:{type:'none'},initialPath:'/',connectTimeoutMs:3000,
  },'fixture',new NetworkDialer({},{}))
  t.after(async()=>{session.close();await server.close()})
  return {session,commands:server.commands}
}

test('MLSD facts supply checksums, ignoring unique IDs and invalid digests without RETR',async t=>{
  const {session,commands}=await fixture(t,{mlsdListing:
    'type=file;size=20;MD5='+md5+';SHA-256='+sha256+'; test.zip\r\n'+
    'type=file;size=13;unique='+md5+';sha256=bad; test.exe\r\n'})
  const first=await readRemoteFilePreview(session,'/test.zip')
  assert.deepEqual(first.checksums,{md5,sha256})
  const second=await readRemoteFilePreview(session,'/test.exe')
  assert.equal(second.checksums,undefined)
  assert.equal(second.canQueryChecksums,undefined)
  assert.ok(!commands.some(c=>/^(RETR|HASH|OPTS HASH|XMD5|XSHA)/.test(c)))
})

test('uses advertised control commands only for the selected file and never transfers a 5 GiB archive',async t=>{
  const {session,commands}=await fixture(t,{
    rootListing:'-rw-r--r-- 1 test test 5368709120 Jan 01 2026 资料 1.zip\r\n',
    controlReply:cmd=>({
      'FEAT':'211-Features\r\n HASH SHA-256*;SHA-1\r\n XMD5\r\n211 End',
      'HASH /资料 1.zip':'213 SHA-256 0-5368709120 '+sha256.toUpperCase()+' /资料 1.zip',
      'XMD5 /资料 1.zip':'250 '+md5,
    })[cmd],
  })
  const entry=await readRemoteFilePreview(session,'/资料 1.zip')
  assert.equal(entry.previewUnavailable,'too-large')
  assert.ok(entry.canQueryChecksums)
  assert.equal(commands.filter(c=>c.startsWith('HASH')).length,0)
  const selected=await session.stat(entry.path)
  assert.deepEqual(await session.checksums(selected),{md5,sha256})
  assert.deepEqual(commands.filter(c=>/^(RETR|HASH|OPTS HASH|XMD5|XSHA)/.test(c)),['OPTS HASH SHA-256','HASH /资料 1.zip','XMD5 /资料 1.zip'])
})

test('missing, refused, malformed, partial and wrong-algorithm checksums remain hidden', async()=>{
  const commands=checksumCommands(new Map([['XSHA256',''],['XMD5','']]))
  for(const message of ['550 '+md5,'213 0-4 '+sha256+' /test','213 SHA-256 '+md5,'213 '+sha256+' /elsewhere','213 not-a-digest']){
    assert.deepEqual(await queryFtpChecksums(commands,'/test',10,{},async()=>({message,code:Number(message.slice(0,3))})),{})
  }
  assert.deepEqual(await queryFtpChecksums(commands,'/test\nRETR /bad',10,{},async()=>assert.fail('unsafe path')), {})
})

test('FTP rename uses RNFR/RNTO within the same directory, without copying or deleting data',async t=>{
  const {session,commands}=await fixture(t,{controlReply:cmd=>cmd==='RNTO /新 名称.txt'?'250 OK':undefined})
  const rename=(name,check=()=>{})=>renameRemoteEntry(session,{directory:'/',sourceName:'hello.txt',name},t.signal,check)
  await assert.rejects(rename('docs'),{status:409})
  let checks=0
  await assert.rejects(rename('lost.txt',()=>{if(++checks===3)throw Error('revoked')}),/revoked/)
  assert.deepEqual(await rename('新 名称.txt'),{path:'/新 名称.txt'})
  assert.deepEqual(commands.filter(c=>/^(RNFR|RNTO|STOR|RETR|DELE)/.test(c)),['RNFR /hello.txt','RNTO /新 名称.txt'])
})
