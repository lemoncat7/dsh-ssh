import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { SshStore } from '../lib/store.js'
import { registerSshApi } from '../lib/api.js'
import { registerFileTransferTools } from '../lib/file-transfer-tools.js'
import { newSessionAccess } from '../lib/session-defaults.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-transfer-preferences-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const defaults = { allowPublicBind: false, defaultCommandTimeoutMs: 30000, maxOutputChars: 32000 }
  const filename = join(root, 'state.json'), store = await SshStore.open(filename, defaults)
  await store.update(s => {
    s.profiles = [{ id: 'h', name: 'Host', host: 'host.test', port: 22, username: 'test', authType: 'agent', proxy: { type: 'none' }, tags: [], createdAt: 1, updatedAt: 1 }]
    s.injections = [{ ...newSessionAccess('s', defaults), profileIds: ['h'], requireCommandApproval: false }]
  })
  let route
  registerSshApi({ register(v) { route = v; return () => {} } }, '/ssh-local/v1', { store })
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const url = `http://127.0.0.1:${server.address().port}/ssh-local/v1/`
  const put = (value, route = 'file-transfer/preferences', headers = { 'X-DSH-SSH-Request': '1' }) => fetch(url + route, { method: 'PUT', headers, body: JSON.stringify(value) })
  return { root, store, defaults, filename, url, put }
}

test('transfer preferences migrate existing browser values once, validate changes and persist through settings saves and restarts', async t => {
  const f = await fixture(t)
  assert.deepEqual(await (await fetch(f.url + 'file-transfer/preferences')).json(), { uploadConcurrency: 4, downloadConcurrency: 4 })
  assert.equal((await f.put({ downloadConcurrency: 8 }, undefined, {})).status, 403)
  assert.equal((await f.put({ downloadConcurrency: 8 }, undefined, { Origin: 'https://unrelated.test', 'X-DSH-SSH-Request': '1' })).status, 403)
  assert.deepEqual(await (await f.put({ onlyIfUnset: true, uploadConcurrency: 2, downloadConcurrency: 8 })).json(), { uploadConcurrency: 2, downloadConcurrency: 8 })
  assert.deepEqual(await (await f.put({ onlyIfUnset: true, uploadConcurrency: 16, downloadConcurrency: 1 })).json(), { uploadConcurrency: 2, downloadConcurrency: 8 })
  for (const value of [0, 3, 32, '8', null]) {
    assert.equal((await f.put({ downloadConcurrency: value, uploadConcurrency: 16 })).status, 400)
    assert.equal(f.store.settings().sftpUploadConcurrency, 2)
  }
  assert.equal((await f.put({ maxOutputChars: 32000, defaultCommandTimeoutMs: 30000 }, 'settings')).status, 200)
  const reopened = await SshStore.open(f.filename, f.defaults)
  assert.equal(reopened.settings().sftpDownloadConcurrency, 8); assert.equal(reopened.settings().sftpUploadConcurrency, 2)
})

test('already-registered AI upload and download tools use the next transfer configuration without restarting', async t => {
  const f = await fixture(t), calls = [], saved = new Map(), bytes = Buffer.alloc(128 * 1024, 7)
  const files = { async connect() { return {
    close() {},
    async stat(path) { return path === '/dest' ? { kind: 'directory', path } : { kind: 'file', path, name: 'remote.bin', size: saved.get(path)?.length ?? bytes.length } },
    async download(path, out, signal, options) { calls.push(['download', options.concurrency]); await pipeline(Readable.from([bytes]), out, { signal }) },
    async upload(path, source, overwrite, signal, options) { calls.push(['upload', options.concurrency]); const chunks = []; for await (const chunk of source) chunks.push(Buffer.from(chunk)); saved.set(path, Buffer.concat(chunks)) },
    async move(a, b) { saved.set(b, saved.get(a)); saved.delete(a) }, async remove(path) { saved.delete(path) },
  } } }
  const definitions = new Map()
  const stop = registerFileTransferTools({ on: () => () => {} }, f.store, files, {}, d => { definitions.set(d.name, d); return () => {} })
  t.after(stop)
  const exec = { agent: { session: { id: 's', header: { cwd: f.root } } }, signal: new AbortController().signal }
  await writeFile(join(f.root, 'upload.bin'), bytes)
  for (const concurrency of [4, 1, 2, 8, 16]) {
    if (concurrency !== 4) assert.equal((await f.put({ downloadConcurrency: concurrency, uploadConcurrency: concurrency })).status, 200)
    await definitions.get('file_download_to_local').execute({ endpointId: 'sftp:h', remotePath: '/remote.bin', localPath: `copy-${concurrency}.bin` }, exec)
    await definitions.get('file_upload_from_local').execute({ endpointId: 'sftp:h', localPath: 'upload.bin', remoteDirectory: '/dest', remoteName: `up-${concurrency}.bin` }, exec)
    assert.deepEqual(calls.slice(-2), [['download', concurrency], ['upload', concurrency]])
    assert.deepEqual(saved.get(`/dest/up-${concurrency}.bin`), bytes)
  }
})
