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
    const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: mode === 'transfer' ? 780 : mode === 'terminal' ? 250 : 320, height: 510 } })
    page.setDefaultTimeout(9000)
    const file = 'setup #1.exe'
    const errors = [], requests = [], entries = [{ name: file, path: '/files/' + file, size: 32, kind: 'file', modifiedAt: 1 }]
    const downloads = [], renames = [], sums = []
    page.on('download', download => downloads.push(download.suggestedFilename()))
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), query = url.searchParams
      const reply = (json, status = 200) => route.fulfill({ status, json })
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<link rel="stylesheet" href="/fixture.css"><style>body{margin:0}#root{height:100vh;width:100vw}</style><div id="root" class="dsh-ssh-workspace"></div><script src="/fixture.js"></script>' })
      if (url.pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles.find(f => f.path.endsWith('.js')).text })
      if (url.pathname === '/fixture.css') return route.fulfill({ contentType: 'text/css', body: bundle.outputFiles.find(f => f.path.endsWith('.css')).text })
      if (url.pathname.endsWith('/endpoints')) return reply([
        { name:'Test', kind:'ftp', protocol:'ftp', id:'ftp:f', initialPath:'/files', host:'192.0.2.1', port:21, address:'user@192.0.2.1:21' },
        { name:'Test SSH', kind:'sftp', protocol:'sftp', id:'sftp:h', initialPath:'/files', host:'build.example.com', port:2222, address:'user@build.example.com:2222' },
      ])
      if (url.pathname.endsWith('/jobs')) return reply([])
      if (url.pathname.endsWith('/preferences')) return reply({ uploadConcurrency: 4, downloadConcurrency: 4 })
      if (url.pathname.endsWith('/file-transfer/rename')) {
        const { directory, sourceName, name } = req.postDataJSON()
        renames.push([query.get('endpointId'),query.get('sessionId'),directory,sourceName,name,req.headers()['x-dsh-ssh-request']])
        if (name === 'taken') return reply({error:'already exists',code:'RENAME_EXISTS'},409)
        const entry = entries.find(item=>item.name===sourceName)
        entry.name = name
        entry.path = directory + '/' + name
        return reply({path:entry.path})
      }
      if (url.pathname.endsWith('/file-transfer/checksums')) {
        sums.push([query.get('endpointId'),query.get('sessionId'),query.get('path')])
        return reply({sha256:'b'.repeat(64)})
      }
      if (url.pathname.endsWith('/file-transfer/stat') || url.pathname.endsWith('/file-transfer/preview')) {
        return reply({...entries[0], ...(query.get('sessionId')==='reader'?{}:{canQueryChecksums:true, checksums:{md5:'a'.repeat(32)}}),
          ...(url.pathname.endsWith('/preview') ? {kind:'binary',mimeType:'application/zip'} : {})})
      }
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
      await page.locator('.dsh-ssh-endpoint-row').last().click()
    }
    const button = page.getByRole('button', { name: '新建文件夹', exact: true }).first()
    const grid = page.getByRole('grid').first()
    const menu = page.getByRole('menuitem', { name: '新建文件夹' })
    const dialog = page.locator('.dsh-ssh-new-folder')
    const input = dialog.getByRole('textbox')
    await grid.getByRole('row').filter({ hasText: file }).waitFor()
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
    await grid.click({ button: 'right', position: { x: 10, y: 120 } })
    assert.equal(await menu.count(), 0)
    assert.equal(await dialog.count(), 0)
    if (mode === 'sftp') assert.ok(await page.locator('.dsh-ssh-preview-modal').isVisible())
    const origins = mode === 'transfer' ? ['ftp://192.0.2.1:21', 'sftp://build.example.com:2222']
      : [mode === 'ftp' ? 'ftps://fixture:21' : 'sftp://fixture:21']
    for (const [i, origin] of origins.entries()) {
      const row = page.getByRole('grid').nth(i).getByRole('row').filter({ hasText: file })
      await row.click({ button:'right' })
      assert.equal(await menu.count(), 0)
      await row.hover()
      const copy = row.getByRole('button', { name: '复制 ' + file + ' 的 URL' })
      await copy.click()
      await row.locator('[data-result="copied"]').waitFor()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), origin + '/files/setup%20%231.exe')
      assert.ok(await row.evaluate(el => {
        const buttons = [...el.querySelectorAll('a[download],button')].map(b => b.getBoundingClientRect())
        return buttons.every((b, i) => b.width >= 24 && b.right <= el.getBoundingClientRect().right && (!i || b.left >= buttons[i-1].right))
      }), mode + ' actions should fit without overlap')
      assert.equal(await dialog.count(), 0)
      assert.equal(downloads.length, 0)
      if (mode === 'sftp') {
        // HTTP fallback inside the expanded directory dialog, with the keyboard focus retained.
        await page.evaluate(async () => {
          window.realClipboard = navigator.clipboard
          await window.realClipboard.writeText('before')
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
        })
        await copy.press('Enter')
        assert.equal(await page.evaluate(() => window.realClipboard.readText()), origin + '/files/setup%20%231.exe')
        assert.ok(await copy.evaluate(el => el === document.activeElement))
        await page.evaluate(() => {
          delete navigator.clipboard
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw Error('denied') } } })
          document.execCommand = () => false
        })
        await copy.click()
        await row.locator('[data-result="failed"]').waitFor()
        assert.equal(await row.locator('textarea').count(), 0)
        assert.equal(downloads.length, 0)
      }
    }
    if (mode==='ftp'||mode==='transfer') {
      await grid.getByRole('row').filter({hasText:file}).click()
      const details = page.locator('.dsh-ssh-remote-details').first()
      await details.getByText('b'.repeat(64)).waitFor()
      await details.getByText('a'.repeat(32)).waitFor()
      assert.ok(await details.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      await details.getByRole('button',{name:'复制 SHA-256'}).click()
      await page.waitForFunction(async()=>await navigator.clipboard.readText()==='b'.repeat(64))
      assert.deepEqual(sums,[['ftp:f',mode==='ftp'?'owner':null,'/files/'+file]])
      assert.equal(downloads.length,0)
      if(mode==='ftp') await page.getByRole('button',{name:'返回目录'}).click()
      else await page.keyboard.press('Escape')
      await details.waitFor({state:'detached'})
    }
    const original = grid.getByRole('row').filter({hasText:file})
    await original.hover()
    await original.getByRole('button',{name:'重命名 '+file}).click()
    assert.equal(await input.inputValue(),file)
    await input.fill('../bad')
    await input.press('Enter')
    await dialog.getByRole('alert').waitFor()
    assert.equal(renames.length,0)
    await input.fill('taken')
    await input.press('Enter')
    await dialog.getByRole('alert').filter({ hasText:'同名' }).waitFor()
    await input.fill('应用 2.exe')
    await input.press('Enter')
    await dialog.waitFor({state:'detached'})
    await grid.getByRole('row').filter({hasText:'应用 2.exe'}).waitFor()
    assert.deepEqual(renames[1], [mode === 'ftp' || mode === 'transfer' ? 'ftp:f' : 'sftp:h', mode === 'ftp' || mode === 'sftp' ? 'owner' : null, '/files', file, '应用 2.exe', '1'])
    await button.click()
    await input.fill('资料 1')
    if (mode === 'terminal') {
      await page.evaluate(() => window.setPath('/elsewhere'))
      await page.waitForTimeout(350)
      assert.match(await dialog.textContent(), /\/files/)
    }
    if (mode === 'transfer') await dialog.getByRole('button', { name:'创建', exact:true }).click()
    else await input.press('Enter')
    await dialog.waitFor({ state:'detached' })
    await grid.getByRole('row').filter({ hasText:'资料 1' }).waitFor()
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[2], [mode === 'ftp' || mode === 'transfer' ? 'ftp:f' : 'sftp:h', mode === 'ftp' || mode === 'sftp' ? 'owner' : null, '/files', '资料 1', '1'])
    if (mode === 'ftp') {
      await grid.getByRole('row').filter({ hasText: '资料 1' }).click({ button: 'right' })
      assert.equal(await menu.count(), 0)
      await button.click()
      await input.fill('old-session')
      await page.evaluate(() => window.setSession('reader'))
      await dialog.waitFor({ state:'detached' })
      assert.equal(await button.count(), 0)
      await grid.getByRole('row').filter({hasText:'应用 2.exe'}).waitFor()
      assert.equal(await grid.locator('.dsh-ssh-rename').count(),0)
      await grid.getByRole('row').filter({hasText:'应用 2.exe'}).click()
      const unsupported=page.locator('.dsh-ssh-remote-details').first()
      await unsupported.waitFor()
      assert.doesNotMatch(await unsupported.textContent(),/MD5|SHA-256/)
      assert.equal(sums.length,1)
      await page.getByRole('button',{name:'返回目录'}).click()
      await grid.click({ button:'right' })
      assert.equal(await menu.count(), 0)
    }
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS file details, rename, toolbar folder creation, no context menu and URL copy in ' + mode)
  }
} finally { await browser.close() }
