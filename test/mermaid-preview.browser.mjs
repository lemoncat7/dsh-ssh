import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
const { chromium } = await import(process.env.DSH_PLAYWRIGHT_MODULE ?? 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url)), temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-mermaid-browser-'))
const docs = {
  plain: '# Ordinary Markdown\n\n```js\nconsole.log("hello")\n```\n',
  valid: '# Diagram\n\n```mermaid\nflowchart TD\n A[Start] --> B[Done]\n```\n\n```mermaid\nsequenceDiagram\n Alice->>Bob: Hello\n```\n',
  bad: '# Invalid\n\n```mermaid\nnot_a_real_diagram{{{\n```\n',
  hostile: '# Diagram\n\n```mermaid\nflowchart TD\n A["<img src=x onerror=parent.pwned=1>"] --> B[Safe]\n click A "javascript:parent.pwned=1"\n```\n',
}
let browser, server, watchdog
try {
  await build({ stdin: { resolveDir: repo, loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client'; import {useState,useEffect,useCallback} from 'react';
    import {SftpFilePreview} from './src/sftp-client.tsx'; import {installStyles} from './src/client.tsx'; import {sshLocale} from './src/i18n.ts';
    sshLocale.setLocale('zh');installStyles();const docs=${JSON.stringify(docs)};
    function App(){const [name,setName]=useState(new URLSearchParams(location.search).get('doc')||'valid');useEffect(()=>{window.setDoc=setName},[]);
      const entry={path:'/'+name+'.md',name:name+'.md',kind:'file',size:docs[name].length,modifiedAt:1};
      const load=useCallback(async()=>({...entry,kind:'text',mimeType:'text/markdown',text:docs[name],contentHash:'a'.repeat(64),truncated:false}),[name]);
      const stat=useCallback(async()=>entry,[name]);const save=useCallback(async input=>{window.savedText=input.text;docs[name]=input.text;return {contentHash:'b'.repeat(64)}},[name]);
      return <SftpFilePreview key={name} entry={entry} loadPreview={load} loadPathEntry={stat} saveMarkdown={location.search.includes('edit=1')?save:undefined} fileUrl={path=>'/download'+path} onBack={()=>{}}/>;
    }createRoot(document.getElementById('root')).render(<App/>);` }, outfile: path.join(temp, 'fixture.js'), bundle: true, platform: 'browser', jsx: 'automatic', loader: { '.css': 'text' }, nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(path.delimiter).filter(Boolean), alias: { react: path.join(repo, 'node_modules/react'), 'react-dom': path.join(repo, 'node_modules/react-dom') }, plugins: [{ name: 'styles', setup(b) { b.onLoad({ filter: /\/src\/client\.tsx$/ }, async ({ path: file }) => ({ contents: await fs.readFile(file, 'utf8') + '\nexport {installStyles};', loader: 'tsx' })) } }] })
  const fixture = await fs.readFile(path.join(temp, 'fixture.js')), renderer = await fs.readFile(path.join(repo, 'lib/mermaid-renderer.js.gz'))
  server = createServer((req,res)=>{
    if(req.url.startsWith('/ssh-local/v1/assets/mermaid-renderer.js')){res.setHeader('Content-Type','text/javascript');res.setHeader('Content-Encoding','gzip');res.end(renderer);return}
    res.setHeader('Content-Type',req.url==='/fixture.js'?'text/javascript':'text/html')
    res.end(req.url==='/fixture.js'?fixture:'<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#151923}#root{--ssh-text:#eee;--ssh-text-muted:#a9b3c3;--ssh-border:#3b4556;--ssh-bg:#151923;color:#eee;height:100vh}</style><body data-ds-dark-theme><div id="root" class="dsh-ssh-workspace"></div><script src="/fixture.js"></script>')
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  browser=await chromium.launch({args:['--no-sandbox','--no-proxy-server'],...(process.env.DSH_CHROMIUM_EXECUTABLE?{executablePath:process.env.DSH_CHROMIUM_EXECUTABLE}:{})})
  watchdog=setTimeout(()=>{void browser.close()},90000)
  const open=async(doc,edit=false,width=1280)=>{
    const page=await browser.newPage({viewport:{width,height:850}});page.setDefaultTimeout(12000);const errors=[];const requests=[]
    page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>requests.push(r.url()))
    await page.goto(`http://127.0.0.1:${server.address().port}/?doc=${doc}&edit=${edit?1:0}`)
    await page.locator('.dsh-ssh-markdown-preview').waitFor();return {page,errors,requests}
  }
  for(const edit of [false,true]){
    const {page,errors,requests}=await open('plain',edit)
    await page.getByText('console.log("hello")',{exact:true}).waitFor()
    assert.equal(await page.locator('.dsh-ssh-mermaid-block').count(),0)
    assert.equal(requests.filter(u=>u.includes('/assets/mermaid-renderer.js')).length,0)
    assert.deepEqual(errors,[]);await page.close()
  }
  for(const edit of [false,true]){
    const {page,errors,requests}=await open('valid',edit,edit?1280:390)
    await page.locator('.dsh-ssh-mermaid-frame').nth(1).waitFor()
    const first=page.frameLocator('.dsh-ssh-mermaid-frame').first();await first.locator('svg').waitFor();assert.match(await first.locator('svg').textContent(),/Start/)
    assert.equal(await page.locator('.dsh-ssh-mermaid-frame').first().getAttribute('sandbox'),'')
    assert.equal(requests.filter(u=>u.includes('/assets/mermaid-renderer.js')).length,1)
    if(edit){
      const save=page.getByRole('button',{name:'保存 Markdown',exact:true});assert.equal(await save.isEnabled(),false)
      await page.getByRole('button',{name:'查看源码',exact:true}).first().click();assert.equal(await save.isEnabled(),false)
      const code=page.locator('.dsh-ssh-mermaid-source-editor').first()
      await code.fill('flowchart TD\n A[Edited] --> B[Saved]')
      await page.waitForFunction(()=>!document.querySelector('button[aria-label="保存 Markdown"]').disabled)
      await code.press('Control+s');await page.waitForFunction(()=>typeof window.savedText==='string')
      const saved=await page.evaluate(()=>window.savedText)
      assert.match(saved,/```mermaid\nflowchart TD\n A\[Edited\] --> B\[Saved\]/)
      assert.match(saved,/sequenceDiagram/);assert.ok(!saved.includes('<svg')&&!saved.includes('<iframe'))
      await page.frameLocator('.dsh-ssh-mermaid-frame').first().getByText('Edited',{exact:true}).waitFor()
    }
    if(process.env.DSH_BROWSER_ARTIFACT_DIR)await page.screenshot({path:path.join(process.env.DSH_BROWSER_ARTIFACT_DIR,edit?'mermaid-editable.png':'mermaid-readonly-mobile.png')})
    assert.deepEqual(errors,[]);await page.close()
  }
  for(const edit of [false,true]){
    const {page,errors}=await open('bad',edit)
    await page.getByRole('alert').filter({hasText:'图表暂时无法渲染'}).waitFor()
    assert.match(edit?await page.locator('.dsh-ssh-mermaid-source-editor').inputValue():await page.locator('.dsh-ssh-mermaid-block pre code').textContent(),/not_a_real_diagram/)
    assert.deepEqual(errors,[]);await page.close()
  }
  {
    const {page,errors}=await open('hostile')
    await page.locator('.dsh-ssh-mermaid-frame').waitFor()
    assert.equal(await page.evaluate(()=>window.pwned),undefined)
    const diagram=page.frameLocator('.dsh-ssh-mermaid-frame');assert.equal(await diagram.locator('script,[onerror],[href^="javascript:"]').count(),0)
    assert.deepEqual(errors,[]);await page.close()
  }
  console.log('PASS: 7 Mermaid browser scenarios: lazy assets, readonly/editable diagrams, mobile, source-only save, invalid fallback and sandboxed output')
}finally{clearTimeout(watchdog);await browser?.close();server?.closeAllConnections();await new Promise(resolve=>server?server.close(resolve):resolve());await fs.rm(temp,{recursive:true,force:true})}
