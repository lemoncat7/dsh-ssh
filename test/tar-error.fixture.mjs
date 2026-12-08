import assert from 'node:assert/strict'
import {Writable} from 'node:stream'
import {streamRemoteTar} from '../lib/remote-tar-download.js'
const mode=process.argv[2],controller=new AbortController()
const source={async download(path,target,signal){
 if(mode==='denied')throw Object.assign(new Error('Permission denied'),{code:3})
 if(mode==='partial'){target.write(Buffer.from('part'));throw Error('connection reset')}
 await new Promise(r=>setTimeout(r,30));signal.throwIfAborted();target.end(Buffer.alloc(32))
}}
const destination=new Writable({write(chunk,encoding,done){done(mode==='client-close'?new Error('client disconnected'):undefined)}})
if(mode==='abort')setTimeout(()=>controller.abort(new Error('cancelled')),10)
await assert.rejects(streamRemoteTar(source,[{kind:'file',sourcePath:'/file',relativePath:'file',size:32}],destination,controller.signal),/Permission denied|connection reset|client disconnected|cancelled|premature close/)
await new Promise(r=>setTimeout(r,80))
console.log('survived '+mode)
