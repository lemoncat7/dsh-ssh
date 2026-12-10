import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { SshStore } from '../lib/store.js'
import { newSessionAccess } from '../lib/session-defaults.js'
import { EndpointSessionManager } from '../lib/endpoint-session-manager.js'
import { registerSshApi } from '../lib/api.js'
const {chromium}=await import(process.env.DSH_PLAYWRIGHT_MODULE??'playwright')
const repo=fileURLToPath(new URL('../',import.meta.url)),temp=await fs.mkdtemp(path.join(os.tmpdir(),'ssh-ftp-activity-browser-'))
let browser,server,sessions,watchdog
try{
 const store=await SshStore.open(path.join(temp,'state.json'),{allowPublicBind:false,defaultCommandTimeoutMs:1000,maxOutputChars:1000})
 await store.update(s=>{s.ftpProfiles=['f','tls','hidden'].map(id=>({id,name:id==='f'?'FTP files':id==='tls'?'FTPS files':'Hidden saved FTP',protocol:id==='tls'?'ftps-explicit':'ftp',host:id+'.test',port:21,username:'test',initialPath:'/files',proxy:{type:'none'},connectTimeoutMs:1000,tags:[],createdAt:1,updatedAt:1}));s.injections=[{...newSessionAccess('s',store.settings()),fileEndpointIds:['ftp:f','ftp:tls'],filePermission:'transfer'},{...newSessionAccess('other',store.settings()),fileEndpointIds:['ftp:f']}]})
 const content=new Map(['f','tls'].map(id=>['ftp:'+id,new Map([['/files/'+(id==='f'?'readme.md':'tls.txt'),Buffer.from(id==='f'?'# FTP document\n\n```mermaid\ngraph TD; A[FTP]-->B[Ready]\n```\n':'TLS content')]])]))
 const entry=(file,bytes)=>({path:file,name:file.split('/').at(-1),kind:'file',size:bytes.length,modifiedAt:1})
 const files={endpoints:()=>['f','tls'].map(id=>({id:'ftp:'+id,kind:'ftp',protocol:id==='f'?'ftp':'ftps-explicit',name:id,address:id,initialPath:'/files'})),async connect(id){const map=content.get(id);assert.ok(map);return {endpoint:{id,kind:'ftp',protocol:id==='ftp:tls'?'ftps-explicit':'ftp',name:id,address:id,initialPath:'/files'},close(){},async list(){return {path:'/files',parent:'/',entries:[...map].map(([p,b])=>entry(p,b))}},async stat(p){if(p==='/files')return {path:p,kind:'directory',size:0,name:'files',modifiedAt:1};if(!map.has(p))throw Object.assign(new Error('Not found'),{status:404});return entry(p,map.get(p))},async download(p,out,signal){await pipeline(Readable.from([map.get(p)]),out,{signal})},async upload(p,input){const chunks=[];for await(const chunk of input)chunks.push(Buffer.from(chunk));map.set(p,Buffer.concat(chunks))},async move(a,b){if(map.has(b))throw Object.assign(new Error('Already exists'),{status:409});map.set(b,map.get(a));map.delete(a)},async remove(p){map.delete(p)}}}}
 sessions=new EndpointSessionManager(files)
 let route;registerSshApi({register(v){route=v;return()=>{}}},'/ssh-local/v1',{store,files,transfers:{list:()=>[]},fileSessions:sessions,credentials:{revision:()=>0,describe:async()=>({configured:true,fields:[]}),describeFtp:async()=>({configured:true,fields:[]})},aiTerminals:{activity:()=>[]}})
 await build({stdin:{resolveDir:repo,loader:'tsx',contents:`import {createRoot} from 'react-dom/client';import {useSyncExternalStore,useState} from 'react';import {FileTransferWorkspace} from './src/file-transfer-workspace.tsx';import {RemoteSidebar,installStyles} from './src/client.tsx';import {SshActivityPanel} from './src/activity-panel.tsx';import {sshLocale} from './src/i18n.ts';sshLocale.setLocale('zh');installStyles();
    const states = new Map([['other', {open: true, selected: 'ftp:f', view: 'remote-directory'}]]);
    const listeners = new Set();
    const controller = {
      subscribe(f) { listeners.add(f); return () => listeners.delete(f) },
      isOpen: s => states.get(s)?.open ?? false,
      selected: s => states.get(s)?.selected,
      requestedView: s => states.get(s)?.view ?? 'remote-directory',
      open(s, p, v) {
        states.set(s, {open: true, selected: p ?? controller.selected(s), view: v ?? controller.requestedView(s)});
        for (const f of listeners) f();
      },
      close(s) { states.set(s, {...states.get(s), open: false}); for (const f of listeners) f() },
    };
    const workspace = {subscribe: () => () => {}, isOpen: () => false, close() {}, open() {}};
    function App() {
      const [transfer, setTransfer] = useState(false);
      const [sessionId, setSessionId] = useState('s');
      const [visible, setVisible] = useState(true);
      window.setPanelVisible = setVisible;
      window.showTransfer = () => setTransfer(true);
      window.switchSession = setSessionId;
      const opened = useSyncExternalStore(controller.subscribe, () => controller.isOpen(sessionId));
      return <>{transfer && <FileTransferWorkspace ftpProfiles={[]} vaultEntries={[]} proxyEntries={[]} access={{value:{fileEndpointIds:[]},loading:false,saving:false}} onProfilesChanged={()=>{}}/>}
        <aside><RemoteSidebar wide useSessions={selector => selector({current:sessionId,byId:{}})} controller={workspace} activityController={controller} collapseSidebar={()=>{}}/></aside>
        {opened && <SshActivityPanel key={sessionId} sessionId={sessionId} visible={visible} controller={controller}/>}
      </>;
    }
    createRoot(document.getElementById('root')).render(<App/>);`},outfile:path.join(temp,'fixture.js'),bundle:true,platform:'browser',jsx:'automatic',loader:{'.css':'text'},nodePaths:(process.env.DSH_BROWSER_NODE_PATH??'').split(path.delimiter).filter(Boolean),alias:{react:path.join(repo,'node_modules/react'),'react-dom':path.join(repo,'node_modules/react-dom')},plugins:[{name:'styles',setup(b){b.onLoad({filter:/\/src\/client\.tsx$/},async({path:file})=>({contents:await fs.readFile(file,'utf8')+'\nexport {RemoteSidebar,installStyles};',loader:'tsx'}))}}]})
 const bundle=await fs.readFile(path.join(temp,'fixture.js'))
 server=createServer((req,res)=>{if(req.url.startsWith('/ssh-local/')){void route.handler(req,res);return}res.setHeader('Content-Type',req.url==='/fixture.js'?'text/javascript':'text/html');res.end(req.url==='/fixture.js'?bundle:'<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#151923}#root{height:100vh;color:#eee;display:flex}aside{width:240px;flex-shrink:0}.dsh-ssh-activity-panel{width:500px}</style><div id="root" class="dsh-ssh-workspace"></div><script src="/fixture.js"></script>')})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 browser=await chromium.launch({args:['--no-sandbox','--no-proxy-server'],...(process.env.DSH_CHROMIUM_EXECUTABLE?{executablePath:process.env.DSH_CHROMIUM_EXECUTABLE}:{})});watchdog=setTimeout(()=>{void browser.close()},90000)
 const page=await browser.newPage({viewport:{width:1200,height:850}});page.setDefaultTimeout(12000);const errors=[];page.on('pageerror',e=>errors.push(e.message))
 const base=`http://127.0.0.1:${server.address().port}`;await page.goto(base)
 await page.locator('.dsh-ssh-sidebar-title').click();const ftp=page.locator('.dsh-ssh-sidebar-row').filter({hasText:'FTP files'});await ftp.waitFor();assert.equal(await page.getByText('Hidden saved FTP',{exact:true}).count(),0)
 const listRequests = []
 page.on('request', request => {
   const url = new URL(request.url())
   if (url.pathname.endsWith('/file-transfer/directory')) listRequests.push(url.searchParams.get('sessionId'))
 })
 const readmeRow = page.getByRole('row').filter({hasText:'readme.md'})
 const addedRow = page.getByRole('row').filter({hasText:'added-while-away.txt'})
 await ftp.click()
 await readmeRow.waitFor()
 assert.deepEqual(listRequests, ['s'])
 content.get('ftp:f').set('/files/added-while-away.txt', Buffer.from('new remote file'))
 await page.evaluate(() => window.switchSession('other'))
 await addedRow.waitFor()
 assert.deepEqual(listRequests, ['s', 'other'], 'each session must have its own listing of the same FTP endpoint')

 const activityUrl = url => url.pathname.endsWith('/activity') && url.searchParams.get('sessionId') === 's'
 const resumeWithAccessCheck = async resume => {
   const allowAccess = Promise.withResolvers()
   await page.route(activityUrl, async route => {
     await allowAccess.promise
     await route.continue()
   })
   try {
     await Promise.all([
       page.waitForRequest(request => activityUrl(new URL(request.url()))),
       page.evaluate(resume),
     ])
     assert.equal(await readmeRow.count(), 0, 'cached filenames must wait for current-session access to be confirmed')
   } finally { allowAccess.resolve() }
   await readmeRow.waitFor()
   await page.unroute(activityUrl)
 }
 await resumeWithAccessCheck(() => window.switchSession('s'))
 assert.deepEqual(listRequests, ['s', 'other'], 'returning to an authorized session reuses its own listing')
 assert.equal(await addedRow.count(), 0, 'the other session must not overwrite this cached listing')
 await page.getByRole('button',{name:'刷新目录',exact:true}).click()
 await addedRow.waitFor()
 assert.deepEqual(listRequests, ['s', 'other', 's'], 'manual refresh fetches the current remote contents')
 await page.evaluate(() => window.setPanelVisible(false))
 await readmeRow.waitFor({state:'detached'})
 await resumeWithAccessCheck(() => window.setPanelVisible(true))
 assert.deepEqual(listRequests, ['s', 'other', 's'], 'restoring a hidden native panel should reuse its validated listing')
 await readmeRow.click()
 await page.frameLocator('.dsh-ssh-mermaid-frame').locator('svg').waitFor();assert.match(await page.frameLocator('.dsh-ssh-mermaid-frame').locator('svg').textContent(),/FTP/)
 await page.getByRole('button',{name:'返回目录',exact:true}).click()
 const payload=Buffer.from('FTP browser upload ✓\n');await page.locator('.dsh-ssh-sftp input[type=file]').setInputFiles({name:'upload.txt',mimeType:'text/plain',buffer:payload})
 const uploaded=page.getByRole('row').filter({hasText:'upload.txt'});await uploaded.waitFor();assert.deepEqual(content.get('ftp:f').get('/files/upload.txt'),payload)
 const href=await uploaded.locator('a.dsh-ssh-sftp-row-download').getAttribute('href');const response=await page.request.get(base+href);assert.equal(response.status(),200);assert.deepEqual(await response.body(),payload)
 await page.locator('.dsh-ssh-sftp-hostbar select').selectOption('ftp:tls');await page.getByRole('row').filter({hasText:'tls.txt'}).waitFor({timeout:1500})
 await store.update(s=>{s.injections[0].filePermission='browse'})
 await page.waitForFunction(()=>document.querySelectorAll('.dsh-ssh-sftp input[type=file]').length===0,undefined,{timeout:1800})
 assert.equal(await page.locator('.dsh-ssh-sftp-row-download').count(),0)
 await page.evaluate(() => window.switchSession('other'))
 await addedRow.waitFor()
 await store.update(s=>{s.injections[0].fileEndpointIds=[]})
 await page.evaluate(() => window.switchSession('s'))
 await page.locator('.dsh-ssh-activity-empty').waitFor()
 assert.equal(await page.locator('.dsh-ssh-sftp-row').count(), 0, 'revoking a hidden session must not restore its cached listing')
 await page.waitForFunction(()=>document.querySelectorAll('.dsh-ssh-sidebar-row').length===0,undefined,{timeout:1800})
 assert.deepEqual(errors,[]);assert.equal(store.injection('s').profileIds.length,0);assert.equal(store.injection('s').fileEndpointIds.length,0)
 await page.evaluate(()=>{localStorage.setItem('dsh-ssh:sftp-download-concurrency','8');localStorage.setItem('dsh-ssh:sftp-upload-concurrency','2');window.showTransfer()})
 await page.getByRole('button',{name:'会话访问 0'}).first().click()
 const choices=page.locator('.dsh-ssh-transfer-concurrency-select')
 await page.waitForFunction(()=>document.querySelectorAll('.dsh-ssh-transfer-concurrency-select').length===2&&![...document.querySelectorAll('.dsh-ssh-transfer-concurrency-select')].some(e=>e.disabled))
 assert.equal(await choices.nth(0).inputValue(),'2');assert.equal(await choices.nth(1).inputValue(),'8')
 assert.equal(store.settings().sftpDownloadConcurrency,8)
 await choices.nth(1).selectOption('16');await page.waitForFunction(()=>!document.querySelectorAll('.dsh-ssh-transfer-concurrency-select')[1].disabled)
 assert.equal(store.settings().sftpDownloadConcurrency,16)
 assert.equal(await page.evaluate(()=>localStorage.getItem('dsh-ssh:sftp-download-concurrency')),'16')
 console.log('PASS: FTP session switching, isolated listings, authorization recheck, manual refresh, FTPS switching, Markdown/Mermaid preview, upload/download bytes, browse-only mode live unmount and shared transfer preferences')
 await page.close()
}finally{clearTimeout(watchdog);await browser?.close();server?.closeAllConnections();await new Promise(resolve=>server?server.close(resolve):resolve());sessions?.closeAll();await fs.rm(temp,{recursive:true,force:true})}
