import assert from 'node:assert/strict'
import net from 'node:net'
import { createServer } from 'node:http'
import { Readable, Writable } from 'node:stream'
import { createFtpServer } from './fixtures/ftp-server.mjs'
import { FileTransferManager } from '../lib/file-transfer-manager.js'
import { NetworkDialer } from '../lib/network-dialer.js'
import test from 'node:test'
import { connectFtpProfile, FtpFileSystemAdapter } from '../lib/ftp-adapter.js'
import { normalizeFtpProfileDraft } from '../lib/domain.js'
import { connectSocket } from '../lib/proxy.js'
import { scanRemoteTree } from '../lib/remote-tree-scan.js'
import { formatFileTime } from '../lib/file-entry-time.js'
import { createRemoteDirectory } from '../lib/remote-entry-operations.js'

test('FTP creates one child using MKD at the resolved path, preserving cwd and reporting conflicts and denial', async t => {
  const server = await createFtpServer()
  t.after(server.close)
  const session = await connectFtpProfile({
    id: 'f', name: 'FTP', protocol: 'ftp', host: '127.0.0.1', port: server.port, username: 'test',
    proxy: { type: 'none' }, initialPath: '/', connectTimeoutMs: 3000,
  }, 'fixture', new NetworkDialer({}, {}))
  t.after(() => session.close())
  const create = name => createRemoteDirectory(session, { directory: '/shortcut', name }, t.signal, () => {})
  assert.deepEqual(await create('项目 1'), { path: '/docs/项目 1' })
  assert.equal(server.commands.at(-1), 'MKD /docs/项目 1')
  assert.ok((await session.list('/docs')).entries.some(e => e.name === '项目 1' && e.kind === 'directory'))
  assert.equal(server.commands.filter(c => c.startsWith('CWD ')).at(-1), 'CWD /')
  for (const name of ['项目 1', 'readme.md']) await assert.rejects(create(name), { status: 409, code: 'DIRECTORY_EXISTS' })
  await assert.rejects(create('locked'), { status: 403, code: 'DIRECTORY_PERMISSION_DENIED' })
  assert.deepEqual(server.commands.filter(c => c.startsWith('MKD ')), ['MKD /docs/项目 1', 'MKD /docs/locked'])
  assert.equal(session.isClosed(), false)
})

for (const protocol of ['ftp', 'ftps-implicit', 'ftps-explicit']) {
  test(`${protocol} bounds a silent greeting or TLS handshake and releases the control connection`, { timeout: 6000 }, async t => {
    let intercept = true
    const closed = Promise.withResolvers()
    const server = await createFtpServer({ interceptControl(socket) {
      if (!intercept) return false
      socket.once('close', closed.resolve)
      socket.on('error', () => {})
      socket.resume()
      if (protocol === 'ftps-explicit') {
        socket.write('220 Ready\r\n')
        socket.once('data', command => {
          assert.equal(command.toString().trim(), 'AUTH TLS')
          socket.write('234 Starting TLS\r\n')
        })
      }
      return true
    } })
    t.after(server.close)
    const profile = { ...listingProfile(server.port), protocol, connectTimeoutMs: 150 }
    await assert.rejects(connectFtpProfile(profile, 'secret', directDialer), /time(d\s*out|out)/i)
    await closed.promise
    if (protocol === 'ftp') {
      intercept = false
      const retry = await connectFtpProfile(listingProfile(server.port), 'secret', directDialer)
      t.after(() => retry.close())
      assert.equal((await retry.list('/docs')).entries[0].name, 'readme.md')
    }
  })
}

