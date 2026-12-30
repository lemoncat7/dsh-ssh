// Real React + host Modal, with all network access replaced by synthetic data.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
const { chromium } = await import(process.env.DSH_PLAYWRIGHT_MODULE ?? 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-dialog-scroll-'))
const report = process.env.DSH_DIALOG_REPORT
const exportsByFile = {
  'client.tsx': ['installStyles', 'ForwardEditor', 'VaultEditor', 'ProxyEditor'],
  'commands-panel.tsx': ['CommandEditor'], 'file-transfer-workspace.tsx': ['FileAccessDialog', 'ConflictDialog', 'FileTransferPane'],
  'remote-workspace-tree.tsx': ['RemoteProjectDialog', 'SessionAccessFooter'], 'terminal-desk.tsx': ['LayoutReductionDialog', 'NewDeskTerminal'],
  'sync-panel.tsx': ['SyncSetupDialog'], 'config-backup-panel.tsx': ['BackupDialog'],
}
let browser, server
try {
  await build({ stdin: { resolveDir: repo, loader: 'tsx', contents: `
import {createRoot} from 'react-dom/client';import {useState} from 'react';
import {installStyles,ForwardEditor,VaultEditor,ProxyEditor} from './src/client.tsx';
import {ProfileEditor,ProfileDeleteDialog} from './src/profile-editor.tsx';
import {FtpConnectionsDialog} from './src/ftp-profile-editor.tsx';
import {GroupProxyEditor} from './src/group-proxy-editor.tsx';
import {CommandEditor,CommandsPanel} from './src/commands-panel.tsx';
import {RemoteProjectDialog,SessionAccessFooter} from './src/remote-workspace-tree.tsx';
import {FileAccessDialog,ConflictDialog,FileTransferPane} from './src/file-transfer-workspace.tsx';
import {FileEntryDeleteDialog} from './src/file-entry-delete-dialog.tsx';
import {ProjectSessionDialog} from './src/project-session-dialog.tsx';
import {LayoutReductionDialog,NewDeskTerminal,TerminalDesk} from './src/terminal-desk.tsx';
import {TerminalWorkspace} from './src/terminal-workspace.tsx';
import {SyncSetupDialog} from './src/sync-panel.tsx';
import {BackupDialog} from './src/config-backup-panel.tsx';
import {VaultPasswordDialog} from './src/vault-password-dialog.tsx';
import {Dialog} from './src/ui-components.tsx';
import {SftpFilePreview,ProfileSftpPane} from './src/sftp-client.tsx';
import {ICON_SYMBOLS,Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {sshLocale,t} from './src/i18n.ts';
sshLocale.setLocale(location.search==='?en'?'en':'zh');installStyles();
window.translate=t;
const sprite=document.createElementNS('http://www.w3.org/2000/svg','svg');sprite.style.display='none';for(const[id,markup]of Object.entries(ICON_SYMBOLS)){const svg=new DOMParser().parseFromString(markup,'image/svg+xml').documentElement,symbol=document.createElementNS(sprite.namespaceURI,'symbol');symbol.id=id;for(const a of svg.attributes)if(a.name!=='xmlns')symbol.setAttribute(a.name,a.value);symbol.innerHTML=svg.innerHTML;sprite.append(symbol)}document.body.append(sprite);
const profile={id:'demo',name:'测试主机',host:'192.0.2.8',port:22,username:'admin',tags:['研发','部署'],group:'研发',authType:'password',proxy:{type:'none'},credential:{configured:true,fields:['password'],source:'profile'}};
const profiles=[profile,{...profile,id:'second',host:'192.0.2.9',name:'部署主机',group:'部署'}];
const ftp={...profile,id:'ftp',protocol:'ftps-explicit',authMode:'password',initialPath:'/'};
const vault={id:'vault',name:'测试凭据',username:'admin',authType:'password',usedForLogin:false,credential:{fields:['password']}};
const project={id:'project',profileId:'demo',name:'项目目录',path:'/srv/project'};
const filename='release-'.repeat(22)+'notes.md';
const file={name:filename,path:'/project/'+filename,kind:'file',size:1000};
const commands=Array.from({length:60},(_,i)=>({id:String(i),name:'测试命令 '+i,command:'echo '+i}));
const hash='a'.repeat(64);
sessionStorage.setItem('dsh-ssh:markdown-draft:/draft',JSON.stringify({text:'Draft',baseText:'Original',expectedHash:hash}));
const workspaces=Array.from({length:24},(_,i)=>({workspaceId:'project'+i,name:'工作项目 '+i,title:'工作项目 '+i,path:'/srv/project/'+i}));
const endpoints=Array.from({length:24},(_,i)=>({id:'ftp'+i,name:'文件主机 '+i,address:'admin@192.0.2.8:21',kind:'ftp',protocol:'ftps-explicit'}));
const noop=()=>{};const access={value:{fileEndpointIds:[],filePermission:'browse',requireFileApproval:true},setFileEndpoints:noop,setFilePermission:noop,setRequireFileApproval:noop};
window.calls=[];window.fetch=async(url,init={})=>{
  const p=String(url),body=init.body?JSON.parse(init.body):{};
  window.calls.push({url:p,method:init.method||'GET',preset:body.terminalCredentialId,saveToVault:body.saveToVault,vaultName:body.vaultName,credentialId:body.profile?.credentialId});let json=[];
  if(p.endsWith('/profiles'))json=init.method?profile:profiles;
  else if(p.endsWith('/commands'))json=document.querySelector('.dsh-ssh-command-picker')?commands:commands.slice(0,1);
  else if(p.includes('/file-transfer/directory'))json={path:'/',parent:null,entries:[file]};
  else if(p.includes('/file-transfer/stat'))json=file;
  else if(p.includes('/sftp/directory'))json={path:'/',parent:null,entries:Array.from({length:50},(_,i)=>({name:'directory-'+i,path:'/directory-'+i,kind:'directory',size:0}))};
  return Response.json(json)
};
const text='测试预览内容\\n'.repeat(100);
function App(){const[mode,setMode]=useState('none');window.show=setMode;const close=()=>setMode('none'),done=()=>{window.saved=true;close()};const common={onClose:close,onSaved:done};return <main className="dsh-ssh-workspace dsh-ssh-workspace-v2" style={{height:'100vh',padding:12}}><button id="launcher" style={{alignSelf:'start'}}>SSH</button>
{mode==='host-new'&&<ProfileEditor profiles={profiles} vaultEntries={[]} proxyEntries={[]} {...common}/>}
{mode==='host-edit'&&<ProfileEditor profile={{...profile,name:'长主机名称用于检查换行'.repeat(4),hostFingerprint:'SHA256:fixture'}} profiles={profiles} vaultEntries={[vault,{...vault,id:'login',usedForLogin:true}]} proxyEntries={[]} {...common}/>}
{mode==='forward'&&<ForwardEditor profiles={profiles} profile={profile} {...common}/>}
{mode==='vault'&&<VaultEditor value={{...vault,authType:'private-key',credential:{fields:['privateKey']}}} {...common}/>}
{mode==='proxy'&&<ProxyEditor {...common}/>}
{mode==='group'&&<GroupProxyEditor name="研发分组" proxies={[]} {...common}/>}
{mode==='command'&&<CommandEditor {...common}/>}
{mode==='commands'&&<CommandsPanel/>}
{mode==='project'&&<RemoteProjectDialog profile={profile} {...common}/>}
{mode==='project-edit'&&<RemoteProjectDialog project={project} profile={profile} {...common}/>}
{mode==='session-access'&&<Dialog title={t('remote-workspace-tree.currentSessionPermissions')} onClose={close}><SessionAccessFooter access={{profileIds:['demo'],permission:'terminal'}} onPermission={noop} onApproval={noop}/></Dialog>}
{mode==='ftp'&&<FtpConnectionsDialog profiles={[ftp]} vaultEntries={[]} proxyEntries={[]} onClose={close} onChanged={done}/>}
{mode==='ftp-empty'&&<FtpConnectionsDialog profiles={[]} vaultEntries={[]} proxyEntries={[]} onClose={close} onChanged={done}/>}
{mode==='delete-files'&&<FileEntryDeleteDialog locationName={profile.name} locationKind="remote" entries={endpoints.map(({id})=>({...file,path:file.path+id}))} onClose={close} onDelete={done}/>}
{mode==='conflict'&&<ConflictDialog job={{request:{sourcePaths:[file.path],destinationDirectory:'/project'}}} onClose={close} onRetry={done}/>}
{mode==='download'&&<FileTransferPane pane={{id:'test',endpointId:'ftp0',path:'/'}} endpoints={endpoints} downloadConcurrency={4} onChange={noop}/>}
{mode==='access'&&<FileAccessDialog endpoints={endpoints} access={access} onClose={close} uploadConcurrency={4} downloadConcurrency={4} onUploadConcurrency={noop} onDownloadConcurrency={noop}/>}
{mode==='session'&&<ProjectSessionDialog profile={profile} project={project} workspaces={workspaces} returnFocus={document.getElementById('launcher')} onClose={close} onCreate={async()=>done()}/>}
{mode==='confirm'&&<ProfileDeleteDialog profile={profile} dependents={profiles.slice(1)} onClose={close} onDeleted={done}/>}
{mode==='long-confirm'&&<Dialog variant="confirmation" title="删除确认" subtitle={'确认信息很长，需要滚动查看。'.repeat(80)} onClose={close}><div className="dsh-ssh-dialog-actions"><button onClick={close}>取消</button><button onClick={done}>确认</button></div></Dialog>}
{mode==='layout'&&<LayoutReductionDialog tab={{layout:{direction:'horizontal',first:{direction:'vertical',first:1,second:2},second:{direction:'vertical',first:3,second:4}},focused:1,panes:[1,2,3,4].map(id=>({id,path:'/srv/project',phase:'ready'}))}} count={1} busy={false} onClose={close} onConfirm={done}/>}
{mode==='terminal'&&<NewDeskTerminal profiles={profiles} onOpen={done} onTemporary={done} onClose={close}/>}
{mode==='desk'&&<TerminalDesk legacyScope="fixture" profiles={[{...profile,hostFingerprint:'SHA256:'+'x'.repeat(44)}]} active={false} request={{serial:1,target:{profileId:'demo',path:'~'},filesOnly:true}} onManage={noop}/>}
{mode==='workspace'&&<TerminalWorkspace scope="fixture" profile={profile} path="~" onConnected={noop}/>}
{mode==='sync'&&<SyncSetupDialog initial={{tokenConfigured:false,encryptionConfigured:false,autoSync:false}} onClose={close} onUpdated={done}/>}
{mode==='sync-saved'&&<SyncSetupDialog initial={{tokenConfigured:true,encryptionConfigured:true,githubLogin:'fixture',gistId:'d'.repeat(32)}} onClose={close} onUpdated={noop}/>}
{mode==='backup'&&<BackupDialog mode="export" onClose={close} onDone={done}/>}
{mode==='import'&&<BackupDialog mode="import" onClose={close} onDone={done}/>}
{mode==='password'&&<VaultPasswordDialog entry={vault} onClose={close}/>}
{mode==='preview'&&<SftpFilePreview entry={{name:'README.txt',path:'/README.txt',kind:'file',size:1000}} loadPreview={async()=>({kind:'text',text,mimeType:'text/plain',size:1000})} loadPathEntry={async()=>({})} fileUrl={()=>'/fixture-file'} onBack={close}/>}
{mode==='draft'&&<SftpFilePreview entry={file} loadPreview={async()=>({kind:'text',text:'Original',mimeType:'text/markdown',contentHash:hash,size:8})} loadPathEntry={async()=>file} fileUrl={()=>'/draft'} onBack={close}/>}
{mode==='directory'&&<ProfileSftpPane profile={profile}/>}
{mode==='foreign'&&<Modal open headless className="unrelated-native-modal" title="其他插件" onClose={close}>其他弹窗</Modal>}
</main>};createRoot(document.getElementById('root')).render(<App/>);` },
    outfile: path.join(temp, 'fixture.js'), bundle: true, platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css' },
    nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
    alias: { react: path.join(repo, 'node_modules/react'), 'react-dom': path.join(repo, 'node_modules/react-dom') },
    plugins: [{ name: 'expose-dialogs', setup(b) { b.onLoad({ filter: /\/src\/[^/]+\.tsx$/ }, async ({ path: file }) => {
      const names = exportsByFile[path.basename(file)]
      if (names) return { contents: await fs.readFile(file, 'utf8') + '\nexport {' + names.join(',') + '};', loader: 'tsx' }
    }) } }],
  })
  const [bundle, styles] = await Promise.all(['fixture.js', 'fixture.css'].map(f => fs.readFile(path.join(temp, f))))
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'text/javascript' : req.url === '/fixture.css' ? 'text/css' : 'text/html;charset=utf-8')
    res.end(req.url === '/fixture.js' ? bundle : req.url === '/fixture.css' ? styles : '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><style>*{box-sizing:border-box}:root{--dsw-alias-bg-mask-1:rgba(0,0,0,.35);--dsw-mask-blur:blur(4px)}body{margin:0;background:#ebebeb}body[data-ds-dark-theme]{background:#101719}</style><div id="root"></div><script src="/fixture.js"></script>')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  browser = await chromium.launch({ args: ['--no-sandbox', '--no-proxy-server'] })
  const errors = [], results = []
  // Each entry gives the intended desktop card width, optional starting view
  // and clicks to exercise the real sub-dialog or wizard step.
  const next = '.dsh-ssh-stepper-footer .dsh-ssh-primary-button'
  const modes = {
    'host-new':[680], 'host-edit':[680], forward:[680], vault:[680], proxy:[680], password:[680],
    group:[680], 'group-reset':[440,'group','.dsh-ssh-group-reset-link'], 'group-delete':[440,'group','.dsh-ssh-group-delete-link'],
    command:[680], 'command-edit':[680,'commands','.dsh-ssh-command-row button:first-child'],
    'command-delete':[440,'commands','.dsh-ssh-command-row .is-danger'],
    'command-picker':[680,'workspace','.dsh-ssh-terminal-session-actions button'],
    project:[480], 'project-edit':[480], 'project-delete':[440,'project-edit','.dsh-ssh-dialog-actions .dsh-ssh-danger-button'],
    'session-access':[680,'session-access','.dsh-ssh-session-defaults summary'], session:[520],
    ftp:[920], 'ftp-empty':[920], 'ftp-edit':[920,'ftp','.dsh-ssh-ftp-profile-main'],
    'ftp-new':[920,'ftp','.dsh-ssh-ftp-manager-list .dsh-ssh-primary-button'], 'ftp-delete':[440,'ftp','.dsh-ssh-ftp-profile-list .is-danger'],
    access:[660], 'delete-files':[500], conflict:[480], download:[440,'download','.dsh-ssh-file-row'],
    confirm:[440], 'long-confirm':[440], layout:[680], terminal:[680],
    'terminal-temp':[680,'terminal','.dsh-ssh-new-terminal-modes button:last-child'],
    'terminal-details':[680,'desk','button.dsh-ssh-desk-info'], 'terminal-close':[440,'desk','.dsh-ssh-desk-tab > button:last-child'],
    'close-all':[440,'desk','.dsh-ssh-close-all'], 'workspace-close':[440,'workspace','.dsh-ssh-terminal-tab > button:last-child'],
    sync:[620], 'sync-device':[620,'sync','.dsh-ssh-sync-choice button:last-child'], 'sync-saved':[620],
    'sync-storage':[620,'sync-saved',next], 'sync-review':[620,'sync-saved',next,next],
    backup:[680], import:[680], preview:[940], directory:[940],
    'draft-preview':[940,'draft'], 'draft-leave':[440,'draft','.dsh-ssh-file-preview > header > button'],
    'draft-discard':[440,'draft','.dsh-ssh-draft-actions button:last-child'],
  }
  const viewports = [{width:320,height:480},{width:844,height:390},{width:1608,height:820},{width:1280,height:560},{width:390,height:500}]
  for (const viewport of viewports) for (const dark of [false,true]) for (const hostLast of [true,false]) {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10000)
    page.on('pageerror', e => {errors.push(e.message);console.error(e.stack)})
    await page.goto('http://127.0.0.1:' + server.address().port + (dark ? '/?en' : '/'))
    await page.waitForFunction(() => typeof window.show === 'function')
    const byLabel = async key => page.getByRole('button',{name:await page.evaluate(k=>window.translate(k),key), exact:true})
    await page.evaluate(({dark,hostLast}) => {
      document.body.toggleAttribute('data-ds-dark-theme', dark)
      if (hostLast) document.head.append(document.querySelector('link[rel=stylesheet]'))
      if (dark) document.body.style.setProperty('--dsh-frame-overlay-top','38px')
    }, {dark,hostLast})
    for (const [mode,[width,start=mode,...clicks]] of Object.entries(modes)) {
      const context = JSON.stringify({mode,viewport,dark,hostLast}); console.log('Checking',context)
      await page.evaluate(mode => { window.saved=false; window.show(mode) }, start)
      if (start === 'draft') await page.locator('.dsh-ssh-draft-actions').waitFor()
      if (mode === 'preview' || mode === 'draft-preview') await (await byLabel('sftp-client.zoomPreview')).click()
      if (mode === 'directory') await (await byLabel('sftp-client.expandDirectory')).click()
      for (const selector of clicks) await page.locator(selector).first().click()
      if (mode === 'session-access') await page.locator('.dsh-ssh-session-defaults button').first().waitFor()
      if (mode === 'command-picker') await page.locator('.dsh-ssh-command-row').first().waitFor()
      if (mode === 'sync-review') await page.locator('.dsh-ssh-sync-review').waitFor()
      const shell = page.locator('.dsh-ssh-dialog, .dsh-ssh-session-create-shell, .dsh-ssh-preview-modal-shell').last()
      await shell.waitFor({timeout:5000})
      await page.evaluate(async()=>{await Promise.all(document.getAnimations().map(a=>a.effect?.getTiming().iterations===Infinity?Promise.resolve():a.finished.catch(()=>{})))})
      const header = shell.locator(':scope > header')
      const initial = await header.boundingBox()
      assert.ok(initial && initial.y >= 0, 'header fits: '+context)
      const geometry = await shell.evaluate(e => {
        const head=e.querySelector(':scope > header'), h=head.getBoundingClientRect(), box=e.getBoundingClientRect()
        const card=e.closest('[role=dialog]'), frame=card.getBoundingClientRect(), css=getComputedStyle(card)
        const inset=parseFloat(getComputedStyle(card.parentElement).paddingTop)
        const inside=box.left>=frame.left-1 && box.right<=frame.right+1 && box.top>=frame.top-1 && box.bottom<=frame.bottom+1
        for(const pane of e.querySelectorAll('.dsh-ssh-dialog-body,.dsh-ssh-ftp-manager-detail,.dsh-ssh-ftp-manager-overview,.dsh-ssh-ftp-editor-scroll,.dsh-ssh-file-access-body,.dsh-ssh-session-create-target,.dsh-ssh-session-create-shell > form,.dsh-ssh-command-picker .dsh-ssh-page-tools')){
          if (!pane.getClientRects().length) continue
          if (pane.scrollWidth>pane.clientWidth+1 || (getComputedStyle(pane).overflowY==='hidden' && pane.scrollHeight>pane.clientHeight+1)) throw Error('Clipped pane: '+pane.className)
        }
        const controls=[...e.querySelectorAll(':scope > header button,.dsh-ssh-dialog-actions > :is(button,a),.dsh-ssh-ftp-editor-actions button,.dsh-ssh-stepper-footer button,.dsh-ssh-file-access-footer button')]
        const clipped=controls.filter(n=>{
          const r=n.getBoundingClientRect()
          return r.width && getComputedStyle(n).visibility!=='hidden' && (r.left<box.left-1||r.right>box.right+1||r.width>box.width)
        }).map(n=>n.textContent||n.ariaLabel)
        const scrolls=[...e.querySelectorAll('*')].filter(n => /auto|scroll/.test(getComputedStyle(n).overflowY) && n.scrollHeight>n.clientHeight+1 && n.clientHeight>0)
        const areas=scrolls.map(n=>{const r=n.getBoundingClientRect();return {className:n.className,top:r.top,bottom:r.bottom,height:r.height,scrollRange:n.scrollHeight-n.clientHeight}})
        for(const fraction of [0,.5,1]) {
          for(const n of scrolls)n.scrollTop=(n.scrollHeight-n.clientHeight)*fraction
          const r=head.getBoundingClientRect()
          if(Math.abs(r.top-h.top)>1 || !head.contains(document.elementFromPoint(r.left+r.width/2,r.bottom-3))) throw Error('Scrolling overlaps dialog title')
        }
        e.scrollTop=100
        return {frame:frame.toJSON(),inside,inset,clipped,padding:css.padding,shellTop:box.top,shellBottom:box.bottom,shellScroll:e.scrollTop,overflow:e.scrollWidth>e.clientWidth,headerBottom:h.bottom,areas,glass:getComputedStyle(card.matches('.dsh-ssh-preview-modal,.dsh-ssh-session-create-modal')?card:e).backdropFilter}
      })
      const {frame,inside,inset,clipped,padding}=geometry
      assert.equal(padding,'0px','headless card padding: '+context)
      assert.equal(frame.width,Math.min(width,viewport.width-48),'outer card width: '+context)
      assert.ok(inside && frame.left>=23 && frame.right<=viewport.width-23 && frame.top>=inset-1 && frame.bottom<=viewport.height-inset+1,'card and shell fit host insets: '+context+JSON.stringify(geometry))
      assert.deepEqual(clipped,[],'action buttons fit: '+context)
      assert.equal(geometry.shellScroll,0,'shell must not scroll: '+context)
      assert.equal(geometry.overflow,false,'no horizontal clipping: '+context)
      assert.ok(geometry.shellBottom<=viewport.height+1,'dialog fits height: '+context+JSON.stringify(geometry))
      assert.ok(geometry.glass.includes('32px'),'glass preserved: '+context)
      for (const area of geometry.areas) assert.ok(area.top>=geometry.headerBottom-1,'scroll pane below header: '+context+JSON.stringify(area))
      const after=await header.boundingBox()
      assert.ok(Math.abs(after.y-initial.y)<1 && Math.abs(after.height-initial.height)<1,'header stays fixed: '+context+JSON.stringify({initial,after}))
      assert.equal(await header.evaluate(e=>{const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.left+r.width/2,r.bottom-3))}),true,'content must never paint in header: '+context)
      if (mode==='ftp') {
        assert.equal(await shell.locator('.dsh-ssh-ftp-manager-overview').isVisible(),frame.width>702)
        assert.equal(await shell.locator('.dsh-ssh-ftp-profile-main').isVisible(),true)
      }
      if (mode==='ftp-edit' || mode==='ftp-new') {
        assert.equal(await shell.locator('.dsh-ssh-ftp-detail-back').isVisible(),frame.width<=702)
        await shell.locator('.dsh-ssh-ftp-editor-actions button[type=submit]').click({trial:true})
      }
      if (mode==='host-edit') {
        const preset = shell.getByLabel(await page.evaluate(()=>window.translate('profile-editor.terminalPassword')))
        assert.equal(await preset.inputValue(),'')
        assert.deepEqual(await preset.locator('option').evaluateAll(options=>options.map(o=>o.value)),['','vault'])
        await preset.selectOption('vault')
        assert.equal(await preset.inputValue(),'vault')
        await shell.getByPlaceholder('server.example.com').fill('192.0.2.41')
        assert.equal(await preset.isDisabled(),true)
        assert.equal(await preset.inputValue(),'')
      }
      const control=shell.locator(':is(button:enabled,input:enabled:not([type=hidden]),textarea:enabled,select:enabled,a[href],summary):visible').last()
      if(await control.count()) {
        await control.focus()
        const rect=await control.boundingBox()
        const inHeader=await control.evaluate(e=>e.closest('header')?.parentElement===e.closest('.dsh-ssh-dialog,.dsh-ssh-session-create-shell,.dsh-ssh-preview-modal-shell'))
        assert.ok(rect && (inHeader || rect.y>=geometry.headerBottom-1) && rect.y+rect.height<=frame.bottom+1,'last control reachable: '+context+JSON.stringify(rect))
        await page.keyboard.press('Tab')
        assert.ok(await page.locator('[role=dialog]').last().evaluate(e=>e.contains(document.activeElement)),'Tab stays in modal: '+context)
        await page.keyboard.press('Shift+Tab')
      }
      const mask=page.locator('body > [role=presentation]:has(> [role=dialog])').last().locator(':scope > [aria-hidden=true]')
      assert.equal(await mask.evaluate(e=>getComputedStyle(e,'::after').backgroundColor),'rgba(0, 0, 0, 0)','no backdrop dim: '+context)
      assert.equal(await mask.evaluate(e=>getComputedStyle(e).backdropFilter),'none','no backdrop blur: '+context)
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'page fits: '+context)
      if (report && hostLast && ['host-new','access','ftp','ftp-edit','session','preview','sync-saved'].includes(mode)) await page.screenshot({path:path.join(report,mode+'-'+viewport.width+'-'+(dark?'dark':'light')+'.png'),animations:'disabled'})
      results.push({mode,viewport,dark,hostLast,...geometry})
      await page.evaluate(()=>window.show('none'))
      await page.locator('[role=dialog]').first().waitFor({state:'detached'})
    }
    // Resizing a live FTP editor must preserve its draft and reachable controls.
    if (viewport.width === 1608) {
      await page.evaluate(()=>window.show('ftp'))
      await page.locator('.dsh-ssh-ftp-profile-main').click()
      const name = page.locator('.dsh-ssh-ftp-editor-section input[required]').first()
      await name.fill('resize-fixture')
      for (const size of [{width:390,height:500},{width:846,height:820},viewport]) {
        await page.setViewportSize(size)
        assert.equal(await name.inputValue(),'resize-fixture')
        assert.equal(await page.locator('.dsh-ssh-ftp-detail-back').isVisible(),size.width===390)
        await page.locator('.dsh-ssh-ftp-editor-actions button[type=submit]').click({trial:true})
      }
      await page.locator('.dsh-ssh-ftp-manager-dialog > header button').click()
      await page.locator('[role=dialog]').waitFor({state:'detached'})
    }
    // A group dropdown remains interactive in the clipped content viewport.
    await page.evaluate(()=>window.show('host-new'))
    const group=page.getByRole('combobox',{name:await page.evaluate(()=>window.translate('profile-editor.hostGroup')),exact:true})
    await group.click();await page.getByRole('option',{name:'部署',exact:true}).click()
    assert.equal(await group.inputValue(),'部署')
    await page.keyboard.press('Escape');await page.locator('[role=dialog]').waitFor({state:'detached'})
    // Reparenting the form preserves native validation and Save submission.
    await page.evaluate(()=>window.show('host-new'))
    await page.locator('.dsh-ssh-form-grid input[required]').first().fill('浏览器回归')
    await page.getByPlaceholder('server.example.com').fill('192.0.2.99')
    const source=page.locator('select:has(option[value="__new-vault-password__"])')
    assert.equal(await source.inputValue(),'')
    await source.selectOption({label:await page.evaluate(()=>window.translate('profile-editor.newVaultPassword'))})
    await page.getByPlaceholder('浏览器回归',{exact:true}).fill('测试密钥库')
    await page.locator('input[autocomplete=username]').fill('fixture')
    await page.locator('input[type=password]').fill('synthetic-test-only')
    await (await byLabel('ftp-profile-editor.saveConnection')).click()
    await page.waitForFunction(()=>window.saved===true)
    const writes=await page.evaluate(()=>window.calls.filter(c=>c.method!=='GET'))
    assert.equal(writes.length,1,'only explicit Save writes')
    assert.ok(writes[0].url.endsWith('/profiles') && writes[0].method==='POST')
    assert.equal(writes[0].preset,undefined)
    assert.equal(writes[0].saveToVault,true)
    assert.equal(writes[0].vaultName,'测试密钥库')
    assert.equal(writes[0].credentialId,undefined)
    await page.evaluate(()=>window.calls=[])
    await page.evaluate(()=>{window.saved=false;window.show('host-edit')})
    await page.getByLabel(await page.evaluate(()=>window.translate('profile-editor.terminalPassword'))).selectOption('vault')
    await (await byLabel('ftp-profile-editor.saveConnection')).click()
    await page.waitForFunction(()=>window.saved===true)
    const assignments=await page.evaluate(()=>window.calls.filter(c=>c.method!=='GET'))
    assert.equal(assignments.length,1)
    assert.ok(assignments[0].url.endsWith('/profiles/demo') && assignments[0].method==='PUT' && assignments[0].preset==='vault')
    await page.evaluate(()=>window.calls=[])
    // Unrelated host masks and reduced-transparency fallback remain unchanged.
    await page.evaluate(()=>window.show('foreign'))
    assert.equal((await page.locator('.unrelated-native-modal').boundingBox()).width,Math.min(380,viewport.width-48))
    assert.equal(await page.locator('body > [role=presentation]:has(> .unrelated-native-modal) > [aria-hidden=true]').evaluate(e=>getComputedStyle(e,'::after').backgroundColor),'rgba(0, 0, 0, 0.35)')
    await page.evaluate(()=>window.show('none'))
    const cdp=await page.context().newCDPSession(page)
    await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'},{name:'prefers-reduced-motion',value:'reduce'}]})
    await page.evaluate(()=>window.show('host-new'))
    assert.equal(await page.locator('.dsh-ssh-dialog').evaluate(e=>getComputedStyle(e).backdropFilter),'none')
    assert.deepEqual(await page.evaluate(()=>window.calls.filter(c=>c.method!=='GET')),[],'inspection must not write or connect')
    await page.close()
  }
  assert.deepEqual(errors,[])
  if(report)await fs.writeFile(path.join(report,'browser-results.json'),JSON.stringify({results,pageErrors:errors,hostPrimitives:true,apiStubbed:true},null,2))
  console.log('PASS: '+results.length+' real dialog cases; fixed headers, clipped independent content, reachable controls, keyboard focus, desktop/mobile/landscape, light/dark, glass and undimmed backdrop')
} finally {
  await browser?.close()
  if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
  await fs.rm(temp,{recursive:true,force:true})
}
