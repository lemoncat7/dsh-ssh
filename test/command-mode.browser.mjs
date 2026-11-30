// Actual ProfileEditor + production styles; all responses are isolated fixtures.
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer} from 'node:http'
const {chromium}=await import(process.env.DSH_PLAYWRIGHT_MODULE??'playwright')
const repo=fileURLToPath(new URL('../',import.meta.url)),temp=await fs.mkdtemp(path.join(os.tmpdir(),'ssh-command-mode-'))
let browser,server
try{
 await build({stdin:{resolveDir:repo,loader:'tsx',contents:`import {createRoot} from 'react-dom/client';import {ProfileEditor} from './src/profile-editor.tsx';import {installStyles} from './src/client.tsx';import {sshLocale} from './src/i18n.ts';sshLocale.setLocale('zh');installStyles();const p={id:'gate',name:'Gate',host:'192.0.2.1',port:22,username:'test',authType:'agent',proxy:{type:'none'},tags:[],connectTimeoutMs:15000,rawCommand:new URLSearchParams(location.search).get('raw')==='1',credential:{configured:true,fields:[]}};window.fetch=async(url,init)=>{window.saved=JSON.parse(init.body);return new Response('{}',{status:200,headers:{'Content-Type':'application/json'}})};createRoot(document.getElementById('root')).render(<ProfileEditor profile={p} profiles={[p]} vaultEntries={[]} proxyEntries={[]} onClose={()=>{}} onSaved={()=>{}}/>);`},outfile:path.join(temp,'fixture.js'),bundle:true,platform:'browser',jsx:'automatic',loader:{'.css':'text'},nodePaths:(process.env.DSH_BROWSER_NODE_PATH??'').split(path.delimiter).filter(Boolean),alias:{react:path.join(repo,'node_modules/react'),'react-dom':path.join(repo,'node_modules/react-dom')},plugins:[{name:'styles',setup(b){b.onLoad({filter:/\/src\/client\.tsx$/},async({path:file})=>({contents:await fs.readFile(file,'utf8')+'\nexport {installStyles};',loader:'tsx'}))}}]})
 const bundle=await fs.readFile(path.join(temp,'fixture.js'))
 server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/fixture.js'?'text/javascript':'text/html');res.end(req.url==='/fixture.js'?bundle:'<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/fixture.js"></script>')})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 browser=await chromium.launch({args:['--no-sandbox','--no-proxy-server'],...(process.env.DSH_CHROMIUM_EXECUTABLE?{executablePath:process.env.DSH_CHROMIUM_EXECUTABLE}:{})})
 for(const width of [1280,390])for(const initial of [false,true]){
  const page=await browser.newPage({viewport:{width,height:760}});page.on('pageerror',error=>{throw error})
  await page.goto(`http://127.0.0.1:${server.address().port}/?raw=${initial?1:0}`)
  const checkbox=page.getByRole('checkbox',{name:/原样执行命令/});await checkbox.waitFor();assert.equal(await checkbox.isChecked(),initial)
  await checkbox.setChecked(!initial)
  await page.locator('form button.dsh-ssh-primary-button').click()
  await page.waitForFunction(()=>window.saved!==undefined)
  assert.equal(await page.evaluate(()=>window.saved.profile.rawCommand),!initial)
  assert.equal(await page.evaluate(()=>window.saved.profile.host),'192.0.2.1')
  await page.close()
 }
 console.log('Passed 4 browser scenarios: desktop/mobile raw command setting loads and saves both enabled and disabled states.')
}finally{await browser?.close();server?.closeAllConnections();await new Promise(resolve=>server?server.close(resolve):resolve());await fs.rm(temp,{recursive:true,force:true})}
