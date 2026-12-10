import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { EndpointSessionManager } from '../lib/endpoint-session-manager.js'
import { RemoteFileSystems } from '../lib/remote-file-systems.js'
import { SftpFileSystemAdapter } from '../lib/sftp-adapter.js'
import { SshStore } from '../lib/store.js'
import { newSessionAccess } from '../lib/session-defaults.js'
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { explorerInputPath } from '../lib/explorer-path.js'
import { statLocalWorkspacePath } from '../lib/local-workspace.js'
import { registerSshApi } from '../lib/api.js'

test('path input preserves spaces and symlink semantics while resolving relative paths', () => {
  assert.equal(explorerInputPath(' 报告 1.md ', '/project/docs'), '/project/docs/报告 1.md')
  assert.equal(explorerInputPath('../README', '/project/docs'), '/project/docs/../README')
  assert.equal(explorerInputPath('a', '/'), '/a')
  for (const path of ['/etc/config', '~/readme', '~', 'C:/docs/a.txt', '\\\\server\\docs']) assert.equal(explorerInputPath(path, '/project'), path)
  for (const path of ['', '  ', 'a\nb', 'a\0b', 'a'.repeat(4097)]) assert.throws(() => explorerInputPath(path, '/project'), /路径/)
})

test('local path inspection resolves files, directories and symlinks within the workspace only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ssh-inspect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, '说明.md'), '# hello')
  await writeFile(join(root, 'private.txt'), 'outside')
  await symlink(join(root, 'private.txt'), join(workspace, 'escape'))
  await symlink(join(workspace, '说明.md'), join(workspace, 'link'))
  assert.equal((await statLocalWorkspacePath(workspace, '.')).kind, 'directory')
  const entry = await statLocalWorkspacePath(workspace, 'link')
  assert.equal(entry.kind, 'file'); assert.equal(entry.name, '说明.md'); assert.equal(entry.size, 7)
  await assert.rejects(statLocalWorkspacePath(workspace, 'missing'), e => e.status === 404)
  await assert.rejects(statLocalWorkspacePath(workspace, 'escape'), e => e.status === 403)
  await assert.rejects(statLocalWorkspacePath(workspace, '../private.txt'), e => e.status === 403)
})

