// Isolated real SSH/SFTP connection on loopback, with the production session downloader.
import assert from 'node:assert/strict'
import ssh2 from 'ssh2'
const { Server, Client } = ssh2
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionFileDownloads } from '../lib/session-file-download.js'
import { openSftpFileSystemSession } from '../lib/sftp.js'

const bytes = Buffer.alloc(16 * 1024 * 1024 + 173)
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
const sha256 = value => createHash('sha256').update(value).digest('hex')
const expected = sha256(bytes), root = await mkdtemp(join(tmpdir(), 'ssh-download-wire-'))
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
const peers = new Set(), handles = new Set(), errors = [], results = []
const attrs = { mode: 0o100600, size: bytes.length, uid: 1000, gid: 1000, atime: 1, mtime: 1 }
const server = new Server({ hostKeys: [privateKey] }, peer => {
  peer.setNoDelay(true)
  peers.add(peer); peer.once('close', () => peers.delete(peer)); peer.on('error', error => errors.push(error.message))
  peer.on('authentication', ctx => ctx.method === 'password' && ctx.username === 'fixture' && ctx.password === 'local-test' ? ctx.accept() : ctx.reject())
  peer.on('ready', () => peer.on('session', accept => accept().on('sftp', accept => {
    const stream = accept()
    stream.on('REALPATH', (id, path) => stream.name(id, [{ filename: path === '.' ? '/fixture' : path, longname: '', attrs }]))
    for (const event of ['STAT', 'LSTAT', 'FSTAT']) stream.on(event, id => stream.attrs(id, attrs))
    stream.on('OPEN', (id, path) => { assert.equal(path, '/fixture/source.bin'); const handle = Buffer.from('file'); handles.add(stream); stream.handle(id, handle) })
    stream.on('READ', (id, handle, offset, length) => {
      assert.equal(handle.toString(), 'file')
      if (offset >= bytes.length) stream.status(id, 1)
      else stream.data(id, bytes.subarray(offset, Math.min(offset + length, bytes.length)))
    })
    stream.on('CLOSE', id => { handles.delete(stream); stream.status(id, 0) })
  })))
})
let downloads, currentConcurrency = 4
const watchdog = setTimeout(() => { for (const peer of peers) peer.end(); throw new Error('SFTP wire verification timed out') }, 90000)
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const connector = { connect(_id, signal) { return new Promise((resolve, reject) => {
    const client = new Client()
    const abort = () => client.destroy(); signal?.addEventListener('abort', abort, { once: true })
    client.once('error', reject); client.once('ready', () => { client.setNoDelay(true); resolve({ client, close() { signal?.removeEventListener('abort', abort); client.end() } }) })
    client.connect({ host: '127.0.0.1', port: server.address().port, username: 'fixture', password: 'local-test', readyTimeout: 10000 })
  }) } }
  const endpoint = { id: 'sftp:fixture', kind: 'sftp', protocol: 'sftp', name: 'Fixture', address: 'loopback', initialPath: '/fixture' }
  downloads = new SessionFileDownloads({ connect: (_id, signal) => openSftpFileSystemSession(connector, 'fixture', endpoint, signal) }, () => currentConcurrency)
  for (const concurrency of [1, 4, 8, 16]) {
    currentConcurrency = concurrency
    const started = performance.now()
    const result = await downloads.download({ endpointId: endpoint.id, remotePath: '/fixture/source.bin', sessionDirectory: root, localPath: `download-${concurrency}.bin` }, new AbortController().signal, () => {})
    const saved = await readFile(result.localPath), hash = sha256(saved)
    assert.equal(hash, expected); assert.equal(result.bytes, bytes.length); assert.equal(handles.size, 0)
    results.push({ concurrency, bytes: saved.length, sha256: hash, seconds: Number(((performance.now() - started) / 1000).toFixed(3)) })
    console.log(`PASS: real SSH/SFTP download, concurrency=${concurrency}, ${saved.length} bytes, SHA256 matches`)
  }
  assert.equal((await readdir(root)).length, 4); assert.deepEqual(errors, [])
  console.log(JSON.stringify({ realSshSftp: true, loopbackOnly: true, results, stagingAndHandlesClean: true }))
} finally {
  clearTimeout(watchdog); downloads?.close(); for (const peer of peers) peer.end()
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true })
}
