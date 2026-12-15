import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { registerSshApi } from '../lib/api.js'
import { openSftpFileSystemSession } from '../lib/sftp.js'
import { SessionFileDownloads } from '../lib/session-file-download.js'

async function fixture(t, short = false, concurrency) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-parallel-download-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 13); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
  let active = 0, peak = 0, closed = 0, serial = 0, ended = false, noDelay = false
  const pending = new Set()
  const sftp = {
    realpath(path, done) { done(null, path === '.' ? '/home/test' : path) },
    stat(_path, done) { done(null, { mode: 0o100600, size: bytes.length + (short ? 1 : 0), mtime: 1 }) },
    open(_path, flags, done) { assert.equal(flags, 'r'); done(null, Buffer.from('handle')) },
    close(_handle, done) { closed++; done() },
    createReadStream() { serial++; return Readable.from([bytes]) },
    read(_handle, target, offset, length, position, done) {
      peak = Math.max(peak, ++active)
      const finish = () => { pending.delete(finish); active--; if (ended) done(new Error('SFTP closed')); else { const n = Math.min(length, 17000, bytes.length - position); bytes.copy(target, offset, position, position + n); done(null, n) } }
      pending.add(finish); setImmediate(() => { if (pending.has(finish)) finish() })
    },
    end() { ended = true; for (const finish of [...pending]) finish() },
  }
  const endpoint = { id: 'sftp:h', kind: 'sftp', protocol: 'sftp', name: 'test', address: 'test', initialPath: '~' }
  const client = { sftp: done => done(null, sftp), setNoDelay(enabled) { noDelay = enabled } }
  const connector = { async connect() { return { client, close() {} } } }
  const files = { connect: (_id, signal) => openSftpFileSystemSession(connector, 'h', endpoint, signal) }
  const downloads = new SessionFileDownloads(files, concurrency === undefined ? undefined : () => concurrency); t.after(() => downloads.close())
  const request = { endpointId: 'sftp:h', remotePath: '/large.bin', sessionDirectory: root }
  return { downloads, request, bytes, root, connector, files, peak: () => peak, closed: () => closed, serial: () => serial, noDelay: () => noDelay }
}
test('AI session downloads honor every configured read window and preserve binary order with short read callbacks', async t => {
  for (const concurrency of [undefined, 1, 2, 4, 8, 16]) await t.test(`concurrency=${concurrency ?? 'default'}`, async t => {
    const f = await fixture(t, false, concurrency)
    const result = await f.downloads.download(f.request, new AbortController().signal, () => {})
    const saved = await readFile(result.localPath)
    assert.equal(f.noDelay(), true)
    assert.equal(f.peak(), concurrency === 1 ? 0 : concurrency ?? 4); assert.equal(f.serial(), concurrency === 1 ? 1 : 0)
    assert.equal(f.closed(), concurrency === 1 ? 0 : 1)
    assert.equal(createHash('sha256').update(saved).digest('hex'), createHash('sha256').update(f.bytes).digest('hex'))
    assert.deepEqual(await readdir(f.root), ['large.bin'])
  })
})
test('browser SFTP downloads use the configured window for sidebar, host and file transfer views', async t => {
  for (const [path, concurrency] of [
    ['activity/download?sessionId=s&profileId=h&path=/large.bin', 2],
    ['profiles/h/sftp/download?path=/large.bin', 8],
    ['file-transfer/download?endpointId=sftp:h&path=/large.bin', 16],
    ['profiles/h/sftp/download?path=/large.bin', 1],
  ]) await t.test(`${path} with concurrency=${concurrency}`, async t => {
    const f = await fixture(t)
    let route
    registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh-local/v1', {
      connector: f.connector, files: f.files,
      store: {
        settings: () => ({ sftpDownloadConcurrency: concurrency }),
        profile: () => ({ id: 'h' }),
        injection: () => ({ profileIds: ['h'] }),
      },
    })
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/ssh-local/v1/${path}`)
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes)
    assert.equal(f.noDelay(), true)
    assert.equal(f.peak(), concurrency === 1 ? 0 : concurrency)
    assert.equal(f.serial(), concurrency === 1 ? 1 : 0)
    assert.equal(f.closed(), concurrency === 1 ? 0 : 1)
  })
})
test('an incomplete parallel download never commits a partial destination and closes the SFTP handle', async t => {
  const f = await fixture(t, true)
  await assert.rejects(f.downloads.download(f.request, new AbortController().signal, () => {}), /incomplete/)
  assert.equal(f.closed(), 1); assert.deepEqual(await readdir(f.root), [])
})
