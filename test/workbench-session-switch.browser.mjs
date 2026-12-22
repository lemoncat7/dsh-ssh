// Exercise the real slot election, SSH panel and xterm in a local browser.
// The session hooks, DSH frame, SSH endpoints and event streams are fixtures.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, stop } from 'esbuild'

const { chromium } = await import(process.env.DSH_PLAYWRIGHT_MODULE ?? 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { resolveDir: repo, loader: 'tsx', contents: `
    import { StrictMode, useSyncExternalStore } from 'react'
    import { createRoot } from 'react-dom/client'
    import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
    import { createController, RemoteSidebar, installStyles } from './src/client.tsx'
    import { sshLocale } from './src/i18n.ts'
    sshLocale.setLocale('zh')
    installStyles()
    const slots = new SlotCore()
    slots.inject = (name, setup) => setup()
    slots.register({name:'root', children:{main:{kind:'keyed',scope:'root'}}}, () => null)
    slots.register({name:'main',key:'conversation', children:{'main.conversation':{kind:'single',scope:'session-maybe'}}},
      () => <div id="chat">{current}</div>)
    const listeners = new Set()
    let current = 'a', panel = null
    const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
    const notify = () => listeners.forEach(fn => fn())
    const useSessions = selector => {
      const id = useSyncExternalStore(subscribe, () => current)
      return selector({byId: id ? {[id]:{retainedBy:{mainView:1}}} : {}})
    }
    const ctx = { slots, layout: {selectPanel(id){ panel = id; notify() }} }
    const controller = createController(ctx, () => {})
    window.activity = []
    const activity = { isOpen:()=>false, subscribe, selected:()=>undefined, open(...args){window.activity.push(args)} }
    window.switchChat = id => { current = id; notify() }
    window.otherPanel = () => ctx.layout.selectPanel('other')
    window.opened = controller.isOpen
    window.streams = []
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super()
        this.url = String(url)
        window.streams.push(this)
        if (this.url.includes('/terminals/')) queueMicrotask(() => this.onmessage?.({data:JSON.stringify({data:'READY',cursor:5,truncated:false,closed:false})}))
      }
      close(){ this.closed = true }
    }
    function Frame() {
      const id = useSessions(state => Object.keys(state.byId)[0])
      const selected = useSyncExternalStore(subscribe, () => panel)
      useSyncExternalStore(fn => slots.subscribe('main', fn), () => slots.getVersion('main'))
      useSyncExternalStore(fn => slots.subscribe('main.conversation', fn), () => slots.getVersion('main.conversation'))
      const Main = slots.entriesOfSlot('main').find(item => item.options.key === 'conversation').component
      const Session = slots.entriesOfSlot('main.conversation')[0]?.component
      const hooks = { useSessions, useWorkspaces: read => read({items:[]}) }
      return <><aside><RemoteSidebar wide controller={controller} activityController={activity} useSessions={useSessions} collapseSidebar={()=>{}} /></aside>
        <div id="main">{selected ? <div id="other" /> : Session ? <Session key={id} {...hooks}/> : <Main {...hooks}/>}</div></>
    }
    createRoot(document.getElementById('root')).render(<StrictMode><Frame/></StrictMode>)
  ` },
  write: false, outdir: 'fixture', bundle: true, platform: 'browser', jsx: 'automatic',
  loader: { '.css': 'text', '.module.css': 'local-css' },
  nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
  alias: {
    react: path.join(repo, 'node_modules/react'), 'react-dom': path.join(repo, 'node_modules/react-dom'),
    ...(process.env.DSH_SLOT_CORE_MODULE && { '@deepseek-ai/dsh-client-ui-slots': process.env.DSH_SLOT_CORE_MODULE }),
  },
  plugins: [{ name: 'expose-workbench', setup(builder) {
    builder.onLoad({ filter: /\/src\/client\.tsx$/ }, async ({ path: file }) => ({
      contents: await readFile(file, 'utf8') + '\nexport { createController, RemoteSidebar, installStyles }', loader: 'tsx',
    }))
  } }],
})
await stop()
const script = bundle.outputFiles.find(file => file.path.endsWith('.js'))
const styles = bundle.outputFiles.find(file => file.path.endsWith('.css'))

