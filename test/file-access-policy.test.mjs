import assert from 'node:assert/strict'
import test from 'node:test'
import { fileEndpointIds, canTransferFiles, requiresFileApproval } from '../lib/file-access-policy.js'
import { registerFileTransferTools } from '../lib/file-transfer-tools.js'
import { sshEntry } from '../lib/tool-entry.js'

test('ssh exposes directory creation only for transfer-capable sessions and rechecks each endpoint before writing', async t => {
  const access = { sessionId: 's', profileIds: [], fileEndpointIds: ['ftp:b'], filePermission: 'browse', requireFileApproval: true, requireCommandApproval: false }
  const store = { injection: () => access }
  const tools = new Map(), writes = []
  let gate, revoke = false, closed = 0
  const ctx = { on(event, hook) { if (event === 'tools/pre-execute') gate = hook; return () => {} } }
  const files = { async connect(id) {
    return {
      async list(path) { if (revoke) access.filePermission = 'browse'; return { path, entries: [] } },
      async createDirectory(path) { writes.push([id, path]) },
      close() { closed++ },
    }
  } }
  t.after(registerFileTransferTools(ctx, store, files, {}, tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) }))
  const entry = sshEntry(store, tools)
  const exec = { agent: { session: { id: 's' } }, signal: t.signal }
  const tool = 'file_directory_create'
  const args = endpointId => ({ action: 'call', tool, arguments: { endpointId, directory: '/work', name: '计划 1' } })
  const call = id => entry.execute(args(id), exec)
  const approval = id => gate({ ...exec, name: 'ssh', arguments: args(id) }, async () => ({ kind: 'allow' }))
  const visible = async () => JSON.parse(await entry.execute({ action: 'list' }, exec)).operations.some(item => item.name === tool)
  assert.equal(await visible(), false)
  await assert.rejects(call('ftp:b'), /permission mode/)
  access.profileIds.push('a')
  access.fileEndpointIds.push('sftp:a')
  assert.equal(await visible(), true)
  assert.deepEqual(JSON.parse(await entry.execute({ action: 'describe', tool }, exec)).parameters.required, ['endpointId', 'directory', 'name'])
  await assert.rejects(call('ftp:b'), /only permits/)
  await assert.rejects(call('ftp:hidden'), /not authorized/)
  assert.equal((await approval('sftp:a')).kind, 'allow')
  assert.deepEqual(JSON.parse(await call('sftp:a')), { endpointId: 'sftp:a', path: '/work/计划 1' })
  access.filePermission = 'transfer'
  assert.equal((await approval('ftp:b')).kind, 'ask')
  access.requireFileApproval = false
  access.requireCommandApproval = true
  assert.equal((await approval(' sftp:a ')).kind, 'ask')
  assert.equal((await approval('ftp:b')).kind, 'allow')
  await call('ftp:b')
  revoke = true
  await assert.rejects(call('ftp:b'), /only permits/)
  assert.equal(closed, 3)
  assert.deepEqual(writes, [['sftp:a', '/work/计划 1'], ['ftp:b', '/work/计划 1']])
})

test('mounted SFTP and standalone FTP keep distinct grants and approval policies', () => {
  const access = { profileIds: ['a'], fileEndpointIds: ['sftp:stale', 'ftp:b', 'ftp:b'], filePermission: 'browse', requireFileApproval: true, requireCommandApproval: false }
  assert.deepEqual(fileEndpointIds(access), ['sftp:a', 'ftp:b'])
  assert.equal(canTransferFiles(access, 'sftp:a'), true)
  assert.equal(canTransferFiles(access, 'sftp:stale'), false)
  assert.equal(canTransferFiles(access, 'ftp:b'), false)
  assert.equal(requiresFileApproval(access, 'sftp:a'), false)
  assert.equal(requiresFileApproval(access, 'ftp:b'), true)
  access.filePermission = 'transfer'
  assert.equal(canTransferFiles(access, 'ftp:b'), true)
  assert.equal(canTransferFiles(access, 'ftp:other'), false)
  access.profileIds = []
  assert.equal(canTransferFiles(access, 'sftp:a'), false)
  assert.deepEqual(fileEndpointIds(access), ['ftp:b'])
})

test('mixed transfers retain FTP approval and cannot transfer through browse-only FTP', async t => {
  const access = { sessionId: 's', profileIds: ['a'], fileEndpointIds: ['sftp:a', 'ftp:b'], filePermission: 'browse', requireFileApproval: true, requireCommandApproval: false }
  const tools = new Map(), hooks = new Map()
  const ctx = { tools: { register(tool) { tools.set(tool.name, tool); return () => {} } }, agents: { list: () => [] }, on(event, hook) { hooks.set(event, hook); return () => {} } }
  const dispose = registerFileTransferTools(ctx, { injection: () => access }, {}, { start: () => { throw new Error('must not start') } })
  t.after(dispose)
  const agent = { session: { id: 's' } }
  const gate = hooks.get('tools/pre-execute')
  assert.equal(await gate({ name: 'file_download_to_local', agent, arguments: { endpointId: 'sftp:a' } }, async () => 'allow'), 'allow')
  const args = { sourceEndpointId: 'sftp:a', destinationEndpointId: 'ftp:b', sourcePaths: ['/a'], destinationDirectory: '/' }
  assert.equal((await gate({ name: 'file_transfer_start', agent, arguments: args }, async () => 'allow')).kind, 'ask')
  await assert.rejects(tools.get('file_transfer_start').execute(args, { agent }), /only permits remote file browsing/)
  access.requireCommandApproval = true
  assert.equal((await gate({ name: 'file_download_to_local', agent, arguments: { endpointId: 'sftp:a' } }, async () => 'allow')).kind, 'ask')
})
