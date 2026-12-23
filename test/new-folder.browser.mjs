import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'

const { chromium } = await import(process.env.DSH_PLAYWRIGHT_MODULE ?? 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { resolveDir: repo, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { useState } from 'react'
    import { FileTransferWorkspace } from './src/file-transfer-workspace.tsx'
    import { ActivityFtpBrowser, ActivitySftpBrowser, ProfileSftpPane } from './src/sftp-client.tsx'
    import { installStyles } from './src/client.tsx'
    import { sshLocale } from './src/i18n.ts'
    installStyles()
    sshLocale.setLocale('zh')
    const mode = location.search.slice(1)
    const ftp = mode === 'ftp'
    const profile = { id: ftp ? 'ftp:f' : 'h', name: 'Test', kind: ftp ? 'ftp' : 'sftp', host: 'fixture', port: 21, username: 'user', cwd: '/files', protocol: ftp ? 'ftps-explicit' : 'sftp' }
    const saved = async () => {}
    function App() {
      const [terminalPath, setPath] = useState('/files')
      const [sessionId, setSession] = useState('owner')
      window.setSession = setSession
      window.setPath = setPath
      if (mode === 'transfer') return <FileTransferWorkspace ftpProfiles={[]} vaultEntries={[]} proxyEntries={[]} access={{value:null}} onProfilesChanged={()=>{}} />
      if (mode === 'terminal') return <ProfileSftpPane embedded profile={profile} initialPath="/files" terminalPath={terminalPath} />
      const props = { sessionId, profile, profiles:[profile], onProfile:()=>{}, onSaved:saved }
      return <div className="dsh-ssh-activity-panel" style={{height:'100vh',width:'100%'}}>{ftp
        ? <ActivityFtpBrowser {...props} canTransfer={sessionId === 'owner'}/>
        : <ActivitySftpBrowser {...props} />}</div>
    }
    createRoot(document.getElementById('root')).render(<App/>)
  ` },
  bundle: true, outfile: 'fixture.js', write: false, platform: 'browser', jsx: 'automatic', loader: { '.css': 'text' },
  nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
  alias: { react: path.join(repo, 'node_modules/react'), 'react-dom': path.join(repo, 'node_modules/react-dom') },
  plugins: [{ name: 'styles', setup(b) {
    b.onLoad({ filter: /\/src\/client\.tsx$/ }, async ({ path }) => ({ contents: await readFile(path, 'utf8') + '\nexport {installStyles};', loader: 'tsx' }))
  } }],
})
const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath: process.env.DSH_CHROMIUM_EXECUTABLE })
try {
  for (const mode of ['ftp', 'sftp', 'terminal', 'transfer']) {
    const page = await browser.newPage({ viewport: { width: mode === 'transfer' ? 780 : mode === 'terminal' ? 250 : 320, height: 510 } })
    page.setDefaultTimeout(9000)
    const errors = [], requests = [], entries = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), query = url.searchParams
      const reply = (json, status = 200) => route.fulfill({ status, json })
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<link rel="stylesheet" href="/fixture.css"><style>body{margin:0}#root{height:100vh;width:100vw}</style><div id="root" class="dsh-ssh-workspace"></div><script src="/fixture.js"></script>' })
      if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles.find(f => f.path.endsWith('.js')).text })
      if (url.pathname === '/fixture.css') return route.fulfill({ contentType: 'text/css', body: bundle.outputFiles.find(f => f.path.endsWith('.css')).text })
      if (url.pathname.endsWith('/endpoints')) return reply([{ name:'Test', kind:'ftp', protocol:'ftp', id:'ftp:f', initialPath:'/files', address:'fixture' }])
      if (url.pathname.endsWith('/jobs')) return reply([])
      if (url.pathname.endsWith('/preferences')) return reply({ uploadConcurrency: 4, downloadConcurrency: 4 })
      if (req.method() === 'POST' && url.pathname.endsWith('/file-transfer/directory')) {
        const { directory, name } = req.postDataJSON()
        requests.push([query.get('endpointId'), query.get('sessionId'), directory, name, req.headers()['x-dsh-ssh-request']])
        if (name === 'taken') return reply({ code: 'DIRECTORY_EXISTS' }, 409)
        if (name === 'locked') return reply({ code: 'DIRECTORY_PERMISSION_DENIED' }, 403)
        const path = directory + '/' + name
        entries.push({ name, path, kind:'directory', size:0, modifiedAt:1 })
        return reply({ path }, 201)
      }
      if (url.pathname.endsWith('/directory') || url.pathname.endsWith('/files')) return reply({ path: query.get('path'), parent:'/', entries })
      return reply({})
    })
    await page.goto('http://localhost/?' + mode, {timeout:30000})
    if (mode === 'transfer') {
      await page.locator('.dsh-ssh-endpoint-row').first().click()
      await page.getByRole('button', { name:'2 栏' }).first().click()
      await page.locator('.dsh-ssh-endpoint-row').first().click()
    }
    const button = page.getByRole('button', { name: '新建文件夹', exact: true }).first()
    const grid = page.getByRole('grid').first()
    const menu = page.getByRole('menuitem', { name: '新建文件夹' })
    const dialog = page.locator('.dsh-ssh-new-folder')
    const input = dialog.getByRole('textbox')
    await grid.locator('.dsh-ssh-sftp-state, .dsh-ssh-table-empty').first().waitFor()
    assert.ok(await button.evaluate(el => el.closest('form').scrollWidth <= el.closest('form').clientWidth), mode + ' toolbar should fit')
    if (mode === 'sftp') {
      await page.getByRole('button', { name: '展开目录' }).click()
      await page.locator('.dsh-ssh-preview-modal').waitFor()
    }
    await button.click()
    await input.waitFor()
    assert.ok(await input.evaluate(el => document.activeElement === el), mode + ' input should have focus')
    await input.fill('../bad')
    await input.press('Enter')
    await dialog.getByRole('alert').waitFor()
    assert.equal(requests.length, 0)
    for (const [name, error] of [['taken','同名'], ['locked','写入权限']]) {
      await input.fill(name)
      await input.press('Enter')
      await dialog.getByRole('alert').filter({ hasText:error }).waitFor()
      assert.equal(await input.inputValue(), name)
    }
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    if (mode === 'sftp') assert.ok(await page.locator('.dsh-ssh-preview-modal').isVisible())
    await grid.click({ button: 'right' })
    await menu.waitFor()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'detached' })
    if (mode === 'sftp') assert.ok(await page.locator('.dsh-ssh-preview-modal').isVisible())
    await grid.click({ button: 'right' })
    await menu.click()
    await input.fill('资料 1')
    if (mode === 'terminal') {
      await page.evaluate(() => window.setPath('/elsewhere'))
      await page.waitForTimeout(350)
      assert.match(await dialog.textContent(), /\/files/)
    }
    if (mode === 'transfer') await dialog.getByRole('button', { name:'创建', exact:true }).click()
    else await input.press('Enter')
    await dialog.waitFor({ state:'detached' })
    await page.getByRole('row').filter({ hasText:'资料 1' }).nth(mode === 'transfer' ? 1 : 0).waitFor()
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[2], [mode === 'ftp' || mode === 'transfer' ? 'ftp:f' : 'sftp:h', mode === 'ftp' || mode === 'sftp' ? 'owner' : null, '/files', '资料 1', '1'])
    if (mode === 'ftp') {
      await grid.getByRole('row').filter({ hasText: '资料 1' }).click({ button: 'right' })
      await menu.waitFor()
      await grid.click({ position: { x: 10, y: 200 } })
      await menu.waitFor({ state: 'detached' })
      await button.click()
      await input.fill('old-session')
      await page.evaluate(() => window.setSession('reader'))
      await dialog.waitFor({ state:'detached' })
      assert.equal(await button.count(), 0)
      await grid.click({ button:'right' })
      assert.equal(await menu.count(), 0)
    }
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS new folder in ' + mode)
  }
} finally { await browser.close() }
