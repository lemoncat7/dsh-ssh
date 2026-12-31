import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { SshStore } from '../lib/store.js'
import { newSessionAccess } from '../lib/session-defaults.js'
import { EndpointSessionManager } from '../lib/endpoint-session-manager.js'
import { registerSshApi } from '../lib/api.js'

async function fixture(t, { onConnect, onCreate, entries = [], onChecksum } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-activity-ftp-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await SshStore.open(join(root, 'state.json'), { allowPublicBind: false, defaultCommandTimeoutMs: 1000, maxOutputChars: 1000 })
  await store.update(s => {
    s.ftpProfiles = ['f', 'hidden'].map(id => ({ id, name: 'FTP ' + id, host: id + '.test', port: 21, username: 'test', protocol: 'ftp', initialPath: '/files', proxy: { type: 'none' }, connectTimeoutMs: 1000, createdAt: 1, updatedAt: 1 }))
    s.injections = [{ ...newSessionAccess('s', store.settings()), fileEndpointIds: ['ftp:f'], filePermission: 'browse' }]
  })
  let connects = 0, reads = 0, listGate
  const data = Buffer.from('# FTP document\n\n```mermaid\ngraph TD; A-->B\n```\n')
  const saved = new Map([['/doc.md', data], ['/files/doc.md', data], ['/image.png', data]])
  const endpoint = { id: 'ftp:f', kind: 'ftp', protocol: 'ftp', name: 'FTP f', initialPath: '/files', address: 'test@f.test:21' }
  const files = { async connect(_id, signal) { connects++; if (onConnect) await onConnect(signal); return {
    endpoint, close() {},
    async createDirectory(path, signal) { await onCreate?.(path, signal) },
    async list(_path, signal) { if (listGate) await listGate(signal); return { path: '/files', parent: '/', entries } },
    async stat(path) { return { path, name: path.split('/').at(-1), kind: ['/dir','/files'].includes(path) ? 'directory' : 'file', size: path === '/large.md' ? 2_000_000 : (saved.get(path) ?? data).length, modifiedAt: 1 } },
    async checksums(entry) { return onChecksum?.(entry) ?? {} },
    async download(path, target, signal) { reads++; await pipeline(Readable.from([saved.get(path) ?? data]), target, { signal }) },
    async upload(path, source) { const chunks = []; for await (const chunk of source) chunks.push(Buffer.from(chunk)); saved.set(path, Buffer.concat(chunks)) },
    async move(from, to) { if (saved.has(to)) throw Object.assign(new Error('Destination exists'), {status:409}); saved.set(to,saved.get(from)); saved.delete(from) },
    async remove(path) { saved.delete(path) },
  } } }
  const sessions = new EndpointSessionManager(files); t.after(() => sessions.closeAll())
  let route
  registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh-local/v1', { store, files, credentials: { revision: () => 0 }, fileSessions: sessions, aiTerminals: { activity: () => [] } })
  const server = createServer((req, res) => { void route.handler(req, res) }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}/ssh-local/v1`
  const get = (action, path = '/doc.md', extra = {}) => fetch(base + '/file-transfer/' + action + '?' + new URLSearchParams({ sessionId: 's', endpointId: 'ftp:f', paneId: 'ftp-pane', path, ...extra }))
  return { store, base, get, reads: () => reads, connects: () => connects, saved, setListGate: fn => { listGate = fn } }
}
function createFolder(f, name, options = {}) {
  const query = new URLSearchParams({ endpointId: 'ftp:f', paneId: 'folder-pane' })
  if (!options.workspace) query.set('sessionId', options.sessionId ?? 's')
  return fetch(f.base + '/file-transfer/directory?' + query, {
    method: 'POST', headers: options.headers ?? { 'X-DSH-SSH-Request': '1' },
    body: JSON.stringify({ directory: options.directory ?? '/files', name }),
  })
}

test('creating a folder requires mutation headers, a single safe name and permission for the requested session', async t => {
  const writes = []
  const f = await fixture(t, { onCreate: path => writes.push(path) })
  assert.equal((await createFolder(f, 'denied')).status, 403)
  await f.store.update(s => { s.injections[0].filePermission = 'transfer' })
  assert.equal((await createFolder(f, 'denied', { sessionId: 'missing' })).status, 403)
  assert.equal((await createFolder(f, 'denied', { headers: {} })).status, 403)
  for (const name of ['', ' ', '.', '..', 'a/b', 'a\\b', 'name\r\nmore', '\0', 'trailing ', 'x'.repeat(256)]) {
    assert.equal((await createFolder(f, name)).status, 400)
  }
  assert.equal((await createFolder(f, 'foo', { directory: '/files\r\n' })).status, 400)
  assert.equal(f.connects(), 0)
  const response = await createFolder(f, '资料 2026')
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { path: '/files/资料 2026' })
  assert.equal((await createFolder(f, 'workbench', { workspace: true })).status, 201)
  assert.deepEqual(writes, ['/files/资料 2026', '/files/workbench'])
})

test('rechecks FTP grants and connection configuration between listing and MKD', async t => {
  const writes = []
  const f = await fixture(t, { onCreate: path => writes.push(path) })
  await f.store.update(s => { s.injections[0].filePermission = 'transfer' })
  f.setListGate(() => f.store.update(s => { s.ftpProfiles[0].host = 'changed.test' }))
  assert.equal((await createFolder(f, 'changed')).status, 409)
  f.setListGate(() => f.store.update(s => { s.injections[0].filePermission = 'browse' }))
  assert.equal((await createFolder(f, 'revoked')).status, 403)
  assert.deepEqual(writes, [])
})

test('never replays a directory mutation after a lost FTP response on a reused session', async t => {
  let attempts = 0
  const f = await fixture(t, { onCreate: () => { attempts++; throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' }) } })
  await f.store.update(s => { s.injections[0].filePermission = 'transfer' })
  assert.equal((await f.get('directory', '/files')).status, 200)
  assert.equal((await createFolder(f, 'once')).status, 500)
  assert.equal(attempts, 1)
  assert.equal(f.connects(), 1)
  assert.equal((await f.get('directory', '/files')).status, 200)
  assert.equal(f.connects(), 2)
})

test('FTP-only activity includes only the current session granted file connections', async t => {
  const f = await fixture(t)
  await f.store.update(state => {
    state.credentialEntries.push({ id: 'library', name: 'Library', authType: 'password', username: 'vault-user', createdAt: 1, updatedAt: 1 })
    state.ftpProfiles[0].credentialId = 'library'
  })
  const r = await fetch(f.base + '/activity?sessionId=s')
  assert.equal(r.status, 200)
  const view = await r.json(); assert.equal(view.injection.sessionId, 's')
  assert.deepEqual(view.profiles.map(p => [p.id,p.kind,p.cwd,p.username]), [['ftp:f','ftp','/files','vault-user']])
  const empty = await (await fetch(f.base + '/activity?sessionId=unmounted')).json()
  assert.equal(empty.injection,null); assert.equal(empty.profiles.length,0)
  assert.equal(f.connects(),0)
})
test('FTP browsing, previews and downloads respect the current grant and transfer mode', async t => {
  const f = await fixture(t)
  assert.equal((await f.get('directory','/files')).status,200)
  const preview = await f.get('preview'); assert.equal(preview.status,200); assert.match((await preview.json()).text,/```mermaid/)
  const reads = f.reads(); assert.equal((await f.get('preview','/large.md')).status,200); assert.equal(f.reads(),reads)
  for (const extra of [{sessionId:'other'},{endpointId:'ftp:hidden'}]) assert.equal((await f.get('preview','/doc.md',extra)).status,403)
  for (const path of ['/doc.md','/dir']) assert.equal((await f.get('download',path,{inline:'1'})).status,403)
  assert.equal((await f.get('download')).status,403)
  const media = await f.get('download','/image.png',{inline:'1'}); assert.equal(media.status,200); assert.equal(media.headers.get('content-type'),'image/png'); await media.arrayBuffer()
  await f.store.update(s=>{s.injections[0].filePermission='transfer'})
  const download=await f.get('download'); assert.equal(download.status,200); await download.arrayBuffer()
  await f.store.update(s=>{s.injections[0].fileEndpointIds=[]}); assert.equal((await f.get('directory')).status,403)
})
test('authorized FTP uploads and downloads preserve content, prevent overwrite and clean staging files',async t=>{
  const f=await fixture(t), payload=Buffer.from('FTP 上传 ✓\n')
  const put=()=>fetch(f.base+'/file-transfer/upload?'+new URLSearchParams({sessionId:'s',endpointId:'ftp:f',directory:'/files',name:'new.txt'}),{method:'PUT',headers:{'X-DSH-SSH-Request':'1'},body:payload})
  assert.equal((await put()).status,403)
  await f.store.update(s=>{s.injections[0].filePermission='transfer'})
  const upload=await put();assert.equal(upload.status,201);assert.equal((await upload.json()).path,'/files/new.txt')
  assert.deepEqual(f.saved.get('/files/new.txt'),payload)
  const downloaded=await f.get('download','/files/new.txt');assert.equal(downloaded.status,200);assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),payload)
  assert.equal((await put()).status,409);assert.deepEqual(f.saved.get('/files/new.txt'),payload)
  assert.ok([...f.saved.keys()].every(key=>!key.includes('.dsh-upload-')))
})
test('revoking FTP access during a queued browser request prevents a late response',async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),gate=Promise.withResolvers()
  f.setListGate(async()=>{entered.resolve();await gate.promise})
  const pending=f.get('directory','/files');await entered.promise
  await f.store.update(s=>{s.injections[0].fileEndpointIds=[]});gate.resolve()
  assert.equal((await pending).status,403)
})
for (const [scope, phase] of [['workspace', 'connect'], ['activity', 'list']]) {
  test(`disconnecting the ${scope} directory request aborts the active ${phase} and allows another read`, { timeout: 5000 }, async t => {
    const started = Promise.withResolvers(), stopped = Promise.withResolvers()
    let block = true
    async function waitForAbort(signal) {
      if (!block) return
      assert.ok(signal instanceof AbortSignal)
      started.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      stopped.resolve()
      signal.throwIfAborted()
    }
    const f = await fixture(t, { onConnect: phase === 'connect' ? waitForAbort : undefined })
    if (phase === 'list') f.setListGate(waitForAbort)
    const query = new URLSearchParams({ endpointId: 'ftp:f', paneId: 'ftp-pane' })
    if (scope === 'activity') query.set('sessionId', 's')
    const url = f.base + '/file-transfer/directory?' + query
    const browser = new AbortController()
    const interrupted = assert.rejects(fetch(url, { signal: browser.signal }), { name: 'AbortError' })
    await started.promise
    browser.abort()
    await Promise.all([interrupted, stopped.promise])
    block = false
    assert.equal((await fetch(url)).status, 200)
    assert.equal((await fetch(url)).status, 200)
    assert.equal(f.connects(), 2)
  })
}
test('cross-origin pages cannot access FTP preview',async t=>{
  const f=await fixture(t)
  const result=await fetch(f.base+'/file-transfer/preview?'+new URLSearchParams({endpointId:'ftp:f',paneId:'other',path:'/doc.md'}),{headers:{Origin:'https://unrelated.test'}})
  assert.equal(result.status,403);assert.equal(f.connects(),0)
})

