import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionRemotes } from '../lib/session-remotes.js'

const ssh = [{ id: 'same', name: 'SSH', host: 'ssh.test', port: 22, username: 'user', credentialId: 'private', proxy: { type: 'none' } }]
const ftp = ['same', 'tls', 'hidden'].map(id => ({ id, name: id, host: id + '.test', port: 21, username: 'ftp', initialPath: '/files', protocol: id === 'tls' ? 'ftps-explicit' : 'ftp', credentialId: 'private' }))
const access = { profileIds: ['same', 'missing', 'same'], fileEndpointIds: ['ftp:same', 'ftp:tls', 'ftp:same', 'ftp:missing', 'sftp:hidden'], workingDirectories: { same: '/app' }, workingProjectIds: {}, mountedProjectIds: { same: ['project'] } }
test('session remotes combine granted SSH and FTP/FTPS connections without ID collisions', () => {
  const remotes = sessionRemotes(access, ssh, ftp, [{ id: 'project', profileId: 'same', name: 'App', path: '/app' }])
  assert.deepEqual(remotes.map(p => p.id), ['same', 'ftp:same', 'ftp:tls'])
  assert.deepEqual(remotes.map(p => p.protocol), ['sftp', 'ftp', 'ftps-explicit'])
  assert.equal(remotes[1].cwd, '/files'); assert.deepEqual(remotes[0].mountedDirectories, [{ id: 'project', name: 'App', path: '/app' }])
  assert.ok(remotes.every(p => !('credentialId' in p) && !('proxy' in p)))
  assert.deepEqual(sessionRemotes(null, ssh, ftp).map(p => p.id), [])
  assert.deepEqual(sessionRemotes({ ...access, profileIds: [], fileEndpointIds: [] }, ssh, ftp).map(p => p.id), [])
  assert.deepEqual(access.fileEndpointIds, ['ftp:same', 'ftp:tls', 'ftp:same', 'ftp:missing', 'sftp:hidden'])
})
