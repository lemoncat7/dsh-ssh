import assert from 'node:assert/strict'
import {build} from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:http'
const {chromium}=await import(process.env.DSH_PLAYWRIGHT_MODULE??'playwright')
const repo=fileURLToPath(new URL('../',import.meta.url)),temp=await fs.mkdtemp(path.join(os.tmpdir(),'ssh-explorer-sort-'))
const entries=[['zeta.txt','file',20,300],['folder-10','directory',0,100],['alpha.txt','file',5,200],['folder-2','directory',0,400]].map(([name,kind,size,modifiedAt])=>({name,kind,size,modifiedAt,path:'/files/'+name}))
const ftpEntries = [
  { ...entries[0], modifiedAt: 0, modifiedAtText: 'Dec 11 14:35' },
  { ...entries[1], modifiedAt: 0 },
  { ...entries[2], modifiedAt: 0, modifiedAtText: 'Feb 04 2020' },
  { ...entries[3], modifiedAt: Date.UTC(2026, 8, 30, 18, 15) },
]
let browser,server,watchdog
try{
 await build({stdin:{resolveDir:repo,loader:'tsx',contents:`import {createRoot} from 'react-dom/client';import {useState} from 'react';import {ActivityFtpBrowser,ActivitySftpBrowser} from './src/sftp-client.tsx';import {installStyles} from './src/client.tsx';import {sshLocale} from './src/i18n.ts';sshLocale.setLocale('zh');installStyles();const saved=async()=>{};function App(){const [sid,setSid]=useState('one'),[show,setShow]=useState(true);window.switchSession=setSid;window.showBrowser=setShow;const ftp=location.search.includes('ftp');const profile={id:ftp?'ftp:f':'h',endpointId:'ftp:f',kind:ftp?'ftp':'sftp',name:'Fixture',host:'fixture',port:21,username:'test',cwd:'/files',protocol:'ftp'};return <div className="dsh-ssh-activity-panel" style={{width:'100%',height:'100vh'}}>{show&&(ftp?<ActivityFtpBrowser key={sid} sessionId={sid} browsingRevision="fixture" profile={profile} profiles={[profile]} onProfile={()=>{}} canTransfer/>:<ActivitySftpBrowser key={sid} sessionId={sid} browsingRevision="fixture" profile={profile} profiles={[profile]} onProfile={()=>{}} onSaved={saved}/>)}</div>}createRoot(document.getElementById('root')).render(<App/>);`},outfile:path.join(temp,'fixture.js'),bundle:true,platform:'browser',jsx:'automatic',loader:{'.css':'text'},nodePaths:(process.env.DSH_BROWSER_NODE_PATH??'').split(path.delimiter).filter(Boolean),alias:{react:path.join(repo,'node_modules/react'),'react-dom':path.join(repo,'node_modules/react-dom')},plugins:[{name:'styles',setup(b){b.onLoad({filter:/\/src\/client\.tsx$/},async({path:file})=>({contents:await fs.readFile(file,'utf8')+'\nexport {installStyles};',loader:'tsx'}))}}]})
 const bundle=await fs.readFile(path.join(temp,'fixture.js'))
 server=createServer((req,res)=>{const url=new URL(req.url,'http://localhost');if(url.pathname.startsWith('/ssh-local/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(url.pathname.endsWith('/directory')||url.pathname.endsWith('/files')?{path:'/files',parent:'/',entries:url.pathname.endsWith('/file-transfer/directory')?ftpEntries:entries}:{}));return}res.setHeader('Content-Type',req.url==='/fixture.js'?'text/javascript':'text/html');res.end(req.url==='/fixture.js'?bundle:'<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#151923}#root{width:500px;height:100vh}</style><body data-ds-dark-theme><div id="root"></div><script src="/fixture.js"></script>')})
 await new Promise(r=>server.listen(0,'127.0.0.1',r));browser=await chromium.launch({args:['--no-sandbox','--no-proxy-server'],...(process.env.DSH_CHROMIUM_EXECUTABLE?{executablePath:process.env.DSH_CHROMIUM_EXECUTABLE}:{})});watchdog=setTimeout(()=>{void browser.close()},60000)
 for(const mode of ['sftp','ftp']){
  const page=await browser.newPage({viewport:{width:700,height:850},timezoneId:'Asia/Shanghai'});page.setDefaultTimeout(6000);const errors=[];page.on('pageerror',e=>errors.push(e.message))
  const listRequests = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/activity/files') || url.pathname.endsWith('/file-transfer/directory')) {
      listRequests.push(url.searchParams.get('sessionId'))
    }
  })
  await page.goto(`http://127.0.0.1:${server.address().port}/?${mode==='ftp'?'ftp':''}`)
  const names=()=>page.locator('.dsh-ssh-sftp-row strong').allTextContents()
  const waitNames=async expected=>{await page.waitForFunction(expected=>JSON.stringify([...document.querySelectorAll('.dsh-ssh-sftp-row strong')].map(e=>e.textContent))===JSON.stringify(expected),expected);assert.deepEqual(await names(),expected)}
  await waitNames(['folder-2','folder-10','alpha.txt','zeta.txt'])
  if (mode === 'ftp') {
    const dates = page.locator('.dsh-ssh-sftp-row > small:nth-child(3)')
    assert.deepEqual(await dates.allTextContents(), ['10/01 02:15', '—', 'Feb 04 2020', 'Dec 11 14:35'])
    assert.match(await dates.first().getAttribute('title'), /2026/)
    assert.equal(await dates.last().getAttribute('title'), 'Dec 11 14:35')
    assert.ok(await dates.evaluateAll(cells => cells.every(cell => cell.clientWidth > 0 && cell.scrollWidth <= cell.clientWidth)))
  }
  await page.getByRole('columnheader',{name:'名称'}).getByRole('button').click();await waitNames(['folder-10','folder-2','zeta.txt','alpha.txt'])
  await page.getByRole('columnheader',{name:'大小'}).getByRole('button').click();await waitNames(['folder-2','folder-10','alpha.txt','zeta.txt'])
  await page.getByRole('columnheader',{name:'大小'}).getByRole('button').focus();await page.keyboard.press('Enter');await waitNames(['folder-10','folder-2','zeta.txt','alpha.txt'])
  assert.equal(await page.getByRole('columnheader',{name:'大小'}).getAttribute('aria-sort'),'descending')
  await page.getByRole('columnheader',{name:'修改时间'}).getByRole('button').click();await waitNames(['folder-10','folder-2','alpha.txt','zeta.txt'])
  await page.getByRole('columnheader',{name:'修改时间'}).getByRole('button').click();await waitNames(['folder-2','folder-10','zeta.txt','alpha.txt'])
  await Promise.all([page.waitForResponse(r=>r.url().includes('/files?')||r.url().includes('/directory?')),page.getByRole('button',{name:'刷新目录',exact:true}).click()]);await waitNames(['folder-2','folder-10','zeta.txt','alpha.txt'])
  await page.evaluate(()=>window.showBrowser(false));await page.locator('.dsh-ssh-sftp').waitFor({state:'detached'});await page.evaluate(()=>window.showBrowser(true));await waitNames(['folder-2','folder-10','zeta.txt','alpha.txt'])
  assert.equal(await page.getByRole('columnheader',{name:'修改时间'}).getAttribute('aria-sort'),'descending')
  await page.evaluate(()=>window.switchSession('two'));await waitNames(['folder-2','folder-10','alpha.txt','zeta.txt']);assert.equal(await page.getByRole('columnheader',{name:'名称'}).getAttribute('aria-sort'),'ascending')
  await page.evaluate(()=>window.switchSession('one'));await waitNames(['folder-2','folder-10','zeta.txt','alpha.txt']);assert.equal(await page.getByRole('columnheader',{name:'修改时间'}).getAttribute('aria-sort'),'descending')
  assert.deepEqual(listRequests, ['one', 'one', 'two'], 'only initial visits and the explicit refresh should request a directory')
  assert.deepEqual(errors,[]);await page.close();console.log('PASS '+mode+': name/size/time toggle, keyboard, directories first, remount persistence and session isolation')
 }
}finally{clearTimeout(watchdog);await browser?.close();server?.closeAllConnections();await new Promise(r=>server?server.close(r):r());await fs.rm(temp,{recursive:true,force:true})}
