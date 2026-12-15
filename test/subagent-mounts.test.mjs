import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { SshStore } from '../lib/store.js'
import { registerSshTools } from '../lib/tools.js'
import { AiTerminalManager } from '../lib/terminal.js'
import { FileTransferManager } from '../lib/file-transfer-manager.js'
import { profileIdentity } from '../lib/chat-authorization.js'

const base = { host: '127.0.0.1', username: 'test', proxy: { type: 'none' }, tags: [], connectTimeoutMs: 5000, createdAt: 1, updatedAt: 1 }
const host = { ...base, id: 'dev', name: 'Dev', port: 22, authType: 'agent', terminalType: 'xterm', keepAliveIntervalMs: 0 }
const mounts = { profileIds: ['dev'], mountedProjectIds: { dev: ['app'] }, workingProjectIds: { dev: 'app' } }
const grant = {
  sessionId: 'main', ...mounts, permission: 'terminal', requireCommandApproval: false,
  workingDirectories: { dev: '/srv/app' }, fileEndpointIds: ['ftp:files'], filePermission: 'transfer', requireFileApproval: false, updatedAt: 1,
}
const request = { target: 'dev', task: '检查应用' }
const endpointPair = { sourceEndpointId: 'sftp:dev', destinationEndpointId: 'ftp:files', sourcePaths: ['/one'], destinationDirectory: '/two', conflictPolicy: 'fail' }

async function fixture(t, { project = false, config = grant } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ssh-child-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'state.json')
  const store = await SshStore.open(path, {
    defaultCommandTimeoutMs: 1000, maxOutputChars: 1024, defaultSessionPermission: 'exec', defaultRequireCommandApproval: false,
  }, id => project && id === 'main' ? 'workspace' : undefined)
  await store.update(state => {
    state.profiles.push(structuredClone(host), { ...host, id: 'second', name: 'Second' })
    state.ftpProfiles.push({ ...base, id: 'files', name: 'Files', protocol: 'ftp', port: 21, initialPath: '/' })
    state.remoteProjects.push({ id: 'app', name: 'App', path: '/srv/app', profileId: 'dev', createdAt: 1, updatedAt: 1 })
    if (project) state.workspaceMounts = [{ workspaceId: 'workspace', revision: 'a', ...structuredClone(mounts) }]
    else if (config) state.injections.push(structuredClone(config))
  })
  const hooks = new Map(), agents = new Map(), services = new Map(), prompts = new Map()
  let entry
  const ctx = {
    agents: { list: () => [], get: id => agents.get(id) },
    get: key => key === 'agents' ? ctx.agents : services.get(key),
    provide(key, value) { services.set(key, value); return () => services.delete(key) },
    on(key, fn) { const set = hooks.get(key) ?? new Set(); hooks.set(key, set); set.add(fn); return () => set.delete(fn) },
    tools: { register(def) { entry = def; return () => {} } },
  }
  const emit = async (key, ...args) => { for (const fn of hooks.get(key) ?? []) await fn(...args, async () => ({})) }
  const connector = {
    async connectTerminal() {
      const channel = new PassThrough()
      channel.stderr = new PassThrough()
      return { profile: host, client: Object.assign(new EventEmitter(), { shell(_options, done) { queueMicrotask(() => done(null, channel)) } }), close() {} }
    },
    async connect() {
      return { client: { exec(command, cb) {
        const channel = new PassThrough()
        channel.stderr = new PassThrough()
        channel.close = () => channel.destroy()
        cb(null, channel)
        queueMicrotask(() => {
          channel.write(command.includes('pwd -P') ? '/srv/other\n' : command)
          channel.emit('exit', 0)
          channel.destroy()
        })
      } }, close() {} }
    },
  }
  const terminals = new AiTerminalManager(connector, () => {}, (id, profile) => {
    const access = store.injection(id)
    return access?.permission === 'terminal' && access.profileIds.includes(profile)
  })
  const stop = store.subscribeWorkspaceRevision(() => void terminals.revokeUnauthorized())
  const files = { endpoint: id => ({ id }), connect: () => new Promise(() => {}) }
  const transfers = new FileTransferManager(files, 1)
  const dispose = registerSshTools(ctx, store, connector, {}, terminals, files, transfers)
  t.after(async () => { dispose(); stop(); await terminals.closeAll(); await transfers.closeAll() })
  const signal = new AbortController().signal
  const add = async (id, parent, events = []) => {
    const agent = {
      session: { id, header: { id, cwd: root, ...(parent && { parentSession: parent, origin: 'subagent' }) }, snapshotEvents: () => events },
      ctx: { on(key, listener) { if (key === 'system-prompt/assemble') prompts.set(id, listener); return () => { if (prompts.get(id) === listener) prompts.delete(id) } } },
    }
    agents.set(id, agent)
    await emit('agent/created', { agent })
    return agent
  }
  const start = async (id = 'child', overrides = {}) => {
    const info = { id, parentSessionId: 'main', provider: 'spawn', local: true, runId: 'run', ...overrides }
    const agent = agents.get(id) ?? await add(id, info.parentSessionId)
    if (info.provider === 'fork') agent.session.header.isSeeded = true
    await emit('subagent/start', info)
    await emit('agent/pre-step', { agent, turn: 1, signal })
    const assembly = { contexts: [], tools: [{ name: 'ssh' }] }
    await prompts.get(id)(assembly, {}, async () => assembly)
    return assembly.contexts.at(-1).text
  }
  const invoke = async (id, args) => JSON.parse(await entry.execute(args, { agent: agents.get(id), signal }))
  const call = (id, tool, args = {}) => invoke(id, { action: 'call', tool, arguments: args })
  const list = async id => (await invoke(id, { action: 'list' })).operations.map(item => item.name)
  const gate = (tool, args) => {
    const chain = [...hooks.get('tools/pre-execute')]
    const exec = { name: 'ssh', agent: agents.get('child'), signal, arguments: { action: 'call', tool, arguments: args } }
    const next = i => chain[i] ? chain[i](exec, () => next(i + 1)) : { kind: 'allow' }
    return next(0)
  }
  await add('main')
  return { store, path, emit, add, start, call, list, gate, agents, terminals, transfers, signal, connector, dispose }
}