test('passive FTP data connections follow the current request when a control session is reused', { timeout: 6000 }, async t => {
  const server = await createFtpServer()
  t.after(server.close)
  const first = new AbortController(), browse = new AbortController(), cancelled = new AbortController()
  const enteringPassive = Promise.withResolvers()
  const signals = []
  const dialer = { async connect(host, port, route, timeout, signal) {
    signals.push(signal)
    if (signal === cancelled.signal) {
      enteringPassive.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return directDialer.connect(host, port, route, timeout, signal)
  } }
  const session = await connectFtpProfile(listingProfile(server.port), 'secret', dialer, first.signal)
  t.after(() => session.close())
  first.abort()
  assert.equal((await session.list('/docs', browse.signal)).entries[0].name, 'readme.md')
  assert.deepEqual(signals, [first.signal, browse.signal])
  const pending = session.list('/', cancelled.signal)
  await enteringPassive.promise
  cancelled.abort(new Error('Cancelled directory browse'))
  await assert.rejects(pending, /Cancelled directory browse/)
  assert.equal(session.isClosed(), true)
})

test('FTP uses the routed dialer for both control and passive data connections', async t => {
  const server = await createFtpServer()
  t.after(server.close)
  const calls = []
  const dialer = {
    async connect(host, port, route, timeout, signal) {
      calls.push({ host, port, route })
      return connectSocket(host, port, timeout, signal)
    },
  }
  const now = Date.now()
  const profile = {
    id: 'ftp-test', name: 'FTP Test', protocol: 'ftp', host: '127.0.0.1', port: server.port,
    username: 'tester', proxy: { type: 'none' }, initialPath: '/', connectTimeoutMs: 3000,
    createdAt: now, updatedAt: now,
  }
  const session = await connectFtpProfile(profile, 'secret', dialer)
  t.after(() => session.close())
  const directory = await session.list('/')
  assert.equal(directory.path, '/')
  assert.equal(directory.entries.find(entry => entry.name === 'hello.txt').modifiedAtText, 'Jan 01 2026')
  assert.equal(directory.entries.find(entry => entry.name === 'hello.txt').modifiedAt, 0, 'LIST dates are not guessed as UTC')
  assert.deepEqual(directory.entries.map(entry => [entry.name, entry.kind, entry.navigable ?? false, entry.size]), [['docs', 'directory', false, 0], ['hello.txt', 'file', false, 5], ['shortcut', 'symlink', false, 4]])
  assert.deepEqual((await session.list('/docs')).entries.map(entry => [entry.name, entry.kind, entry.size]), [['readme.md', 'file', 7]])
  assert.equal(calls.length, 3)
  assert.equal(calls[0].port, server.port)
  assert.notEqual(calls[1].port, server.port)
  assert.equal((await session.stat('/shortcut')).navigable, true)
  assert.equal((await session.list('/shortcut')).path, '/docs')
  await session.move('/hello.txt', '/docs/hello.txt')
  assert.deepEqual((await session.list('/')).entries.map(entry => [entry.name, entry.kind]), [['docs', 'directory'], ['shortcut', 'symlink']])
  assert.deepEqual((await session.list('/docs')).entries.map(entry => [entry.name, entry.kind]), [['hello.txt', 'file'], ['readme.md', 'file']])
  await session.remove('/docs/hello.txt', true)
})

test('large FTP listings have constant command count and resolve only the requested link', async t => {
  const rootListing = Array.from({ length: 3000 }, (_, i) => `-rw-r--r-- 1 test test 5 Jan 01 2026 file-${i}.txt\r\n`).join('')
    + Array.from({ length: 1000 }, (_, i) => `lrwxrwxrwx 1 test test 4 Jan 01 2026 shortcut-${i} -> docs\r\n`).join('')
    + 'lrwxrwxrwx 1 test test 4 Jan 01 2026 shortcut -> docs\r\n'
  const server = await createFtpServer({ rootListing })
  t.after(server.close)
  const session = await connectFtpProfile({
    id: 'large', name: 'Large', protocol: 'ftp', host: '127.0.0.1', port: server.port,
    username: 'tester', proxy: { type: 'none' }, initialPath: '/', connectTimeoutMs: 3000,
    createdAt: 0, updatedAt: 0,
  }, 'secret', { connect: (host, port, _route, timeout, signal) => connectSocket(host, port, timeout, signal) })
  t.after(() => session.close())
  server.commands.length = 0
  const directory = await session.list('/')
  assert.equal(directory.entries.length, 4001)
  assert.equal(directory.entries.find(entry => entry.name === 'shortcut').navigable, undefined)
  assert.equal(server.commands.filter(command => command.startsWith('LIST')).length, 1)
  assert.equal(server.commands.filter(command => command.startsWith('CWD')).length, 2)
  assert.ok(server.commands.length <= 8, server.commands.join('\n'))

  server.commands.length = 0
  assert.equal((await session.stat('/shortcut')).navigable, true)
  assert.deepEqual(server.commands.filter(command => command.startsWith('CWD /shortcut')), ['CWD /shortcut'])
  server.commands.length = 0
  assert.equal((await session.stat('/file-42.txt')).kind, 'file')
  assert.equal(server.commands.filter(command => command.startsWith('CWD /shortcut')).length, 0)
  assert.equal((await session.list('/shortcut')).path, '/docs')
  await assert.rejects(session.list('/file-42.txt'), /Not a directory/)
  assert.equal((await session.list('/docs')).path, '/docs', 'failed navigation restores control connection cwd')
  const tasks = await scanRemoteTree(session, ['/'], new AbortController().signal)
  assert.equal(tasks.length, 3001, 'recursive scans never follow links')
  const aborted = new AbortController()
  aborted.abort()
  server.commands.length = 0
  await assert.rejects(session.list('/', aborted.signal), /abort/i)
  assert.deepEqual(server.commands, [], 'already cancelled work must not issue FTP commands')
  assert.equal((await session.list('/docs')).path, '/docs')
})

test('anonymous FTP ignores private credentials and can browse directories', async t => {
  const server = await createFtpServer()
  t.after(server.close)
  const draft = normalizeFtpProfileDraft({ name: 'Public', protocol: 'ftp', host: '127.0.0.1', authMode: 'anonymous', credentialId: 'private' })
  assert.equal(draft.username, 'anonymous')
  assert.equal(draft.credentialId, undefined)
  const profile = { ...draft, id: 'public', port: server.port, createdAt: 0, updatedAt: 0 }
  const adapter = new FtpFileSystemAdapter({ ftpProfile: () => profile }, {
    readFtp() { throw new Error('must not read private password') },
  }, { connect: (host, port, _route, timeout, signal) => connectSocket(host, port, timeout, signal) })
  const session = await adapter.connect('public')
  t.after(() => session.close())
  assert.equal((await session.list('/docs')).entries[0].name, 'readme.md')
  assert.deepEqual(server.commands.filter(c => /^(USER|PASS) /.test(c)), ['USER anonymous', 'PASS anonymous@'])
})

test('FTP legacy authentication remains password-based and validates username', () => {
  const base = { name: 'Private', protocol: 'ftp', host: 'localhost' }
  assert.throws(() => normalizeFtpProfileDraft(base), /username/)
  assert.equal(normalizeFtpProfileDraft({ ...base, username: 'tester' }).authMode, 'password')
  assert.throws(() => normalizeFtpProfileDraft({ ...base, authMode: 'invalid' }), /authMode/)
})

test('factless and empty MLSD fall back once to LIST with complete file metadata', async t => {
  for (const mlsdListing of [' .\r\n ..\r\n docs\r\n', '']) {
    const server = await createFtpServer({ mlsdListing })
    t.after(server.close)
    const session = await connectFtpProfile({
      id: 'broken-mlsd', name: 'FTP', protocol: 'ftp', host: '127.0.0.1', port: server.port,
      username: 'tester', proxy: { type: 'none' }, initialPath: '/', connectTimeoutMs: 3000,
      createdAt: 0, updatedAt: 0,
    }, 'secret', { connect: (host, port, _route, timeout, signal) => connectSocket(host, port, timeout, signal) })
    t.after(() => session.close())
    const root = await session.list('/')
    assert.equal(root.entries.find(e => e.name === 'docs').kind, 'directory')
    const file = root.entries.find(e => e.name === 'hello.txt')
    assert.equal(file.kind, 'file')
    assert.equal(file.size, 5)
    assert.equal(file.modifiedAtText, 'Jan 01 2026')
    assert.equal((await session.list('/docs')).entries[0].name, 'readme.md')
    assert.equal((await session.stat('/hello.txt')).size, 5)
    assert.equal(server.commands.filter(c => c.startsWith('MLSD')).length, 1)
    assert.equal(server.commands.filter(c => c === 'LIST').length, 3)
  }
})

test('routed passive sockets retain listing data arriving before the control reply', async t => {
  const server = await createFtpServer({ earlyData: true })
  t.after(server.close)
  const session = await connectFtpProfile({
    id: 'early-data', name: 'FTP', protocol: 'ftp', host: '127.0.0.1', port: server.port,
    username: 'tester', proxy: { type: 'none' }, initialPath: '/', connectTimeoutMs: 3000,
    createdAt: 0, updatedAt: 0,
  }, 'secret', { async connect(host, port, _route, timeout, signal) {
    const socket = await connectSocket(host, port, timeout, signal)
    // Reproduce the flowing socket returned after HTTP/SOCKS proxy negotiation.
    if (port !== server.port) socket.resume()
    return socket
  } })
  t.after(() => session.close())
  for (let i = 0; i < 3; i++) {
    assert.equal((await session.list('/')).entries.find(e => e.name === 'hello.txt')?.size, 5)
    assert.equal((await session.stat('/docs')).kind, 'directory')
    assert.equal((await session.list('/docs')).entries[0]?.name, 'readme.md')
    assert.equal((await session.stat('/docs/readme.md')).size, 7)
  }
})

test('unparseable MLSD retries plain LIST and uses the directory-relative command for later lookups', async t => {
  const server = await createFtpServer({ mlsdListing: 'nonstandard reply\r\n' })
  t.after(server.close)
  const session = await openListingSession(server.port)
  t.after(() => session.close())
  assert.equal((await session.list('/docs')).entries[0].name, 'readme.md')
  assert.equal((await session.stat('/hello.txt')).size, 5)
  assert.deepEqual(server.commands.filter(c => /^(MLSD|LIST)/.test(c)), ['MLSD /docs', 'LIST', 'LIST'])
})

test('unadvertised MLSD works through an HTTP CONNECT proxy for control and each passive listing', async t => {
  const server = await createFtpServer({
    rootListing: 'unrecognized directory format\r\n',
    mlsdListing: 'type=cdir; .\r\ntype=file;size=12; notes 资料.txt\r\n',
    advertiseMlsd: false, earlyData: true,
  })
  t.after(server.close)
  const proxy = createServer(), sockets = new Set(), ports = []
  proxy.on('connect', (request, socket, head) => {
    const target = new URL('http://' + request.url)
    assert.equal(target.hostname, '127.0.0.1')
    ports.push(Number(target.port))
    const upstream = net.connect(Number(target.port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket).pipe(upstream)
    })
    sockets.add(upstream); sockets.add(socket)
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => proxy.close(resolve))
  })
  const dialer = new NetworkDialer({ proxyEntry: () => ({ id: 'test', proxyType: 'http', host: '127.0.0.1', port: proxy.address().port }) }, { readProxyEntry: async () => ({}) })
  const session = await openListingSession(server.port, dialer, { type: 'saved', proxyId: 'test' })
  t.after(() => session.close())
  assert.deepEqual((await session.list('/')).entries.map(e => [e.name, e.kind, e.size]), [['notes 资料.txt', 'file', 12]])
  assert.equal((await session.stat('/notes 资料.txt')).size, 12)
  assert.deepEqual(server.commands.filter(c => /^(MLSD|LIST)/.test(c)), ['LIST -a /', 'LIST', 'MLSD', 'MLSD'])
  assert.equal(ports[0], server.port)
  assert.equal(ports.length, 5)
})

