import assert from 'node:assert/strict'
import test from 'node:test'
import { FTPError } from 'basic-ftp'
import { EndpointSessionManager } from '../lib/endpoint-session-manager.js'
import { RemoteFileSystems } from '../lib/remote-file-systems.js'

test('keeps an in-flight pane session alive while switching the pane to another endpoint', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const closed = []
  const files = new RemoteFileSystems([
    adapter('sftp', ['first', 'second'], id => ({
      endpoint: endpoint('sftp', id),
      async list(path) { if (id === 'first') await gate; return { path, parent: null, entries: [] } },
      close() { closed.push(id) },
    })),
  ])
  const manager = new EndpointSessionManager(files, 60_000)
  const first = manager.run('pane', 'sftp:first', session => session.list('/'))
  await Promise.resolve()
  const second = manager.run('pane', 'sftp:second', session => session.list('/'))
  await second
  assert.deepEqual(closed, [])
  release()
  await first
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, ['first'])
  manager.closeAll()
  assert.deepEqual(closed, ['first', 'second'])
})

test('does not idle-reap a pane session while an operation is active', async () => {
  let closed = false
  const files = new RemoteFileSystems([
    adapter('ftp', ['slow'], id => ({
      endpoint: endpoint('ftp', id),
      async list(path) { await new Promise(resolve => setTimeout(resolve, 35)); assert.equal(closed, false); return { path, parent: null, entries: [] } },
      close() { closed = true },
    })),
  ])
  const manager = new EndpointSessionManager(files, 5)
  await manager.run('pane', 'ftp:slow', session => session.list('/'))
  assert.equal(closed, false)
  manager.closeAll()
  assert.equal(closed, true)
})

test('disposing the plugin closes a chat file session that is still connecting', async () => {
  const opening = Promise.withResolvers()
  const connected = Promise.withResolvers()
  let closed = false
  const manager = new EndpointSessionManager({ async connect() {
    opening.resolve()
    await connected.promise
    return { close() { closed = true } }
  } })
  const pending = manager.runActivity('chat', 'sftp:first', 'v1', () => assert.fail('disposed browser must not run'))
  await opening.promise
  manager.closeAll()
  connected.resolve()
  await assert.rejects(pending, error => error.status === 503)
  assert.equal(closed, true)
})

test('a cancelled queued read exits immediately without closing or overtaking the active read', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let connections = 0, closes = 0
  const manager = new EndpointSessionManager({ async connect() {
    connections++
    return { close() { closes++ } }
  } })
  t.after(() => { release.resolve(); manager.closeAll() })
  const first = manager.run('pane', 'ftp:first', async () => {
    started.resolve()
    await release.promise
  })
  await started.promise
  const controller = new AbortController()
  let cancelledRan = false, nextRan = false
  const cancelled = manager.run('pane', 'ftp:first', async () => { cancelledRan = true }, controller.signal)
  const next = manager.run('pane', 'ftp:first', async () => { nextRan = true })
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(nextRan, false)
  assert.equal(closes, 0)
  release.resolve()
  await Promise.all([first, next])
  assert.equal(cancelledRan, false)
  assert.equal(nextRan, true)
  assert.equal(connections, 1)
  assert.equal(closes, 0)
})

function chatBrowser(t) {
  const sockets = []
  const manager = new EndpointSessionManager({ async connect() {
    const socket = { closed: false, isClosed() { return this.closed }, close() { this.closed = true } }
    sockets.push(socket)
    return socket
  } })
  t.after(() => manager.closeAll())
  const run = (read, authorizeRetry, signal) => manager.runActivity('chat', 'ftp:host', 'v1', read, signal, authorizeRetry)
  return { run, sockets }
}

test('a fresh connection failing a directory read is never replayed, including after a reconnect', async t => {
  const { run, sockets } = chatBrowser(t)
  const timeout = new Error('Timeout (control socket)')
  let retries = 0
  const fail = async socket => { socket.closed = true; throw timeout }
  await assert.rejects(run(fail, () => { retries++ }), timeout)
  assert.equal(sockets.length, 1)
  assert.equal(retries, 0)
  await run(async () => {})
  await assert.rejects(run(fail, () => { retries++ }), timeout)
  assert.equal(sockets.length, 3)
  assert.equal(retries, 1)
})

test('directory recovery rechecks access before opening another connection', async t => {
  const { run, sockets } = chatBrowser(t)
  await run(async () => {})
  const revoked = Object.assign(new Error('access changed'), { status: 403 })
  await assert.rejects(run(async socket => {
    socket.closed = true
    throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
  }, () => { throw revoked }), revoked)
  assert.equal(sockets.length, 1)
})

for (const error of [
  new FTPError({ code: 421, message: '421 Idle session expired' }),
  Object.assign(new Error('Passive data port refused connection'), { code: 'ECONNREFUSED' }),
]) test(`a reused FTP session reconnects on ${error.code} even while the control socket is open`, async t => {
  const { run, sockets } = chatBrowser(t)
  await run(async () => {})
  let rechecks = 0
  const result = await run(async socket => {
    if (socket === sockets[0]) throw error
    return 'directory'
  }, () => { rechecks++ })
  assert.equal(result, 'directory')
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0].closed, true)
  assert.equal(rechecks, 1)
})

test('cancelled requests, application errors, healthy transports and operations without retry opt-in are not replayed', async t => {
  const { run, sockets } = chatBrowser(t)
  const cannotRetry = () => assert.fail('unexpected directory retry')
  for (const [error, closed] of [
    [new FTPError({ code: 530, message: '530 Login required' }), true],
    [new FTPError({ code: 550, message: '550 Permission denied' }), true],
    [Object.assign(new Error('stale settings'), { status: 409 }), true],
    [new Error('directory listing could not be parsed'), true],
    [new Error('Timeout (control socket)'), false],
  ]) {
    await run(async () => {})
    const connections = sockets.length
    await assert.rejects(run(async socket => { socket.closed = closed; throw error }, cannotRetry), error)
    assert.equal(sockets.length, connections)
  }
  await run(async () => {})
  const timeout = new Error('Timeout (control socket)')
  const fail = async socket => { socket.closed = true; throw timeout }
  const connections = sockets.length
  await assert.rejects(run(fail), timeout)
  assert.equal(sockets.length, connections)
  await run(async () => {})
  const controller = new AbortController()
  await assert.rejects(run(async socket => {
    controller.abort()
    return fail(socket)
  }, cannotRetry, controller.signal), { name: 'AbortError' })
  assert.equal(sockets.length, connections + 1)
})

function adapter(kind, ids, create) {
  return {
    kind,
    endpoint: id => ids.includes(id) ? endpoint(kind, id) : undefined,
    endpoints: () => ids.map(id => endpoint(kind, id)),
    async connect(id) {
      const session = create(id)
      return {
        ...session,
        async stat() { throw Object.assign(new Error('not found'), { status: 404 }) },
        async download() {},
        async upload() {},
        async ensureDirectory() {},
      }
    },
  }
}

function endpoint(kind, id) {
  return { id: `${kind}:${id}`, kind, protocol: kind, name: id, address: id, initialPath: '/' }
}