for (const provider of ['spawn', 'fork']) test(provider + ' borrows the actual terminal, SFTP and FTP grants, with isolated terminal IDs', async t => {
  const f = await fixture(t)
  const saved = await readFile(f.path)
  assert.match(await f.start('child', { provider }), /terminal control/)
  const names = await f.list('child')
  assert.ok(names.includes('ssh_terminal_open') && names.includes('file_upload_from_local'))
  assert.ok(!names.includes('ssh_exec') && !names.includes('ssh_forward_start'))
  const child = await f.call('child', 'ssh_list')
  assert.equal(child.sessionId, 'child')
  assert.deepEqual(child.profiles, (await f.call('main', 'ssh_list')).profiles)
  assert.deepEqual((await f.call('child', 'file_endpoint_list')).endpoints.map(e => e.id), ['sftp:dev', 'ftp:files'])
  assert.equal((await f.call('child', 'ssh_request_temporary_access', request)).tool, 'ssh_terminal_open')
  await assert.rejects(f.call('child', 'ssh_temporary_exec', { profileId: 'dev', command: 'pwd' }), /ssh_terminal_open/)
  const main = await f.call('main', 'ssh_terminal_open', { profileId: 'dev' })
  const borrowed = await f.call('child', 'ssh_terminal_open', { profileId: 'dev' })
  assert.notEqual(main.terminalId, borrowed.terminalId)
  assert.equal(borrowed.cwd, '/srv/app')
  await assert.rejects(f.call('child', 'ssh_terminal_read', { terminalId: main.terminalId }), /not found/)
  await f.emit('subagent/end', { id: 'child', runId: 'run' })
  assert.equal(f.store.injection('child'), undefined)
  assert.throws(() => f.terminals.get('child', borrowed.terminalId), /not found/)
  assert.equal(f.terminals.activity('main').length, 1)
  assert.deepEqual(await readFile(f.path), saved)
})