const profiles = Array.from({ length: 8 }, (_, i) => ({
  id: 'h' + i, name: 'Host ' + i, host: 'h' + i + '.test', username: 'test', port: 22, tags: [],
  proxy: { type: 'none' }, credential: { configured: true, fields: [], source: 'profile' },
}))
const ftp = ['allowed', 'private'].map(id => ({ id, name: id + ' FTP', protocol: 'ftp', host: id + '.test', port: 21, username: 'test' }))
const grants = Object.fromEntries(['a', 'b', 'c'].map(id => [id, {
  sessionId: id, mountMode: 'independent', profileIds: id === 'a' ? profiles.slice(0, 6).map(p => p.id) : id === 'b' ? ['h7'] : ['h3', 'h4', 'h5'],
  fileEndpointIds: id === 'a' ? ['ftp:allowed'] : [], filePermission: 'browse', requireFileApproval: true,
  permission: id === 'a' ? 'terminal' : 'exec', requireCommandApproval: true,
  workingDirectories: {}, workingProjectIds: {}, mountedProjectIds: {},
}]))
const browser = await chromium.launch({ args: ['--no-sandbox', '--no-proxy-server'], ...(process.env.DSH_CHROMIUM_EXECUTABLE && { executablePath: process.env.DSH_CHROMIUM_EXECUTABLE }) })
try {
  const page = await browser.newPage({ viewport: { width: 1512, height: 900 } })
  page.setDefaultTimeout(10000)
  const errors = [], attaches = [], inputs = [], deletes = [], writes = []
  let creates = 0, releaseSave
  const delayedSave = new Promise(resolve => { releaseSave = resolve })
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message) })
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    const pathname = url.pathname.replace('/ssh-local/v1', '')
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0}#root{display:grid;grid-template-columns:248px minmax(0,1fr);height:100vh}#main{display:flex;flex-direction:column;min-height:0}</style><div id="root"></div><script src="/fixture.js"></script>' })
    if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: Buffer.from(script.contents) })
    if (pathname === '/fixture.css') return route.fulfill({ contentType: 'text/css', body: Buffer.from(styles.contents) })
    let json = []
    if (pathname === '/profiles') json = profiles
    if (pathname === '/ftp-profiles') json = ftp
    if (pathname === '/workspace-revision') json = { revision: 'test' }
    if (pathname === '/injections') json = grants[url.searchParams.get('sessionId')]
    if (pathname.startsWith('/injections/')) {
      const id = pathname.split('/').at(-1), value = request.postDataJSON()
      writes.push([id, value])
      if (id === 'a') await delayedSave
      grants[id] = json = value
    }
    if (pathname === '/terminals') json = { id: 'terminal-' + ++creates }
    if (pathname.endsWith('/attach')) { attaches.push(pathname); json = { inputEpoch: 'epoch-' + attaches.length } }
    if (pathname.endsWith('/input')) inputs.push([pathname, request.postDataJSON()])
    if (request.method() === 'DELETE') deletes.push(pathname)
    if (pathname.endsWith('/sftp/directory')) json = { path: '~', parent: null, entries: [] }
    if (pathname === '/file-transfer/preferences') json = { uploadConcurrency: 3, downloadConcurrency: 3 }
    if (pathname === '/file-transfer/endpoints') json = ftp.map(p => ({...p, id:'ftp:' + p.id, kind:'ftp', address:p.host, initialPath:'/'}))
    return route.fulfill({ json })
  })
  await page.goto('http://workbench.test/')
  const rows = page.locator('.dsh-ssh-sidebar-row')
  const more = page.locator('.dsh-ssh-sidebar-more')
  const switchChat = id => page.evaluate(id => window.switchChat(id), id)
  const tab = name => page.getByRole('tab', { name, exact: true })
  const host = n => page.locator('.dsh-ssh-tree-host-main').filter({ hasText: 'Host ' + n })
  const mounted = n => page.locator('.dsh-ssh-tree-host-row.is-authorized').filter({ hasText: 'Host ' + n })
  await more.waitFor()
  assert.equal(await rows.count(), 3)
  assert.equal(await more.innerText(), '显示更多（4）')
  await more.click()
  assert.equal(await rows.count(), 7)
  assert.equal(await rows.last().locator('strong').innerText(), 'allowed FTP')
  assert.equal(await more.innerText(), '收起')
  await more.click()
  assert.equal(await rows.count(), 3)
  await more.click()
  await switchChat('c')
  await rows.first().filter({hasText:'Host 3'}).waitFor()
  assert.equal(await rows.count(), 3)
  assert.equal(await more.count(), 0)
  await switchChat('a')
  await more.waitFor()
  assert.equal(await rows.count(), 3)
  assert.deepEqual(await page.evaluate(() => window.activity), [])

  await page.locator('.dsh-ssh-sidebar-panel').click()
  await host(0).dblclick()
  await page.locator('.dsh-ssh-desk-actions button').nth(1).click()
  await page.waitForFunction(() => window.streams.filter(s => !s.closed && s.url.includes('/terminals/')).length === 2)
  const panes = page.locator('.dsh-ssh-terminal-slot')
  await panes.last().locator('.xterm').click()
  await page.evaluate(() => {
    window.before = [...document.querySelectorAll('.dsh-ssh-workspace, .dsh-ssh-terminal-desk, .xterm')]
    window.beforeStreams = window.streams.filter(s => !s.closed && s.url.includes('/terminals/'))
  })
  await switchChat('b')
  await rows.first().filter({hasText:'Host 7'}).waitFor()
  assert.equal(await rows.count(), 1)
  assert.equal(await panes.last().getAttribute('data-focused'), 'true')
  await panes.last().locator('.xterm').click()
  const input = page.waitForResponse('**/terminals/*/input')
  await page.keyboard.type('x')
  await input
  assert.equal(inputs[0][0], '/terminals/terminal-2/input')
  assert.equal(inputs[0][1].text, 'x')
  await switchChat(undefined)
  await page.locator('.dsh-ssh-sidebar-note').waitFor()
  await switchChat('a')
  await more.waitFor()
  await page.evaluate(() => {
    const stream = window.streams.find(s => !s.closed && s.url.includes('/activity/events?sessionId=a'))
    stream.dispatchEvent(new MessageEvent('terminal-opened', {data: JSON.stringify({type:'terminal-opened',sessionId:'a',profileId:'h0',terminalId:'ai-terminal',createdAt:1})}))
  })
  assert.deepEqual(await page.evaluate(() => window.activity), [['a','h0','terminals']])
  assert.equal(await page.evaluate(() => window.opened()), true)
  assert.equal(await page.evaluate(() => window.before.length === 4 && window.before.every(node => node.isConnected) && window.beforeStreams.every(s => !s.closed)), true)
  assert.equal(creates, 2)
  assert.equal(attaches.length, 2)

  await tab('文件传输').click()
  await page.locator('.dsh-ssh-transfer-tabs .is-add').click()
  const activeTransfer = page.locator('.dsh-ssh-transfer-tab.is-active')
  await page.evaluate(() => { window.transfer = document.querySelector('.dsh-ssh-transfer-tab.is-active') })
  const access = page.locator('.dsh-ssh-pane-manage-button').first()
  await access.filter({hasText:'会话访问 1'}).click()
  await page.locator('.dsh-ssh-file-access-endpoint.is-mounted').waitFor()
  await switchChat('b')
  await page.locator('.dsh-ssh-file-access-dialog').waitFor({state:'detached'})
  await access.filter({hasText:'会话访问 0'}).waitFor()
  assert.equal(await activeTransfer.evaluate(node => node === window.transfer), true)
  await tab('主机与项目').click()
  await mounted(7).waitFor()
  assert.equal(await host(7).getAttribute('aria-pressed'), 'true')
  assert.equal(await mounted(0).count(), 0)
  const permissions = page.getByRole('button', { name: '当前会话权限', exact: true })
  const permissionChoice = page.locator('.dsh-ssh-access-segments button[aria-pressed=true]')
  await permissions.click()
  await permissionChoice.waitFor()
  assert.equal(await permissionChoice.innerText(), '仅命令')
  await switchChat('a')
  await mounted(0).waitFor()
  await page.locator('.dsh-ssh-access-footer').waitFor({ state: 'detached' })
  await permissions.click()
  await permissionChoice.waitFor()
  assert.equal(await permissionChoice.innerText(), '终端控制')
  await page.locator('.dsh-ssh-dialog > header button').click()
  const saving = page.waitForRequest('**/injections/a')
  await mounted(0).locator('.dsh-ssh-tree-mount').click()
  await saving
  await switchChat('b')
  await mounted(7).waitFor()
  const savedB = page.waitForResponse('**/injections/b')
  await mounted(7).locator('.dsh-ssh-tree-mount').click()
  await savedB
  assert.deepEqual(writes.map(([id, value]) => [id, value.sessionId, value.profileIds, value.fileEndpointIds]), [
    ['a','a',['h1','h2','h3','h4','h5'],['ftp:allowed']], ['b','b',[],[]],
  ])
  const savedA = page.waitForResponse('**/injections/a')
  releaseSave()
  await savedA
  await page.locator('.dsh-ssh-sidebar-note').waitFor()
  assert.equal(await page.locator('.dsh-ssh-tree-host-row.is-authorized').count(), 0)
  await tab('终端与文件').click()
  assert.equal(attaches.length, 2)
  await page.locator('.dsh-ssh-brand button').click()
  await page.locator('#chat').waitFor()
  assert.equal(await page.locator('#chat').innerText(), 'b')
  await switchChat('c')
  await page.locator('.dsh-ssh-sidebar-panel').click()
  await page.locator('.dsh-ssh-terminal-slot .xterm').last().waitFor()
  await page.waitForFunction(() => window.streams.filter(s => !s.closed && s.url.includes('/terminals/')).length === 2)
  assert.equal(await page.evaluate(() => window.before.slice(2).every(node => node.isConnected)), true)
  assert.equal(creates, 2)
  assert.deepEqual(attaches.slice(2).sort(), attaches.slice(0, 2).sort())
  assert.deepEqual(deletes, [])
  await page.evaluate(() => window.otherPanel())
  await page.waitForFunction(() => !window.opened())
  assert.equal(await page.locator('#other').count(), 1)
  assert.deepEqual(errors, [])
  console.log('PASS sidebar 3/all, root slot, live split terminals and input, transfer tab, session permissions, concurrent saves, explicit close/reopen and other panels')
} finally {
  await browser.close()
}