test('EPLF, Unix extended attributes and DOS indentations retain complete names and metadata', async t => {
  const rootListing = [
    '+i123,m1700000000,/,\tarchive',
    '+i124,m1700000000,r,s17,\tmy report.txt',
    '-rw-r--r--. 1 tester tester 5 Jan 01 2026 file with spaces',
    '   12-05-25  05:03PM       <DIR>          DOS Folder',
  ].join('\r\n')
  const server = await createFtpServer({ rootListing })
  t.after(server.close)
  const session = await openListingSession(server.port)
  t.after(() => session.close())
  const { entries } = await session.list('/')
  assert.equal(entries.length, 4)
  assert.equal(entries.find(e => e.name === 'archive').kind, 'directory')
  assert.equal(entries.find(e => e.name === 'DOS Folder').kind, 'directory')
  const file = entries.find(e => e.name === 'my report.txt')
  assert.equal(file.kind, 'file')
  assert.equal(file.size, 17)
  assert.equal(file.modifiedAt, 1700000000000)
  assert.equal(entries.find(e => e.name === 'file with spaces').size, 5)
  assert.equal(formatFileTime(entries.find(e => e.name === 'file with spaces')).compact, 'Jan 01 2026')
  assert.equal(formatFileTime(entries.find(e => e.name === 'DOS Folder')).full, '12-05-25 05:03PM')
  assert.equal(server.commands.some(command => command.startsWith('MDTM')), false)
})

