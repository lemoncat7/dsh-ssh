import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { registerSshApi } from '../lib/api.js'
import { FtpFileSystemAdapter } from '../lib/ftp-adapter.js'
import { NetworkDialer } from '../lib/network-dialer.js'
import { createFtpServer } from './fixtures/ftp-server.mjs'

async function fixture(t) {
  const state = { ftpProfiles: [] }
  const passwords = new Map()
  const entries = new Map()
  const store = {
    ftpProfiles: () => state.ftpProfiles,
    ftpProfile: id => state.ftpProfiles.find(p => p.id === id),
    credentialEntry: id => entries.get(id),
    update: async mutate => mutate(state),
  }
  const credentials = {
    readFtp: async id => passwords.get(id) ?? {},
    replaceFtp: async (id, value) => passwords.set(id, value),
    writeFtp: async (id, value) => passwords.set(id, value),
    deleteFtp: async id => passwords.delete(id),
    describeFtp: async id => ({ fields: passwords.get(id)?.password ? ['password'] : [] }),
    describeEntry: async () => ({ fields: ['password'] }),
    readEntry: async id => ({ password: id + '-password' }),
  }
  const dialer = new NetworkDialer(store, credentials)
  let route
  registerSshApi({ register(value) { route = value; return () => {} } }, '/ssh-local/v1', { store, credentials, dialer })
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (method, path, profile, secrets, profileId) => fetch(`http://127.0.0.1:${server.address().port}/ssh-local/v1/ftp-profiles${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-DSH-SSH-Request': '1' }, body: JSON.stringify({ profile, secrets, profileId }),
  })
  return { store, credentials, dialer, passwords, entries, request }
}

test('FTP API supports anonymous create and safe authentication transitions', async t => {
  const { passwords, request } = await fixture(t)
  const anonymous = { name: 'Public', host: 'localhost', protocol: 'ftp', authMode: 'anonymous' }
  const created = await request('POST', '', anonymous)
  assert.equal(created.status, 201)
  const profile = await created.json()
  assert.equal(profile.username, 'anonymous')
  assert.equal(passwords.size, 0)
  const path = `/${profile.id}`
  const privateProfile = { ...anonymous, authMode: 'password', username: 'tester' }
  assert.equal((await request('PUT', path, privateProfile)).status, 400)
  assert.equal((await request('PUT', path, privateProfile, { password: 'secret' })).status, 200)
  assert.equal(passwords.get(profile.id).password, 'secret')
  assert.equal((await request('PUT', path, anonymous, { password: 'must-not-store' })).status, 200)
  assert.equal(passwords.size, 0)
  assert.equal((await request('PUT', path, privateProfile)).status, 400)
  assert.equal((await request('POST', '', privateProfile)).status, 400)
})

test('FTP creation, editing, preview and saved connections use the selected vault account', async t => {
  const { store, credentials, dialer, passwords, entries, request } = await fixture(t)
  const ftp = await createFtpServer()
  t.after(() => ftp.close())
  entries.set('one', { id: 'one', name: 'First', authType: 'password', username: 'first-user' })
  entries.set('two', { id: 'two', name: 'Second', authType: 'password', username: 'second-user' })
  entries.set('key', { id: 'key', name: 'Key', authType: 'private-key', username: 'key-user' })
  const draft = { name: 'Files', protocol: 'ftp', host: '127.0.0.1', port: ftp.port, credentialId: 'one' }
  const created = await request('POST', '', draft)
  assert.equal(created.status, 201)
  const { id, username } = await created.json()
  assert.equal(username, 'first-user')
  assert.equal(store.ftpProfile(id).username, 'first-user')
  assert.equal((await request('POST', '', { ...draft, credentialId: 'missing' })).status, 404)
  assert.equal((await request('PUT', '/' + id, { ...draft, credentialId: 'key' })).status, 400)

  const edited = { ...draft, credentialId: 'two' }
  assert.equal((await request('PUT', '/' + id, edited)).status, 200)
  assert.equal(store.ftpProfile(id).username, 'second-user')
  assert.equal((await request('PUT', '/' + id, { ...edited, username: 'outdated' })).status, 200)
  assert.equal(store.ftpProfile(id).username, 'second-user')
  assert.equal(passwords.size, 0)
  entries.get('two').username = 'renamed-user'

  assert.equal((await request('POST', '/test-draft', edited, undefined, id)).status, 200)
  const adapter = new FtpFileSystemAdapter(store, credentials, dialer)
  const session = await adapter.connect(id)
  session.close()
  assert.deepEqual(ftp.commands.filter(command => /^(USER|PASS) /.test(command)), [
    'USER renamed-user', 'PASS two-password', 'USER renamed-user', 'PASS two-password',
  ])
})
