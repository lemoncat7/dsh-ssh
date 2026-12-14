// Real React form -> API -> store, with isolated state and no external FTP host.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { registerSshApi } from '../lib/api.js'
import { SshCredentialVault } from '../lib/credentials.js'
import { NetworkDialer } from '../lib/network-dialer.js'
import { SshStore } from '../lib/store.js'
import { createFtpServer } from '../test/fixtures/ftp-server.mjs'

const { chromium } = await import(process.env.SSH_PLAYWRIGHT_MODULE ?? 'playwright')
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `import {useEffect,useState} from 'react'; import {createRoot} from 'react-dom/client'; import {installStyles} from './src/client.tsx'; import {FtpConnectionsDialog} from './src/ftp-profile-editor.tsx';
    installStyles();
    function App() {
      const [profiles,setProfiles]=useState([]), [vaultEntries,setVaultEntries]=useState([]);
      const refresh=()=>fetch('/ssh-local/v1/ftp-profiles').then(r=>r.json()).then(setProfiles);
      useEffect(()=>{fetch('/ssh-local/v1/vault').then(r=>r.json()).then(setVaultEntries)},[]);
      return <FtpConnectionsDialog profiles={profiles} vaultEntries={vaultEntries} proxyEntries={[]} onClose={()=>{}} onChanged={refresh}/>;
    }
    createRoot(document.getElementById('root')).render(<App/>);`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, outdir: '/tmp/ftp-auth-bundle', platform: 'browser', format: 'iife', jsx: 'automatic',
  loader: { '.css': 'text' },
  nodePaths: (process.env.DSH_BROWSER_NODE_PATH ?? '').split(delimiter).filter(Boolean),
  alias: { react: join(root, 'node_modules/react'), 'react-dom': join(root, 'node_modules/react-dom') },
  plugins: [{ name: 'fixture', setup(b) {
    b.onLoad({ filter: /\/src\/client\.tsx$/ }, async args => ({ loader: 'tsx', contents: (await readFile(args.path, 'utf8')).replace('function installStyles(', 'export function installStyles(') }))
    b.onLoad({ filter: /\.module\.css$/ }, async args => ({ loader: 'local-css', contents: await readFile(args.path, 'utf8') }))
  } }],
})
const js = bundle.outputFiles.find(f => f.path.endsWith('.js')).text
const css = bundle.outputFiles.find(f => f.path.endsWith('.css'))?.text ?? ''