test('MLSD renders known modification times locally and leaves missing times blank', async t => {
  const mlsdListing = 'type=file;modify=20260930181500; file.txt\r\ntype=dir; folder\r\n'
  const server = await createFtpServer({ mlsdListing })
  t.after(server.close)
  const session = await openListingSession(server.port)
  t.after(() => session.close())
  const { entries } = await session.list('/')
  const file = entries.find(e => e.name === 'file.txt')
  const expected = new Date('2026-09-30T18:15:00Z')
  assert.equal(file.modifiedAt, expected.getTime())
  assert.equal(formatFileTime(file).full, expected.toLocaleString())
  assert.deepEqual(formatFileTime(entries.find(e => e.name === 'folder')), { compact: '—', full: '—' })
})

test('unusable timestamps fall back to server text without converting its timezone', () => {
  for (const modifiedAt of [0, NaN, Infinity, 1e20, null, undefined]) {
    assert.deepEqual(formatFileTime({ modifiedAt, modifiedAtText: '  Dec 11 14:35 ' }), { compact: 'Dec 11 14:35', full: 'Dec 11 14:35' })
    assert.equal(formatFileTime({ modifiedAt, modifiedAtText: ' ' }).compact, '—')
  }
})

test('partially recognized LIST and contradictory empty MLSD never become a false missing file', async t => {
  const rootListing = 'unrecognized listing for existing.txt\r\n-rw-r--r-- 1 test test 5 Jan 01 2026 ok.txt\r\n'
  const server = await createFtpServer({ rootListing, mlsdListing: '', advertiseMlsd: false })
  t.after(server.close)
  const session = await openListingSession(server.port)
  t.after(() => session.close())
  await assert.rejects(session.list('/'), /目录列表格式/)
  await assert.rejects(session.upload('/existing.txt', Readable.from(['content']), false), /目录列表格式/)
  await assert.rejects(session.remove('/existing.txt', true), /目录列表格式/)
  assert.equal(server.commands.some(c => /^(STOR|RMD|DELE) /.test(c)), false)
})