test('FTP metadata needs browse access, rejects stale files and never reads file contents', async t => {
  let calls = 0
  const f = await fixture(t, {onChecksum: () => { calls++; return {md5:'a'.repeat(32)} }})
  const query = { size:String(f.saved.get('/doc.md').length), modifiedAt:'1' }
  assert.equal((await f.get('checksums','/doc.md',{...query,endpointId:'ftp:hidden'})).status,403)
  assert.deepEqual(await (await f.get('checksums','/doc.md',{...query,modifiedAt:'2'})).json(),{})
  assert.deepEqual(await (await f.get('checksums','/doc.md',query)).json(),{md5:'a'.repeat(32)})
  assert.equal(calls,1)
  assert.equal(f.reads(),0)
})

test('remote rename is scoped to one directory and rechecks transfer permission before moving', async t => {
  const f = await fixture(t, {entries:['doc.md','taken'].map(name=>({name,path:'/files/'+name,kind:'file'}))})
  const rename = (name,sourceName='doc.md',header=true) => fetch(f.base+'/file-transfer/rename?sessionId=s&endpointId=ftp:f&paneId=folder-pane', {
    method:'POST',headers:header?{'X-DSH-SSH-Request':'1'}:{},body:JSON.stringify({directory:'/files',sourceName,name}),
  })
  assert.equal((await rename('new.md')).status,403)
  await f.store.update(s => { s.injections[0].filePermission = 'transfer' })
  assert.equal((await rename('new.md','doc.md',false)).status,403)
  for (const name of ['../out','.', '..','/a','a\\b','x\r\nDELE /doc.md','', ' a','a'.repeat(256)]) {
    assert.equal((await rename(name)).status,400)
    assert.equal((await rename('new.md',name)).status,400)
  }
  assert.equal((await rename('taken')).status,409)
  assert.equal((await rename('other','missing')).status,404)
  f.setListGate(() => f.store.update(s => { s.injections[0].filePermission = 'browse' }))
  assert.equal((await rename('new.md')).status,403)
  assert.ok(f.saved.has('/files/doc.md'))
  f.setListGate(undefined)
  await f.store.update(s => { s.injections[0].filePermission = 'transfer' })
  assert.deepEqual(await (await rename('新名称 1.md')).json(),{path:'/files/新名称 1.md'})
  assert.ok(f.saved.has('/files/新名称 1.md'))
  assert.equal(f.saved.has('/files/doc.md'),false)
  assert.equal(f.reads(),0)
})