test('project mounts resolve through the parent, working directories are private and revocation is final', async t => {
  const f = await fixture(t, { project: true })
  const before = await readFile(f.path)
  assert.match(await f.start(), /one-shot commands/)
  const list = async () => (await f.call('child', 'ssh_list')).profiles[0]
  assert.equal((await list()).mountedDirectories[0].path, '/srv/app')
  const cmd = await f.call('child', 'ssh_exec', { profileId: 'dev', command: 'pwd' })
  assert.equal(cmd.cwd, '/srv/app')
  assert.match(cmd.stdout, /srv\/app/)
  await f.call('child', 'ssh_set_cwd', { profileId: 'dev', cwd: '/srv/other' })
  assert.equal((await list()).cwd, '/srv/other')
  assert.equal(f.store.injection('main').workingDirectories.dev, '/srv/app')
  assert.deepEqual(await readFile(f.path), before)
  await f.store.update(s => { s.workspaceMounts[0].profileIds = ['second'] })
  assert.equal(f.store.injection('child'), undefined)
  await f.store.update(s => { s.workspaceMounts[0].profileIds.push('dev') })
  assert.equal(f.store.injection('child'), undefined)
  await assert.rejects(f.call('child', 'ssh_exec', { profileId: 'dev', command: 'pwd' }), /permission mode/)
})

test('new parent grants never expand the running child, changing one host leaves independent FTP usable', async t => {
  const f = await fixture(t, { config: { ...grant, filePermission: 'browse' } })
  await f.start()
  await f.store.update(s => {
    s.injections[0].profileIds.push('second')
    s.injections[0].filePermission = 'transfer'
  })
  assert.deepEqual(f.store.injection('child').profileIds, ['dev'])
  await assert.rejects(f.call('child', 'file_transfer_start', endpointPair), /only permits/)
  await f.store.update(s => { s.profiles[0].port = 2200 })
  assert.deepEqual(f.store.injection('child').fileEndpointIds, ['ftp:files'])
  assert.ok(!(await f.list('child')).includes('file_upload_from_local'))
  await f.store.update(s => { s.ftpProfiles[0].username = 'changed' })
  assert.equal(f.store.injection('child'), undefined)
})

