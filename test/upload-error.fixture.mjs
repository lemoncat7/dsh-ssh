import ssh2 from 'ssh2'
import {createHash,generateKeyPairSync} from 'node:crypto'
import {createServer,request} from 'node:http'
import {registerSshApi} from '../lib/api.js'
import {SshConnector} from '../lib/connector.js'
import {openSftpFileSystemSession} from '../lib/sftp.js'
import {SessionFileUploads} from '../lib/session-file-upload.js'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
const phase=process.argv[2]??'open'
const root=await mkdtemp(join(tmpdir(),'ssh-upload-isolation-'));await writeFile(join(root,'file.bin'),Buffer.alloc(131072))
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}})
const peers=new Set()
const server=new ssh2.Server({hostKeys:[privateKey]},peer=>{peer.setNoDelay(true);peers.add(peer);peer.on('close',()=>peers.delete(peer));peer.on('error',()=>{});peer.on('authentication',ctx=>ctx.accept());peer.on('ready',()=>peer.on('session',accept=>accept().on('sftp',accept=>{const s=accept();s.on('REALPATH',(id,p)=>s.name(id,[{filename:p==='.'?'/home/test':p,longname:'',attrs:{}}]));s.on('STAT',(id,p)=>p==='/restricted'?s.attrs(id,{mode:0o040555,size:0,mtime:1,atime:1,uid:1,gid:1}):s.status(id,2));s.on('OPEN',(id,p,f)=>phase==='reset'?peer.end():phase.includes('open')?s.status(id,3):s.handle(id,Buffer.from('h')));s.on('WRITE',(id)=>s.status(id,3));s.on('CLOSE',id=>s.status(id,0));s.on('LSTAT',id=>s.status(id,2));s.on('UNLINK',id=>s.status(id,2))})))})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
if(phase==='late-close'){
 const Original=ssh2.Client
 ssh2.Client=class extends Original{
  emit(event,...args){const result=super.emit(event,...args);if(event==='close')queueMicrotask(()=>super.emit('error',new Error('late permission teardown error')));return result}
 }
}
const profile={id:'h',name:'Fixture',host:'127.0.0.1',port:server.address().port,username:'test',authType:'password',hostFingerprint:'SHA256:'+createHash('sha256').update(ssh2.utils.parseKey(privateKey).getPublicSSH()).digest('hex'),proxy:{type:'none'},connectTimeoutMs:5000,keepAliveIntervalMs:0}
const store={settings:()=>({}),profile:()=>profile}
const connector=new SshConnector(store,{read:async()=>({password:'test'})})
const endpoint={id:'sftp:h',kind:'sftp',protocol:'sftp',name:'Fixture',address:'loopback',initialPath:'/restricted'}
const files={connect:(id,signal)=>openSftpFileSystemSession(connector,'h',endpoint,signal)}
let route;registerSshApi({register(v){route=v;return()=>{}}},'/ssh-local/v1',{connector,files,store})
const http=createServer((req,res)=>req.url==='/alive'?res.end('alive'):void route.handler(req,res));await new Promise(r=>http.listen(0,'127.0.0.1',r))
const watchdog=setTimeout(()=>{throw Error('repro timeout')},10000)
try{
 if(phase.startsWith('ai-')){
  const service=new SessionFileUploads(files,()=>4)
  try{await assert.rejects(service.upload({endpointId:'sftp:h',localPath:'file.bin',sessionDirectory:root,remoteDirectory:'/restricted'},new AbortController().signal,()=>{}),/Permission denied/)}finally{service.close()}
 }else{
 const output=await new Promise((resolve,reject)=>{let timer;const req=request({host:'127.0.0.1',port:http.address().port,path:phase.startsWith('endpoint-')?'/ssh-local/v1/file-transfer/upload?endpointId=sftp:h&directory=/restricted&name=test.bin&concurrency=4':'/ssh-local/v1/profiles/h/sftp/upload?directory=/restricted&name=test.bin&concurrency=4',method:'PUT',headers:{'X-DSH-SSH-Request':'1'}},res=>{clearInterval(timer);const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}))});req.on('error',e=>{clearInterval(timer);resolve({clientError:e.code})});let count=0;timer=setInterval(()=>{if(count++===500){clearInterval(timer);req.end()}else req.write(Buffer.alloc(65536))},1)})
 assert.ok(output.clientError || output.status===(phase==='reset'?500:403),JSON.stringify(output));console.log(output)
 }
 await new Promise(r=>setTimeout(r,200));assert.equal(await(await fetch(`http://127.0.0.1:${http.address().port}/alive`)).text(),'alive');console.log('survived '+phase)
}finally{clearTimeout(watchdog);connector.close();await rm(root,{recursive:true,force:true});for(const peer of peers)peer.end();http.closeAllConnections();await new Promise(r=>http.close(r));await new Promise(r=>server.close(r))}
