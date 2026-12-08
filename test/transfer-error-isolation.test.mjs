import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import test from 'node:test'
const run=promisify(execFile)
for(const mode of ['open','write','endpoint-open','endpoint-write','ai-open','ai-write','late-close','reset']){
 test(`upload ${mode} fails only its request and leaves the HTTP host alive`,async()=>{
  const {stdout,stderr}=await run(process.execPath,['--unhandled-rejections=strict','test/upload-error.fixture.mjs',mode],{cwd:new URL('../',import.meta.url),timeout:15000})
  assert.match(stdout,new RegExp('survived '+mode));assert.doesNotMatch(stderr,/Unhandled|uncaught|ERR_UNHANDLED/)
 })
}
for(const mode of ['denied','partial','client-close','abort']){
 test(`TAR download ${mode} cannot leave a process-fatal stream error or rejection`,async()=>{
  const {stdout,stderr}=await run(process.execPath,['--unhandled-rejections=strict','test/tar-error.fixture.mjs',mode],{cwd:new URL('../',import.meta.url),timeout:10000})
  assert.match(stdout,new RegExp('survived '+mode));assert.doesNotMatch(stderr,/Unhandled|uncaught|ERR_UNHANDLED/)
 })
}

test('real FTP permission denial never crashes the host after the source has already finished',async()=>{
 const {stdout,stderr}=await run(process.execPath,['--unhandled-rejections=strict','test/ftp-upload-error.fixture.mjs'],{cwd:new URL('../',import.meta.url),timeout:25000})
 assert.match(stdout,/survived real FTP 550/);assert.doesNotMatch(stderr,/Unhandled|uncaught|ERR_UNHANDLED/)
})