test('parent unmount aborts in-flight commands and both queued and active child transfers only', async t => {
  const f = await fixture(t, { config: { ...grant, permission: 'exec' } })
  await f.start()
  const active = await f.call('child', 'file_transfer_start', endpointPair)
  const queued = await f.call('child', 'file_transfer_start', endpointPair)
  const main = f.transfers.start('main', endpointPair)
  await assert.rejects(f.call('child', 'file_transfer_cancel', { jobId: main.id }), /not found/)
  let pending
  f.connector.connect = (_host, signal) => new Promise((_, reject) => {
    pending = signal
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const command = assert.rejects(f.call('child', 'ssh_exec', { profileId: 'dev', command: 'pwd' }), /mount revoked/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.aborted, false)
  await f.store.update(s => { s.injections[0].profileIds = [] })
  await command
  await new Promise(resolve => setImmediate(resolve))
  for (const job of [active, queued]) assert.equal(f.transfers.get(job.id).state, 'cancelled')
  assert.notEqual(f.transfers.get(main.id).state, 'cancelled')
  assert.equal((await f.call('child', 'ssh_request_temporary_access', request)).granted, false)
})

test('native child cannot authorize itself from copied chat history or skip approval', async t => {
  const f = await fixture(t, { config: { ...grant, requireCommandApproval: true, requireFileApproval: true } })
  await f.add('child', 'main', [{ type: 'turn/start', data: { turn: 1 } }, {
    type: 'user/message', data: { id: 'old', source: { kind: 'user' }, content: [{ type: 'text', text: '挂载 Dev' }] },
  }])
  await f.start('child', { provider: 'fork' })
  assert.equal((await f.gate('ssh_terminal_open', { profileId: 'dev' })).kind, 'ask')
  for (const endpointId of ['sftp:dev', 'ftp:files']) assert.equal((await f.gate('file_upload_from_local', { endpointId })).kind, 'ask')
  const answer = await f.call('child', 'ssh_request_temporary_access', request)
  assert.equal(answer.code, 'SSH_PARENT_AUTHORIZATION_REQUIRED')
  assert.equal(f.store.ownInjection('child'), undefined)
  await assert.rejects(f.call('child', 'ssh_temporary_exec', { profileId: 'dev', command: 'pwd' }), /没有有效/)
  await f.store.update(s => { s.injections[0].requireCommandApproval = false })
  assert.equal((await f.gate('ssh_terminal_open', { profileId: 'dev' })).kind, 'ask')
})

test('confirmed profile-specific approval is honored and remains separate from file approval', async t => {
  const f = await fixture(t, { config: { ...grant, requireCommandApproval: true, commandAuthorizations: { dev: profileIdentity(host) } } })
  await f.start()
  assert.equal((await f.gate('ssh_terminal_open', { profileId: 'dev' })).kind, 'allow')
  assert.equal((await f.gate('file_upload_from_local', { endpointId: 'sftp:dev' })).kind, 'ask')
  await f.store.update(s => { s.injections[0].commandAuthorizations = {} })
  assert.deepEqual(f.store.injection('child').profileIds, [])
})

test('rejects remote, mismatched or header-only ancestry, and respects a saved empty child', async t => {
  const f = await fixture(t)
  await f.add('child', 'main')
  assert.equal(f.store.injection('child'), undefined)
  for (const info of [{ local: false }, { local: undefined }, { parentSessionId: 'other' }, { runId: '' }]) {
    await f.start('child', info)
    assert.equal(f.store.injection('child'), undefined)
  }
  await f.store.update(s => s.injections.push({ ...s.injections[0], sessionId: 'child', profileIds: [], fileEndpointIds: [] }))
  await f.start()
  assert.deepEqual(f.store.injection('child').fileEndpointIds, [])
  assert.equal(f.store.subagents.has('child'), false)
})

test('child restarts reject stale cleanup, and nested grants end with the delegating run', async t => {
  const f = await fixture(t)
  await f.start()
  const previous = f.agents.get('child')
  await f.add('child', 'main')
  await f.start('child', { runId: 'new' })
  await f.emit('subagent/end', { id: 'child', runId: 'run' })
  await f.emit('agent/disposed', { agent: previous })
  await f.start('grandchild', { parentSessionId: 'child', runId: 'nested' })
  assert.deepEqual(f.store.injection('grandchild').profileIds, ['dev'])
  await f.emit('subagent/end', { id: 'child', runId: 'new' })
  assert.equal(f.store.injection('grandchild'), undefined)
  assert.equal(f.store.injection('child'), undefined)
  await f.start('child', { runId: 'last' })
  await f.emit('agent/disposed', { agent: f.agents.get('child') })
  assert.equal(f.store.injection('child'), undefined)
})

test('genuine temporary grants stay command-only without a mount or a second consent prompt', async t => {
  const f = await fixture(t, { config: null })
  const main = f.agents.get('main')
  main.session.snapshotEvents = () => [{ type: 'turn/start', data: { turn: 1 } }, {
    type: 'user/message', data: { id: 'new', source: { kind: 'user' }, content: [{ type: 'text', text: '临时授权 Dev 检查应用' }] },
  }]
  await f.emit('agent/pre-step', { agent: main, turn: 1, signal: f.signal })
  assert.equal((await f.call('main', 'ssh_request_temporary_access', request)).mode, 'temporary')
  assert.doesNotMatch(await f.start(), /requires current human consent/)
  assert.equal(f.store.injection('child'), undefined)
  assert.equal((await f.call('child', 'ssh_request_temporary_access', request)).tool, 'ssh_temporary_exec')
  assert.ok(!(await f.list('child')).includes('ssh_list'))
  await f.emit('subagent/end', { id: 'child', runId: 'run' })
  assert.equal((await f.call('child', 'ssh_request_temporary_access', request)).granted, false)
})