test('FTP form uses the selected credential for draft tests, creation and edits', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'ssh-ftp-auth-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const store = await SshStore.open(join(tmp, 'state.json'), { allowPublicBind: false, defaultCommandTimeoutMs: 30000, maxOutputChars: 32000 })
  const records = new Map()
  const credentials = new SshCredentialVault({
    readRecord: async key => records.get(key),
    describeRecord: async key => ({ configured: records.has(key), writable: true }),
    modifyRecord: async (key, update) => records.set(key, await update(records.get(key))),
    deleteRecord: async key => records.delete(key),
  })
  const entries = ['first', 'second'].map(id => ({ id, name: id + ' credential', username: id + '-user', authType: 'password', createdAt: 1, updatedAt: 1 }))
  await store.update(state => { state.credentialEntries = entries })
  for (const entry of entries) await credentials.replaceEntry(entry.id, { password: entry.id + '-fixture-password' })
  const ftp = await createFtpServer()
  t.after(ftp.close)
  let handler
  registerSshApi({ register(route) { handler = route.handler; return () => {} } }, '/ssh-local/v1', {
    store, credentials, dialer: new NetworkDialer(store, credentials),
  })
  const server = createServer((req, res) => {
    if (req.url.startsWith('/ssh-local/v1/')) { void handler(req, res); return }
    if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(js); return }
    res.setHeader('Content-Type', 'text/html')
    res.end(`<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors = []
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  const authMode = page.getByLabel('登录方式')
  const source = page.getByLabel('凭据来源')
  const username = page.locator('input[autocomplete=username]')
  const password = page.locator('input[type=password]')
  const clickAndRead = async (name, method, suffix, status) => {
    const button = page.getByRole('button', { name, exact: true })
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith(suffix) && r.request().method() === method),
      button.click(),
    ])
    assert.equal(response.status(), status, await response.text())
    return response.request().postDataJSON()
  }
  const newProfile = async name => {
    await page.getByRole('button', { name: '新建', exact: true }).click()
    await page.getByLabel('连接名称', { exact: true }).fill(name)
    await page.getByLabel('服务器地址', { exact: true }).fill('127.0.0.1')
  }
  const assertReference = async id => {
    assert.equal(await source.inputValue(), id)
    assert.ok((await source.locator('option:checked').innerText()).includes(id + '-user'))
    assert.equal(await username.count(), 0)
    assert.equal(await password.count(), 0)
  }
  const assertReferenceBody = (body, id) => {
    assert.equal(body.profile.credentialId, id)
    assert.equal(Object.hasOwn(body.profile, 'username'), false)
    assert.equal(body.secrets?.password, undefined)
  }

  await newProfile('Anonymous fixture')
  await authMode.selectOption('anonymous')
  assert.equal(await username.count(), 0)
  const anonymous = await clickAndRead('保存连接', 'POST', '/ftp-profiles', 201)
  assert.equal(anonymous.profile.username, 'anonymous')
  const anonymousProfile = store.ftpProfiles()[0]
  assert.equal(anonymousProfile.username, 'anonymous')
  assert.equal(anonymousProfile.authMode, 'anonymous')
  assert.deepEqual(await credentials.readFtp(anonymousProfile.id), {})
  await page.locator('.dsh-ssh-ftp-profile-main').filter({ hasText: 'Anonymous fixture' }).click()
  assert.equal(await authMode.inputValue(), 'anonymous')
  assert.equal(await username.count(), 0)
  await clickAndRead('保存连接', 'PUT', '/ftp-profiles/' + anonymousProfile.id, 200)

  await newProfile('Vault fixture')
  await page.getByRole('radio', { name: /^FTP\s/ }).click()
  await page.getByLabel('端口', { exact: true }).fill(String(ftp.port))
  await source.selectOption('first')
  await assertReference('first')
  assertReferenceBody(await clickAndRead('测试连接', 'POST', '/ftp-profiles/test-draft', 200), 'first')
  assert.ok(ftp.commands.includes('USER first-user'))
  assert.ok(ftp.commands.includes('PASS first-fixture-password'))

  await source.selectOption('')
  assert.equal(await username.evaluate(input => input.validity.valueMissing), true)
  assert.equal(await password.evaluate(input => input.validity.valueMissing), true)
  await username.fill('standalone-user')
  await password.fill('standalone-fixture-password')
  await source.selectOption('second')
  await assertReference('second')
  await authMode.selectOption('anonymous')
  assert.equal(await source.count(), 0)
  assert.equal(await username.count(), 0)
  assert.equal(await password.count(), 0)
  const anonymousTest = await clickAndRead('测试连接', 'POST', '/ftp-profiles/test-draft', 200)
  assert.equal(anonymousTest.profile.credentialId, undefined)
  assert.equal(anonymousTest.secrets?.password, undefined)
  assert.ok(ftp.commands.includes('USER anonymous'))
  await authMode.selectOption('password')
  await assertReference('second')
  assertReferenceBody(await clickAndRead('测试连接', 'POST', '/ftp-profiles/test-draft', 200), 'second')
  assert.ok(ftp.commands.includes('USER second-user'))
  assert.ok(ftp.commands.includes('PASS second-fixture-password'))
  assertReferenceBody(await clickAndRead('保存连接', 'POST', '/ftp-profiles', 201), 'second')
  const saved = store.ftpProfiles().find(item => item.name === 'Vault fixture')
  assert.equal(saved.username, 'second-user')
  assert.deepEqual(await credentials.readFtp(saved.id), {})

  const reopen = user => page.locator('.dsh-ssh-ftp-profile-main').filter({ hasText: 'Vault fixture' }).filter({ hasText: user + '@' }).click()
  await reopen('second-user')
  await assertReference('second')
  await source.selectOption('first')
  assertReferenceBody(await clickAndRead('保存连接', 'PUT', '/ftp-profiles/' + saved.id, 200), 'first')
  assert.equal(store.ftpProfile(saved.id).username, 'first-user')

  await reopen('first-user')
  await assertReference('first')
  await source.selectOption('')
  await username.fill('standalone-user')
  await password.fill('standalone-fixture-password')
  const local = await clickAndRead('保存连接', 'PUT', '/ftp-profiles/' + saved.id, 200)
  assert.equal(local.profile.credentialId, undefined)
  assert.equal(local.profile.username, 'standalone-user')
  assert.equal((await credentials.readFtp(saved.id)).password, 'standalone-fixture-password')
  assert.deepEqual(errors, [])
})
