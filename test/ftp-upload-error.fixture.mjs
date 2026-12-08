import assert from 'node:assert/strict'
import net from 'node:net'
import {createServer} from 'node:http'
import {Readable} from 'node:stream'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {connectFtpProfile} from '../lib/ftp-adapter.js'
import {connectSocket} from '../lib/proxy.js'
import {uploadEndpointFile} from '../lib/endpoint-upload.js'
import {SessionFileUploads} from '../lib/session-file-upload.js'
import {registerSshApi} from '../lib/api.js'
const sockets=new Set(),passives=new Set(),commands=[]
const unused=net.createServer();await new Promise(r=>unused.listen(0,'127.0.0.1',r));const unavailablePort=unused.address().port;await new Promise(r=>unused.close(r))
let refusal='550 Permission denied',gate='stor'
const control=net.createServer(socket=>{
 sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});socket.setEncoding('utf8');socket.write('220 Fixture ready\r\n')
 let input='',cwd='/',data,passive
 socket.on('data',chunk=>{input+=chunk;while(input.includes('\r\n')){const end=input.indexOf('\r\n'),line=input.slice(0,end);input=input.slice(end+2);commands.push(line);const [verb]=line.split(' '),path=line.slice(verb.length+1)
 if(verb==='USER')socket.write('331 Password required\r\n')
 else if(verb==='PASS')socket.write('230 Logged in\r\n')
 else if(verb==='FEAT')socket.write('211 No features\r\n')
 else if(['TYPE','STRU','OPTS'].includes(verb))socket.write('200 OK\r\n')
 else if(verb==='PWD')socket.write(`257 "${cwd}"\r\n`)
 else if(verb==='CWD'){if(path==='/'||path==='/restricted'){cwd=path;socket.write('250 Changed\r\n')}else socket.write('550 Not a directory\r\n')}
 else if(verb==='EPSV'){if(gate==='data-connect'){socket.write(`229 Entering Extended Passive Mode (|||${unavailablePort}|)\r\n`);continue}passive=net.createServer(s=>{data=s;sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s))});passives.add(passive);passive.listen(0,'127.0.0.1',()=>socket.write(`229 Entering Extended Passive Mode (|||${passive.address().port}|)\r\n`))}
 else if(verb==='LIST'){socket.write('150 Listing\r\n');data?.end(cwd==='/'?'dr-xr-xr-x 1 test test 0 Jan 01 2026 restricted\r\n':'');setTimeout(()=>{socket.write('226 Complete\r\n');passive?.close()},5)}
 else if(verb==='STOR'){setTimeout(()=>{socket.write(refusal+'\r\n');data?.destroy();passive?.close()},30)}
 else if(verb==='QUIT')socket.end('221 Bye\r\n')
 else socket.write('502 Unsupported\r\n')
 }})
})
await new Promise(r=>control.listen(0,'127.0.0.1',r))
const profile={id:'f',name:'FTP',protocol:'ftp',host:'127.0.0.1',port:control.address().port,username:'test',proxy:{type:'none'},initialPath:'/',connectTimeoutMs:1500,createdAt:1,updatedAt:1}
const dialer={connect:(h,p,route,timeout,signal)=>connectSocket(h,p,timeout,signal)}
const files={connect:(id,signal)=>connectFtpProfile(profile,'fixture',dialer,signal)}
let route;registerSshApi({register(v){route=v;return()=>{}}},'/ssh-local/v1',{files})
const http=createServer((req,res)=>req.url==='/alive'?res.end('alive'):void route.handler(req,res));await new Promise(r=>http.listen(0,'127.0.0.1',r))
const root=await mkdtemp(join(tmpdir(),'ftp-denied-'));await writeFile(join(root,'tiny.txt'),'tiny')
const service=new SessionFileUploads(files),watchdog=setTimeout(()=>{throw Error('FTP fixture timed out')},20000)
try{
 for(const bytes of [Buffer.alloc(0),Buffer.from('tiny'),Buffer.alloc(262144)]){
  await assert.rejects(uploadEndpointFile(files,'ftp:f','/restricted','upload.bin',Readable.from([bytes]),new AbortController().signal,bytes.length),e=>e.code===550&&/Permission denied/.test(e.message))
  await new Promise(r=>setTimeout(r,20));assert.equal(await(await fetch(`http://127.0.0.1:${http.address().port}/alive`)).text(),'alive')
 }
 await assert.rejects(service.upload({endpointId:'ftp:f',localPath:'tiny.txt',sessionDirectory:root,remoteDirectory:'/restricted'},new AbortController().signal,()=>{}),e=>e.code===550)
 const response=await fetch(`http://127.0.0.1:${http.address().port}/ssh-local/v1/file-transfer/upload?endpointId=ftp:f&directory=/restricted&name=tiny.txt`,{method:'PUT',headers:{'X-DSH-SSH-Request':'1'},body:'tiny'})
 assert.equal(response.status,403);assert.match((await response.json()).error,/Permission denied/)
 refusal='552 Quota exceeded';await assert.rejects(uploadEndpointFile(files,'ftp:f','/restricted','upload.bin',Readable.from(['tiny']),new AbortController().signal,4),e=>e.code===552)
 gate='data-connect';await assert.rejects(uploadEndpointFile(files,'ftp:f','/restricted','upload.bin',Readable.from(['tiny']),new AbortController().signal,4),/ECONNREFUSED|connect/i)
 await new Promise(r=>setTimeout(r,80));assert.equal(await(await fetch(`http://127.0.0.1:${http.address().port}/alive`)).text(),'alive');assert.ok(commands.some(c=>c.startsWith('STOR ')))
 console.log('survived real FTP 550 refusal for empty/small/large HTTP and AI uploads, quota refusal and failed data connection')
}finally{clearTimeout(watchdog);service.close();http.closeAllConnections();await new Promise(r=>http.close(r));for(const s of sockets)s.destroy();for(const s of passives)s.close();await new Promise(r=>control.close(r));await rm(root,{recursive:true,force:true})}
