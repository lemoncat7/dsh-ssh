import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { registerSshApi } from '../lib/api.js'
import { EndpointSessionManager } from '../lib/endpoint-session-manager.js'
import { FtpFileSystemAdapter } from '../lib/ftp-adapter.js'
import { NetworkDialer } from '../lib/network-dialer.js'
import { RemoteFileSystems } from '../lib/remote-file-systems.js'
import { createFtpServer } from './fixtures/ftp-server.mjs'

const listing = generation => '-rw-r--r-- 1 tester tester 4 Jan 01 2026 ' + generation + '.txt\r\n'

async function directoryApi(t, port) {
  const profile = { id: 'saved', name: 'Saved FTP', protocol: 'ftp', authMode: 'anonymous', host: '127.0.0.1', port,
    initialPath: '/', connectTimeoutMs: 1000, proxy: { type: 'none' } }
  const access = { sessionId: 'chat', profileIds: [], fileEndpointIds: ['ftp:saved'], filePermission: 'browse' }
  const store = { ftpProfile: id => id === 'saved' ? profile : undefined, injection: id => id === 'chat' ? access : undefined, browsingRevision: () => 'same-config' }
  const credentials = { revision: () => 0 }
  const files = new RemoteFileSystems([new FtpFileSystemAdapter(store, credentials, new NetworkDialer(store, credentials))])
  const fileSessions = new EndpointSessionManager(files)
  let handler
  registerSshApi({ register(route) { handler = route.handler; return () => {} } }, '/ssh-local/v1', { files, fileSessions, store, credentials })
  const http = createServer((req, res) => { void handler(req, res) })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(async () => { fileSessions.closeAll(); http.closeAllConnections(); await new Promise(resolve => http.close(resolve)) })
  return async function read(surface) {
    const query = new URLSearchParams({ endpointId: 'ftp:saved', paneId: surface, path: '/' })
    if (surface === 'sidebar') query.set('sessionId', 'chat')
    const response = await fetch('http://127.0.0.1:' + http.address().port + '/ssh-local/v1/file-transfer/directory?' + query,
      { signal: AbortSignal.timeout(4000) })
    const result = await response.json()
    return { status: response.status, file: result.entries?.[0]?.name, error: result.error }
  }
}

async function expectGeneration(read, surface, generation) {
  const result = await read(surface)
  assert.equal(result.status, 200, String(result.error))
  assert.equal(result.file, generation + '.txt')
}

test('same-chat FTP refresh queued during a silent reconnect reads the restarted server at the same address', { timeout: 10_000 }, async t => {
  const old = await createFtpServer({ rootListing: listing('old') })
  t.after(old.close)
  const read = await directoryApi(t, old.port)
  await expectGeneration(read, 'sidebar', 'old')
  await old.close()
  assert.ok((await read('sidebar')).status >= 400, 'offline read must fail')

  const connected = Promise.withResolvers()
  const silent = await createFtpServer({ port: old.port, interceptControl(socket) {
    socket.resume()
    connected.resolve()
    return true // TCP accepts while the FTP welcome is unavailable.
  } })
  t.after(silent.close)
  const interrupted = read('sidebar')
  await connected.promise
  silent.stopAccepting()
  const restored = await createFtpServer({ port: old.port, rootListing: listing('restored') })
  t.after(restored.close)

  const [failure] = await Promise.all([interrupted,
    expectGeneration(read, 'transfer', 'restored'), expectGeneration(read, 'sidebar', 'restored')])
  assert.match(failure.error, /time(d\s*out|out)/i)
  assert.equal(restored.connections, 2, 'independent control connections for the transfer pane and the chat')
})

test('one sidebar refresh reconnects a silent old FTP control session to the new server on the same port', { timeout: 10_000 }, async t => {
  const old = await createFtpServer({ rootListing: listing('old') })
  t.after(old.close)
  const read = await directoryApi(t, old.port)
  await expectGeneration(read, 'sidebar', 'old')
  old.stopAccepting() // Keep its established socket alive, but it no longer answers commands.
  const restored = await createFtpServer({ port: old.port, rootListing: listing('restored') })
  t.after(restored.close)

  await expectGeneration(read, 'transfer', 'restored')
  assert.equal(restored.connections, 1)
  await expectGeneration(read, 'sidebar', 'restored')
  assert.equal(old.connections, 1)
  assert.equal(restored.connections, 2, 'the sidebar reconnected once within that HTTP request')
})