const directDialer = { connect: (host, port, _route, timeout, signal) => connectSocket(host, port, timeout, signal) }

test('FTP keeps an early 226 but still waits for the data channel to finish', { timeout: 6000 }, async t => {
  const server = await createFtpServer({ transfer(_verb, control, data) {
    control.write('150 Ready\r\n226 Complete\r\n')
    setTimeout(() => data.end('test'), 100)
  } })
  t.after(server.close)
  const session = await openListingSession(server.port)
  t.after(() => session.close())
  let received = ''
  await session.download('/file.bin', new Writable({ write(chunk, _encoding, done) { received += chunk; done() } }), t.signal)
  assert.equal(received, 'test')
  assert.equal(session.confirmationDeadline, undefined)
  assert.equal((await session.list('/docs')).entries[0].name, 'readme.md')
})

test('FTP does not extend the initial STOR timeout before data starts', { timeout: 6000 }, async t => {
  const server = await createFtpServer({ transfer() {} })
  t.after(server.close)
  const session = await connectFtpProfile({ ...listingProfile(server.port), connectTimeoutMs: 300 }, 'secret', directDialer)
  t.after(() => session.close())
  await assert.rejects(session.upload('/file.bin', Readable.from(['test']), true, t.signal), /Timeout \(control socket\)/)
  assert.equal(session.confirmationDeadline, undefined)
})

