import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { SshStore } from '../lib/store.js'
import { registerSshApi } from '../lib/api.js'
import { newSessionAccess } from '../lib/session-defaults.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-workspace-events-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return SshStore.open(join(root, 'state.json'), { allowPublicBind: false, defaultCommandTimeoutMs: 1000, maxOutputChars: 1000 })
}
test('workspace notifications follow committed updates and registry changes, but never failed writes', async t => {
  const store = await fixture(t), seen = []
  const stop = store.subscribeWorkspaceRevision(revision => seen.push({ revision, profiles: store.profiles() }))
  await assert.rejects(store.update(() => { throw new Error('invalid change') }), /invalid change/)
  assert.equal(seen.length, 0)
  await store.update(s => { s.settings.maxOutputChars = 2000 })
  assert.equal(seen.length, 1); assert.equal(seen[0].revision, store.workspaceRevision())
  store.markWorkspaceChanged(); assert.equal(seen.length, 2)
  stop(); store.markWorkspaceChanged(); assert.equal(seen.length, 2)
})
test('same-origin workspace API streams mount/unmount revisions before any mount exists and releases its listener', async t => {
  const store = await fixture(t)
  await store.update(s => s.profiles.push({ id: 'h', name: 'host', host: '127.0.0.1', port: 22, username: 'test', authType: 'agent', proxy: { type: 'none' }, tags: [], createdAt: 1, updatedAt: 1 }))
  let subscriptions = 0
  const subscribe = store.subscribeWorkspaceRevision.bind(store)
  store.subscribeWorkspaceRevision = listener => {
    subscriptions++
    const stop = subscribe(listener)
    return () => { subscriptions--; stop() }
  }
  let route
  registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh-local/v1', { store })
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const url = `http://127.0.0.1:${server.address().port}/ssh-local/v1/workspace-events`
  const bad = await fetch(url, { headers: { Origin: 'http://unrelated.example' } })
  assert.equal(bad.status, 403); assert.equal(subscriptions, 0)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const response = await fetch(url, { signal: controller.signal })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.getReader(), decoder = new TextDecoder()
  const read = async () => decoder.decode((await reader.read()).value)
  const ready = await read()
  assert.match(ready, /event: ready/); assert.ok(ready.includes(store.workspaceRevision()))
  assert.equal(subscriptions, 1)
  await store.update(s => { s.injections.push({ ...newSessionAccess('s', store.settings()), profileIds: ['h'] }) })
  const changed = await read()
  assert.match(changed, /event: workspace-changed/)
  const data = JSON.parse(changed.split('data: ')[1].trim())
  assert.deepEqual(data, { revision: store.workspaceRevision() })
  await store.update(s => { s.injections[0].profileIds = [] })
  const removed = await read()
  assert.ok(removed.includes(store.workspaceRevision()))
  assert.notEqual(JSON.parse(removed.split('data: ')[1].trim()).revision, data.revision)
  await reader.cancel()
  await new Promise(resolve => setImmediate(resolve))
  if (subscriptions) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(subscriptions, 0)
})