async function activityFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-activity-read-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await SshStore.open(join(root, 'store.json'), { allowPublicBind: false, defaultCommandTimeoutMs: 1000, maxOutputChars: 1024 })
  await store.update(state => {
    state.profiles = ['host', 'second'].map(id => ({ id, name: id, host: id + '.test', username: 'dev', port: 22, authType: 'agent', proxy: { type: 'none' }, tags: [], createdAt: 1, updatedAt: 1 }))
    state.injections = ['a', 'b'].map(id => ({ ...newSessionAccess(id, store.settings()), profileIds: ['host', 'second'], workingDirectories: { host: '/project-' + id } }))
  })
  const connections = [], requested = []
  const controls = { gate: undefined, credentials: 0 }
  const document = Buffer.from('# hello')
  const connector = { async connect(id) {
    const state = { id, host: store.profile(id).host, closed: false }
    const channel = Object.assign(new EventEmitter(), {
      readable: true,
      end() { this.readable = false },
      realpath(value, cb) { cb(null, value === '.' ? '/home/dev' : value === '/alias' ? '/real' : value) },
      async readdir(value, cb) {
        if (controls.gate) await controls.gate()
        cb(null, [{ filename: 'link', attrs: { mode: 0o120777, size: 4, mtime: 2 } }])
      },
      stat(value, cb) {
        requested.push(value)
        if (value.endsWith('/missing')) return cb(Object.assign(new Error('No such file'), { code: 2 }))
        cb(null, { mode: value.endsWith('.md') ? 0o100644 : 0o040755, size: document.length, mtime: 2 })
      },
      createReadStream() { return Readable.from([document]) },
    })
    connections.push({ state, channel })
    return { close() { state.closed = true }, client: { sftp(callback) { callback(null, channel) } } }
  } }
  const files = new RemoteFileSystems([new SftpFileSystemAdapter(store, connector)])
  const sessions = new EndpointSessionManager(files)
  t.after(() => sessions.closeAll())
  let route
  registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh', {
    store, connector, fileSessions: sessions, sessionCwd: () => undefined,
    credentials: { revision: () => controls.credentials }, aiTerminals: { activity: () => [] },
  })
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}/ssh`
  const get = (action, sessionId = 'a', profileId = 'host', path) => {
    const query = new URLSearchParams({ sessionId, profileId })
    if (path !== undefined) query.set('path', path)
    return fetch(base + '/activity/' + action + '?' + query)
  }
  return { base, store, sessions, connections, controls, requested, get }
}

test('SFTP activity reuses one channel per chat and host across directory, stat and preview reads', async t => {
  const { base, connections, requested, get, sessions } = await activityFixture(t)
  for (const [chat, host] of [['other', 'host'], ['a', 'other']]) assert.equal((await get('stat', chat, host, '~/a.md')).status, 403)
  assert.equal(connections.length, 0)
  const listing = await (await get('files')).json()
  assert.equal(listing.path, '/project-a')
  assert.equal(listing.entries[0].kind, 'symlink')
  assert.equal((await (await get('files', 'b')).json()).path, '/project-b')
  assert.equal((await (await get('files', 'a', 'second')).json()).path, '/home/dev')
  assert.equal((await (await get('files', 'a', 'host', '/alias')).json()).path, '/real')
  const entry = await (await get('stat', 'a', 'host', '~/a.md')).json()
  assert.equal(entry.path, '/home/dev/a.md'); assert.equal(entry.kind, 'file')
  assert.equal((await (await get('file', 'a', 'host', entry.path)).json()).text, '# hello')
  assert.equal(connections.length, 3)
  assert.equal(connections.filter(({ state }) => state.closed).length, 0)
  const dir = await (await fetch(base + '/profiles/host/sftp/stat?path=~/docs')).json()
  assert.equal(dir.kind, 'directory')
  assert.equal(connections.length, 4)
  assert.equal(connections[3].state.closed, true)
  assert.equal((await get('stat', 'a', 'host', '~/missing')).status, 404)
  assert.equal((await get('local-stat', 'unknown', 'host', '/etc/passwd')).status, 404)
  assert.deepEqual(requested, ['/home/dev/a.md', '/home/dev/a.md', '/home/dev/docs', '/home/dev/missing'])
  assert.equal(connections[0].state.closed, true)
  sessions.closeAll()
  assert.ok(connections.every(({ channel, state }) => state.closed && !channel.readable))
})

test('returning to an SFTP chat reconnects on EOF or connection changes and rechecks mounts', async t => {
  const { get, connections, controls, store } = await activityFixture(t)
  const version = async () => (await (await get('')).json()).browsingRevision
  const initialVersion = await version()
  assert.equal(typeof initialVersion, 'string')
  assert.equal((await get('files')).status, 200)
  connections[0].channel.readable = false
  assert.equal((await get('files')).status, 200)
  assert.equal(connections.length, 2)
  assert.equal(connections[0].state.closed, true)
  await store.update(state => { state.injections[0].workingDirectories.host = '/new-folder' })
  assert.equal(await version(), initialVersion)
  assert.equal((await (await get('files')).json()).path, '/new-folder')
  assert.equal(connections.length, 2)
  await store.update(state => { state.profiles[0].host = 'changed.test' })
  assert.notEqual(await version(), initialVersion)
  assert.equal((await get('files')).status, 200)
  assert.equal(connections[1].state.closed, true)
  assert.equal(connections[2].state.host, 'changed.test')
  const hostVersion = await version()
  controls.credentials++
  assert.notEqual(await version(), hostVersion)
  assert.equal((await get('files')).status, 200)
  assert.equal(connections.length, 4)
  assert.equal(connections[2].state.closed, true)
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  controls.gate = async () => { entered.resolve(); await resume.promise }
  const pending = get('files')
  await entered.promise
  await store.update(state => { state.injections[0].profileIds = [] })
  resume.resolve()
  assert.equal((await pending).status, 403)
  assert.equal((await get('files')).status, 403)
  assert.equal(connections.length, 4)
})

test('an idle SFTP channel error retires its connection and the next sidebar read reconnects', async t => {
  const { get, connections } = await activityFixture(t)
  assert.equal((await get('files')).status, 200)
  const { channel, state } = connections[0]
  channel.emit('error', new Error('channel ended'))
  assert.equal(state.closed, true)
  channel.emit('error', new Error('late channel error'))
  assert.equal((await get('files')).status, 200)
  assert.equal(connections.length, 2)
  assert.equal(connections[1].state.closed, false)
})
