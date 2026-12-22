// Real RemoteSidebar, shared access hook, production API and store; no SSH connections.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { SshStore } from '../lib/store.js'
import { registerSshApi } from '../lib/api.js'
import { newSessionAccess } from '../lib/session-defaults.js'
const { chromium } = await import(process.env.DSH_PLAYWRIGHT_MODULE ?? 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-chat-refresh-'))
let browser, server, watchdog
try {
  const store = await SshStore.open(path.join(temp, 'state.json'), { allowPublicBind: false, defaultCommandTimeoutMs: 1000, maxOutputChars: 1000 })
  await store.update(s => {
    s.profiles = ['h', 'other'].map((id, index) => ({ id, name: index ? 'Other host' : 'fnos', host: id + '.example.test', port: 22, username: 'test', authType: 'agent', proxy: { type: 'none' }, tags: [], createdAt: 1, updatedAt: 1 }))
    s.injections = [{ ...newSessionAccess('b', store.settings()), profileIds: ['other'] }]
  })
  await build({
    stdin: { resolveDir: repo, loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {StrictMode,useState,useEffect} from 'react';
      import {RemoteSidebar,installStyles} from './src/client.tsx';
      import {useSessionAccess} from './src/session-access.ts';
      import {useWorkspaceRefresh} from './src/use-workspace-refresh.ts';
      import {sshLocale} from './src/i18n.ts';
      sshLocale.setLocale('zh');installStyles();
      const controller={subscribe:()=>()=>{},isOpen:()=>false,selected:()=>undefined,open(){},close(){}};
      function SharedAccess({id}){const access=useSessionAccess(id);useWorkspaceRefresh(access.refresh);return <output data-access>{access.value?.profileIds.join(',')}</output>}
      function App(){const [id,setId]=useState('s');const [shared,setShared]=useState(false);useEffect(()=>{window.switchSession=setId;window.showShared=()=>setShared(true)},[]);return <><RemoteSidebar wide useSessions={selector=>selector({current:id,byId:{}})} controller={controller} activityController={controller} collapseSidebar={()=>{}}/>{shared&&<SharedAccess id={id}/>}</>}
      const app=<App/>;createRoot(document.getElementById('root')).render(location.search.includes('strict')?<StrictMode>{app}</StrictMode>:app);
    ` },
    outfile: path.join(temp, 'fixture.js'), bundle: true, platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'text' }, nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
    alias: { react: path.join(repo, 'node_modules/react'), 'react-dom': path.join(repo, 'node_modules/react-dom') },
    plugins: [{ name: 'production-sidebar', setup(builder) {
      builder.onLoad({ filter: /\/src\/client\.tsx$/ }, async ({ path: file }) => ({ contents: await fs.readFile(file, 'utf8') + '\nexport {RemoteSidebar,installStyles};', loader: 'tsx' }))
    } }],
  })
  let route, holdNext = false, release, held
  const streams = new Set()
  registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh-local/v1', {
    store, credentials: { describe: async () => ({ configured: true, fields: [], writable: true }) },
  })
  const bundle = await fs.readFile(path.join(temp, 'fixture.js'))
  server = createServer((req, res) => {
    if (req.url.startsWith('/ssh-local/')) {
      if (req.url === '/ssh-local/v1/workspace-events') { streams.add(res); res.once('close', () => streams.delete(res)) }
      if (holdNext && req.url.startsWith('/ssh-local/v1/injections?sessionId=s')) {
        holdNext = false
        const snapshot = store.sessionAccess('s')
        release = () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(snapshot)) }
        held?.(); return
      }
      void route.handler(req, res); return
    }
    res.setHeader('Content-Type', req.url === '/fixture.js' ? 'text/javascript' : 'text/html')
    res.end(req.url === '/fixture.js' ? bundle : '<div id="root"></div><script src="/fixture.js"></script>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  browser = await chromium.launch({ args: ['--no-sandbox', '--no-proxy-server'], ...(process.env.DSH_CHROMIUM_EXECUTABLE ? { executablePath: process.env.DSH_CHROMIUM_EXECUTABLE } : {}) })
  watchdog = setTimeout(() => { void browser.close() }, 90000)
  const mount = async ids => store.update(s => {
    const next = { ...newSessionAccess('s', store.settings()), profileIds: ids }
    const index = s.injections.findIndex(i => i.sessionId === 's')
    if (index < 0) s.injections.push(next); else s.injections[index] = next
  })
  for (const strict of [false, true]) {
    await mount([])
    const page = await browser.newPage()
    const errors = []; page.on('pageerror', e => errors.push(e.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/${strict ? '?strict' : ''}`)
    assert.equal(await page.locator('.dsh-ssh-sidebar-title').getAttribute('aria-expanded'), 'true')
    await page.locator('.dsh-ssh-sidebar-note').waitFor()
    await mount(['h'])
    await page.getByRole('button').filter({ has: page.getByText('fnos', { exact: true }) }).waitFor({ timeout: 1500 })
    await mount([])
    await page.getByText('fnos', { exact: true }).waitFor({ state: 'detached', timeout: 1500 })
    await page.evaluate(() => window.showShared())
    await page.locator('[data-access]').waitFor({state:'attached'})
    await mount(['h'])
    await page.waitForFunction(() => document.querySelector('[data-access]').textContent === 'h', undefined, { timeout: 1500 })
    await page.getByText('fnos', { exact: true }).waitFor({ timeout: 1500 })
    assert.equal(streams.size, 1, 'Sidebar and workbench share one event stream')
    for (const response of streams) response.end()
    await mount([])
    await page.getByText('fnos', { exact: true }).waitFor({ state: 'detached', timeout: 6500 })
    await page.waitForFunction(() => document.querySelector('[data-access]').textContent === '', undefined, { timeout: 1500 })
    await mount(['h'])
    await page.getByText('fnos', { exact: true }).waitFor({ timeout: 1500 })
    holdNext = true
    const holding = new Promise(resolve => { held = resolve })
    let holdingTimeout
    store.markWorkspaceChanged()
    try { await Promise.race([holding, new Promise((_, reject) => { holdingTimeout = setTimeout(() => reject(new Error('No refresh request after push')), 5000) })]) }
    finally { clearTimeout(holdingTimeout) }
    await page.evaluate(() => window.switchSession('b'))
    await page.getByText('Other host', { exact: true }).waitFor({ timeout: 1500 })
    const stale = page.waitForResponse(response => response.url().includes('/injections?sessionId=s'))
    release(); await stale
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.getByText('fnos', { exact: true }).count(), 0)
    assert.equal(await page.getByText('Other host', { exact: true }).count(), 1)
    assert.equal(await page.locator('[data-access]').textContent(), 'other')
    assert.deepEqual(errors, [])
    await page.close()
    for (let attempt = 0; streams.size && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(streams.size, 0, 'Unmount closes the shared stream')
    console.log('PASS strict=' + strict + ': immediate mount/unmount, shared stream/access, reconnect, session switch, stale response and cleanup')
  }
} finally {
  clearTimeout(watchdog); await browser?.close()
  server?.closeAllConnections(); await new Promise(resolve => server ? server.close(resolve) : resolve())
  await fs.rm(temp, { recursive: true, force: true })
}