for (const outcome of ['timeout', 'rejected', 'cancelled', 'completed']) {
  test(`FTP remote copy after receiving the entire file: ${outcome}`, { timeout: 6000 }, async t => {
    const received = Promise.withResolvers()
    const server = await createFtpServer({ transfer(verb, control, data) {
      assert.equal(verb, 'STOR')
      if (outcome === 'timeout') t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
      control.write('150 Ready\r\n')
      let bytes = 0
      data.on('data', chunk => { bytes += chunk.length })
      data.once('end', () => received.resolve({ bytes, control }))
    } })
    t.after(server.close)
    const manager = new FileTransferManager({
      connect: (id, signal) => id === 'ftp:dest' ? connectFtpProfile(listingProfile(server.port), 'secret', directDialer, signal) : {
        endpoint: { kind: 'sftp' },
        async stat(path) { return { kind: 'file', name: 'file.bin', size: 4, path } },
        async download(_path, stream) { stream.end('data') },
        close() {},
      },
    })
    t.after(() => manager.closeAll())
    const finished = Promise.withResolvers()
    manager.subscribe(job => { if (job.completedAt) finished.resolve(job) })
    const { id } = manager.start('test', {
      sourceEndpointId: 'sftp:src', sourcePaths: ['/file.bin'], destinationEndpointId: 'ftp:dest', destinationDirectory: '/', conflictPolicy: 'fail',
    })
    const { bytes, control } = await received.promise
    assert.equal(bytes, 4)
    const pending = manager.get(id)
    assert.equal(pending.state, 'transferring')
    assert.equal(pending.finalizing, true)
    assert.equal(pending.completedFiles, 0)
    assert.ok(pending.confirmationRemainingMs > 0 && pending.confirmationRemainingMs <= 20_000)
    if (outcome === 'timeout') {
      t.mock.timers.tick(19_000)
      assert.equal(manager.list()[0].confirmationRemainingMs, 1000)
      t.mock.timers.tick(1000)
    } else if (outcome === 'cancelled') await manager.cancelAndWait(id)
    else control.write(outcome === 'rejected' ? '552 Quota exceeded\r\n' : '226 Saved\r\n')
    const result = await finished.promise
    assert.equal(result.state, ['timeout', 'rejected'].includes(outcome) ? 'failed' : outcome)
    assert.equal(result.completedFiles, outcome === 'completed' ? 1 : 0)
    assert.equal(result.errorCode, outcome === 'timeout' ? 'FTP_CONFIRMATION_TIMEOUT' : undefined)
    if (outcome === 'rejected') assert.match(result.error, /552/)
    assert.equal(manager.get(id).confirmationRemainingMs, undefined)
    assert.equal(result.finalizing, undefined)
    assert.equal(server.commands.filter(command => command.startsWith('STOR')).length, 1)
  })
}

for (const direction of ['STOR', 'RETR']) {
  test(`FTP ${direction} waits for a delayed final reply after all bytes arrive without retrying`, { timeout: 6000 }, async t => {
    const payload = Buffer.alloc(4 * 1024 * 1024, 35)
    let bytes = 0, progress = 0, confirmed = false
    const server = await createFtpServer({ transfer(verb, control, data) {
      assert.equal(verb, direction)
      control.write('150 Transfer starting\r\n')
      const reply = () => setTimeout(() => {
        confirmed = true
        if (!control.destroyed) control.write('226 Transfer complete\r\n')
      }, 600)
      if (verb === 'STOR') {
        data.on('data', chunk => { bytes += chunk.length })
        data.once('end', reply)
      } else data.end(payload, reply)
    } })
    t.after(server.close)
    const session = await connectFtpProfile({ ...listingProfile(server.port), connectTimeoutMs: 300 }, 'secret', directDialer)
    t.after(() => session.close())
    if (direction === 'STOR') {
      await session.upload('/large.bin', Readable.from([payload]), true, t.signal, { concurrency: 1, onProgress: n => { progress = n } })
      assert.equal(progress, payload.length)
    } else {
      await session.download('/large.bin', new Writable({ write(chunk, _encoding, done) { bytes += chunk.length; done() } }), t.signal)
    }
    assert.equal(bytes, payload.length)
    assert.equal(confirmed, true)
    assert.equal(server.commands.filter(command => command.startsWith(direction)).length, 1)
    assert.equal((await session.list('/docs')).entries[0].name, 'readme.md')
  })
}

function listingProfile(port, proxy = { type: 'none' }) {
  return {
    id: 'listing', name: 'Listing', protocol: 'ftp', host: '127.0.0.1', port,
    username: 'tester', proxy, initialPath: '/', connectTimeoutMs: 3000, createdAt: 0, updatedAt: 0,
  }
}

function openListingSession(port, dialer = directDialer, proxy = { type: 'none' }) {
  return connectFtpProfile(listingProfile(port, proxy), 'secret', dialer)
}
