import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { generateKeyPairSync } from 'node:crypto'
import ssh2 from 'ssh2'
import { openSftpFileSystemSession } from '../lib/sftp.js'
import { createRemoteDirectory, renameRemoteEntry } from '../lib/remote-entry-operations.js'

test('SFTP MKDIR creates a single child of the resolved home and reports write denial', { timeout: 10000 }, async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
  const writes = []
  const server = new ssh2.Server({ hostKeys: [privateKey] }, peer => {
    peer.setNoDelay(true)
    peer.on('authentication', auth => auth.accept())
    peer.on('ready', () => peer.on('session', accept => accept().on('sftp', open => {
      const sftp = open()
      let listed = false
      sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: p === '.' ? '/fixture' : p, longname: '', attrs: {} }]))
      sftp.on('OPENDIR', (id, path) => { listed = false; sftp.handle(id, Buffer.from(path)) })
      sftp.on('READDIR', id => {
        if (listed || !writes.length) return sftp.status(id, 1)
        listed = true
        sftp.name(id, [{ filename: '新目录', longname: '', attrs: { mode: 0o040755, size: 0, mtime: 1, atime: 1 } }])
      })
      sftp.on('CLOSE', id => sftp.status(id, 0))
      sftp.on('STAT', id => sftp.status(id, 2))
      sftp.on('RENAME', (id, from, to) => { writes.push([from, to]); sftp.status(id, 0) })
      sftp.on('MKDIR', (id, path) => { writes.push(path); sftp.status(id, path.endsWith('/locked') ? 3 : 0) })
    })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = new ssh2.Client()
  t.after(() => { client.end(); server.close() })
  client.connect({ host: '127.0.0.1', port: server.address().port, username: 'fixture', readyTimeout: 3000 })
  await once(client, 'ready')
  const connector = { async connect() { return { client, close: () => client.end() } } }
  const session = await openSftpFileSystemSession(connector, 'fixture', { id: 'sftp:fixture', kind: 'sftp' })
  t.after(() => session.close())
  const create = name => createRemoteDirectory(session, { directory: '~', name }, t.signal, () => {})
  assert.deepEqual(await create('新目录'), { path: '/fixture/新目录' })
  await assert.rejects(create('新目录'), { status: 409 })
  await assert.rejects(create('locked'), { status: 403, code: 'DIRECTORY_PERMISSION_DENIED' })
  assert.deepEqual(writes, ['/fixture/新目录', '/fixture/locked'])
  await renameRemoteEntry(session, { directory:'~', sourceName:'新目录', name:'修改 名称' }, t.signal, () => {})
  assert.deepEqual(writes.at(-1), ['/fixture/新目录', '/fixture/修改 名称'])
})

test('normalizes a missing SFTP leaf path as a standard not-found result', async t => {
  let channelClosed = false
  let connectionClosed = false
  const missing = Object.assign(new Error('No such file'), { code: 2 })
  const channel = {
    realpath(value, callback) { callback(undefined, value === '.' ? '/home/dev' : value) },
    stat(_value, callback) { callback(missing) },
    end() { channelClosed = true },
  }
  const connector = {
    async connect() {
      return {
        client: { sftp(callback) { callback(undefined, channel) } },
        close() { connectionClosed = true },
      }
    },
  }
  const endpoint = { id: 'sftp:test', kind: 'sftp', protocol: 'sftp', name: 'test', address: 'test', initialPath: '~' }
  const session = await openSftpFileSystemSession(connector, 'test', endpoint)
  t.after(() => session.close())

  await assert.rejects(() => session.stat('/home/dev/new-file.txt'), error => {
    assert.equal(error.status, 404)
    assert.equal(error.code, 'ENOENT')
    assert.match(error.message, /new-file\.txt/)
    return true
  })
  session.close()
  assert.equal(channelClosed, true)
  assert.equal(connectionClosed, true)
})

test('recursively removes SFTP directories without following symbolic links', async t => {
  const removed = []
  const entries = new Map([
    ['/home/dev/folder', 'directory'],
    ['/home/dev/folder/a.txt', 'file'],
    ['/home/dev/folder/nested', 'directory'],
    ['/home/dev/folder/nested/b.txt', 'file'],
    ['/home/dev/folder/link', 'symlink'],
  ])
  const channel = {
    realpath(value, callback) { callback(undefined, value === '.' ? '/home/dev' : value) },
    lstat(value, callback) {
      const kind = entries.get(value)
      if (kind === undefined) callback(Object.assign(new Error('No such file'), { code: 2 }))
      else callback(undefined, { mode: kind === 'directory' ? 0o040755 : kind === 'symlink' ? 0o120777 : 0o100644 })
    },
    readdir(value, callback) {
      const prefix = `${value}/`
      const children = [...entries.keys()].filter(candidate => candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes('/')).map(candidate => ({ filename: candidate.slice(prefix.length) }))
      callback(undefined, children)
    },
    unlink(value, callback) { removed.push(`unlink:${value}`); entries.delete(value); callback() },
    rmdir(value, callback) { removed.push(`rmdir:${value}`); entries.delete(value); callback() },
    end() {},
  }
  const connector = { async connect() { return { client: { sftp(callback) { callback(undefined, channel) } }, close() {} } } }
  const endpoint = { id: 'sftp:test', kind: 'sftp', protocol: 'sftp', name: 'test', address: 'test', initialPath: '~' }
  const session = await openSftpFileSystemSession(connector, 'test', endpoint)
  t.after(() => session.close())

  await session.remove('/home/dev/folder', true)
  assert.deepEqual(removed, [
    'unlink:/home/dev/folder/a.txt',
    'unlink:/home/dev/folder/nested/b.txt',
    'rmdir:/home/dev/folder/nested',
    'unlink:/home/dev/folder/link',
    'rmdir:/home/dev/folder',
  ])
  assert.equal(entries.size, 0)
})

test('moves SFTP entries with the native rename operation and refuses overwrite', async t => {
  const entries = new Set(['/home/dev/source.txt', '/home/dev/existing.txt'])
  const renamed = []
  const missing = Object.assign(new Error('No such file'), { code: 2 })
  const channel = {
    realpath(value, callback) { callback(undefined, value === '.' ? '/home/dev' : value) },
    stat(value, callback) { entries.has(value) ? callback(undefined, { mode: 0o100644, size: 1, mtime: 0 }) : callback(missing) },
    rename(source, destination, callback) { renamed.push([source, destination]); entries.delete(source); entries.add(destination); callback() },
    end() {},
  }
  const connector = { async connect() { return { client: { sftp(callback) { callback(undefined, channel) } }, close() {} } } }
  const endpoint = { id: 'sftp:test', kind: 'sftp', protocol: 'sftp', name: 'test', address: 'test', initialPath: '~' }
  const session = await openSftpFileSystemSession(connector, 'test', endpoint)
  t.after(() => session.close())

  await session.move('/home/dev/source.txt', '/home/dev/moved.txt')
  assert.deepEqual(renamed, [['/home/dev/source.txt', '/home/dev/moved.txt']])
  await assert.rejects(() => session.move('/home/dev/moved.txt', '/home/dev/existing.txt'), error => error.status === 409)
})
