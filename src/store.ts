import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CredentialEntry, ForwardRule, FtpProfile, ProxyEntry, RemoteProject, SessionInjection, SshProfile, SshSettings, SshState, WorkspaceMountConfiguration } from './domain.js'
import { mountedProjects } from './project-mounts.js'
import { parseGroupProxy } from './group-proxy.js'
import { fileEndpointIds } from './file-access-policy.js'
import { SubagentMounts } from './subagent-mounts.js'
import { newSessionAccess } from './session-defaults.js'
import { loginReferences, terminalCredential, terminalTarget } from './terminal-input.js'

export type SessionWorkspaceResolver = (sessionId: string) => string | undefined

export class SshStore {
  readonly subagents = new SubagentMounts(this)
  private revision = randomBytes(16).toString('hex')
  workspaceRevision(): string { return this.revision }
  private lastBrowsingCheck = ''
  private endpointConfig = ''
  private endpointVersion = ''

  /** Stable across chat and directory changes; scoped to this server process. */
  browsingRevision(credentialRevision: number): string {
    if (this.lastBrowsingCheck !== this.revision) {
      const state = this.state
      const config = JSON.stringify([state.profiles, state.ftpProfiles, state.credentialEntries, state.proxyEntries, state.groupProxies, state.settings.defaultConnectTimeoutMs])
      if (config !== this.endpointConfig) {
        this.endpointConfig = config
        this.endpointVersion = randomBytes(16).toString('hex')
      }
      this.lastBrowsingCheck = this.revision
    }
    return `${this.endpointVersion}-${credentialRevision}`
  }
  private readonly revisionListeners = new Set<(revision: string) => void>()
  markWorkspaceChanged(): void {
    this.subagents.refresh()
    this.revision = randomBytes(16).toString('hex')
    for (const listener of this.revisionListeners) {
      try { listener(this.revision) } catch { /* A disconnected UI cannot interrupt a durable update. */ }
    }
  }
  subscribeWorkspaceRevision(listener: (revision: string) => void): () => void {
    this.revisionListeners.add(listener)
    return () => { this.revisionListeners.delete(listener) }
  }
  private state: SshState
  private queue: Promise<unknown> = Promise.resolve()
  private readonly listeners = new Set<(previous: SshState, next: SshState) => void>()

  private constructor(private readonly path: string, initial: SshState, private readonly resolveWorkspace: SessionWorkspaceResolver) {
    this.state = initial
  }

  static async open(path: string, defaults: SshSettings, resolveWorkspace: SessionWorkspaceResolver = () => undefined): Promise<SshStore> {
    await mkdir(dirname(path), { recursive: true })
    let initial: SshState = { schemaVersion: 5, profiles: [], ftpProfiles: [], remoteProjects: [], credentialEntries: [], proxyEntries: [], forwardRules: [], injections: [], settings: defaults }
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
      initial = parseState(parsed, defaults)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const store = new SshStore(path, initial, resolveWorkspace)
    if (!(await fileExists(path))) await store.persist(initial)
    return store
  }

  snapshot(): SshState { return structuredClone(this.state) }
  profiles(): SshProfile[] { return structuredClone(this.state.profiles) }
  profile(id: string): SshProfile | undefined { return structuredClone(this.state.profiles.find(profile => profile.id === id)) }
  ftpProfiles(): FtpProfile[] { return structuredClone(this.state.ftpProfiles) }
  ftpProfile(id: string): FtpProfile | undefined { return structuredClone(this.state.ftpProfiles.find(profile => profile.id === id)) }
  remoteProjects(profileId?: string): RemoteProject[] { return structuredClone(profileId === undefined ? this.state.remoteProjects : this.state.remoteProjects.filter(project => project.profileId === profileId)) }
  remoteProject(id: string): RemoteProject | undefined { return structuredClone(this.state.remoteProjects.find(project => project.id === id)) }
  credentialEntries(): CredentialEntry[] { return structuredClone(this.state.credentialEntries) }
  credentialEntry(id: string): CredentialEntry | undefined { return structuredClone(this.state.credentialEntries.find(entry => entry.id === id)) }
  terminalCredential(profile: SshProfile): string | undefined { return terminalCredential(this.state, profile) }
  terminalMatchesProfile(connected: SshProfile): boolean {
    const profile = this.state.profiles.find(item => item.id === connected.id)
    return !!profile && terminalTarget(connected) === terminalTarget(profile, this.state)
  }
  terminalCredentialForConnection(connected: SshProfile): (CredentialEntry & { bindingId: string }) | undefined {
    const binding = this.state.terminalCredentials?.find(item => item?.profileId === connected.id)
    if (!binding?.bindingId || !this.terminalMatchesProfile(connected)) return
    const id = terminalCredential(this.state, connected, binding)
    const entry = id && id !== connected.credentialId ? this.credentialEntry(id) : undefined
    return entry && { ...entry, bindingId: binding.bindingId }
  }
  credentialUsage(id: string): { references: number; usedForLogin: boolean } {
    const logins = loginReferences(this.state, id)
    const terminals = this.state.terminalCredentials?.filter(item => item?.entryId === id).length ?? 0
    return { references: logins + terminals, usedForLogin: logins > 0 }
  }
  proxyEntries(): ProxyEntry[] { return structuredClone(this.state.proxyEntries) }
  proxyEntry(id: string): ProxyEntry | undefined { return structuredClone(this.state.proxyEntries.find(entry => entry.id === id)) }
  forwards(): ForwardRule[] { return structuredClone(this.state.forwardRules) }
  forward(id: string): ForwardRule | undefined { return structuredClone(this.state.forwardRules.find(rule => rule.id === id)) }
  workspaceId(sessionId: string): string | undefined { return this.resolveWorkspace(sessionId) }

  workspaceMounts(sessionId: string, state = this.state): WorkspaceMountConfiguration | undefined {
    const workspaceId = this.workspaceId(sessionId)
    if (workspaceId === undefined) return undefined
    const stored = state.workspaceMounts?.find(item => item.workspaceId === workspaceId)
    return stored
      ? { ...structuredClone(stored), ...availableWorkspaceMounts(stored, state) }
      : { workspaceId, revision: '', profileIds: [], mountedProjectIds: {}, workingProjectIds: {} }
  }

  injection(sessionId: string, state = this.state): SessionInjection | undefined {
    return this.ownInjection(sessionId, state) ?? (state === this.state ? this.subagents.get(sessionId) : undefined)
  }

  /** Persistent session and workspace grants only. Never use borrowed grants to initialize a write. */
  ownInjection(sessionId: string, state = this.state): SessionInjection | undefined {
    const stored = state.injections.find(item => item.sessionId === sessionId)
    const workspace = this.workspaceMounts(sessionId, state)
    if (!stored && !workspace?.profileIds.length) return undefined
    return this.effectiveAccess(sessionId, stored, workspace, state)
  }

  sessionAccess(sessionId: string): SessionInjection {
    return this.injection(sessionId) ?? this.effectiveAccess(sessionId, undefined, this.workspaceMounts(sessionId), this.state)
  }

  private effectiveAccess(sessionId: string, stored: SessionInjection | undefined, workspace: WorkspaceMountConfiguration | undefined, state: SshState): SessionInjection {
    const access = stored ? structuredClone(stored) : newSessionAccess(sessionId, state.settings)
    const mode = stored?.mountMode ?? (stored || !workspace ? 'independent' : 'inherit')
    if (workspace || stored?.mountMode === 'inherit') access.mountMode = mode
    else delete access.mountMode
    if (mode === 'inherit') {
      access.profileIds = workspace?.profileIds ?? []
      access.mountedProjectIds = workspace?.mountedProjectIds ?? {}
      access.workingProjectIds = workspace?.workingProjectIds ?? {}
      access.workingDirectories = Object.fromEntries(Object.entries(access.workingProjectIds).flatMap(([profileId, projectId]) => {
        const project = state.remoteProjects.find(item => item.id === projectId && item.profileId === profileId)
        return project ? [[profileId, project.path]] : []
      }))
      const directory = stored?.inheritedDirectory
      if (workspace && directory?.workspaceId === workspace.workspaceId && directory.revision === workspace.revision) {
        for (const id of access.profileIds) {
          const path = directory.paths[id]
          if (path === undefined) continue
          access.workingDirectories[id] = path
          const project = state.remoteProjects.find(item => item.profileId === id && item.path === path && access.mountedProjectIds?.[id]?.includes(item.id))
          if (project) access.workingProjectIds[id] = project.id
          else delete access.workingProjectIds[id]
        }
      }
    }
    delete access.independentMountsSaved
    delete access.inheritedDirectory
    access.profileIds = access.profileIds.filter(id => state.profiles.some(profile => profile.id === id))
    access.fileEndpointIds = fileEndpointIds(access).filter(id => !id.startsWith('ftp:') || state.ftpProfiles.some(profile => id === `ftp:${profile.id}`))
    return access
  }
  settings(): SshSettings { return structuredClone(this.state.settings) }
  commands(): NonNullable<SshState['commands']> { return structuredClone(this.state.commands ?? []) }
  groupProxies(): NonNullable<SshState['groupProxies']> { return structuredClone(this.state.groupProxies ?? []) }

  /** Copy durable access from a parent conversation into a newly forked conversation. */
  async inheritInjection(parentSessionId: string, childSessionId: string): Promise<boolean> {
    if (parentSessionId === childSessionId || this.state.injections.some(item => item.sessionId === childSessionId) || !this.state.injections.some(item => item.sessionId === parentSessionId)) return false
    let inherited = false
    await this.update(state => {
      if (state.injections.some(item => item.sessionId === childSessionId)) return
      const parent = state.injections.find(item => item.sessionId === parentSessionId)
      if (parent === undefined || parent.mountMode === 'inherit') return
      state.injections.push({ ...structuredClone(parent), sessionId: childSessionId, updatedAt: Date.now() })
      inherited = true
    })
    return inherited
  }

  subscribe(listener: (previous: SshState, next: SshState) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  update(mutator: (draft: SshState) => void, beforePersist?: () => Promise<() => Promise<void>>): Promise<SshState> {
    const operation = this.queue.then(async () => {
      const previous = this.snapshot()
      const draft = structuredClone(this.state)
      mutator(draft)
      if (draft.terminalCredentials?.length) {
        const profiles = new Map(draft.profiles.map(profile => [profile.id, profile]))
        draft.terminalCredentials = draft.terminalCredentials.filter(binding => {
          const profile = profiles.get(binding?.profileId)
          return profile !== undefined && terminalCredential(draft, profile, binding) === binding.entryId
        })
      }
      validateReferences(draft)
      // Stage dependent credential edits only after validation. Keep rollback in the same queue.
      const rollback = await beforePersist?.()
      try { await this.persist(draft) }
      catch (error) { await rollback?.(); throw error }
      this.state = draft
      this.markWorkspaceChanged()
      const next = this.snapshot()
      for (const listener of this.listeners) {
        try { listener(previous, next) } catch { /* State is already durable; observers must not roll back updates. */ }
      }
      return next
    })
    this.queue = operation.catch(() => {})
    return operation
  }

  private async persist(state: SshState): Promise<void> {
    const directory = dirname(this.path)
    const temporary = `${this.path}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporary, this.path)
    } catch (error) {
      if (process.platform !== 'win32') throw error
      await rm(this.path, { force: true })
      await rename(temporary, this.path)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
    if (process.platform !== 'win32') {
      const directoryHandle = await open(directory, 'r')
      try { await directoryHandle.sync() } finally { await directoryHandle.close() }
    }
  }
}

function parseState(value: unknown, defaults: SshSettings): SshState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('dsh-ssh state must be an object')
  const state = value as Omit<Partial<SshState>, 'schemaVersion'> & { schemaVersion?: unknown }
  if (state.schemaVersion !== 1 && state.schemaVersion !== 2 && state.schemaVersion !== 3 && state.schemaVersion !== 4 && state.schemaVersion !== 5) throw new Error(`unsupported dsh-ssh state version ${String(state.schemaVersion)}`)
  return {
    schemaVersion: 5,
    profiles: Array.isArray(state.profiles) ? state.profiles.map(normalizeStoredProfile) : [],
    ftpProfiles: Array.isArray(state.ftpProfiles) ? state.ftpProfiles.map(normalizeStoredFtpProfile).filter((profile): profile is FtpProfile => profile !== undefined) : [],
    remoteProjects: Array.isArray(state.remoteProjects) ? state.remoteProjects.filter(isStoredRemoteProject) : [],
    credentialEntries: Array.isArray(state.credentialEntries) ? state.credentialEntries : [],
    terminalCredentials: Array.isArray(state.terminalCredentials) ? state.terminalCredentials : [],
    proxyEntries: Array.isArray(state.proxyEntries) ? state.proxyEntries : [],
    forwardRules: Array.isArray(state.forwardRules) ? state.forwardRules : [],
    commands: Array.isArray(state.commands) ? state.commands : [],
    groupProxies: Array.isArray(state.groupProxies) ? state.groupProxies.map(parseGroupProxy) : [],
    workspaceMounts: Array.isArray(state.workspaceMounts) ? state.workspaceMounts : [],
    injections: Array.isArray(state.injections) ? state.injections.map(injection => ({
      ...injection,
      fileEndpointIds: normalizeFileEndpointIds(injection),
      filePermission: normalizeFilePermission(injection),
      requireFileApproval: normalizeRequireFileApproval(injection),
      allowLocalUpload: injection.allowLocalUpload === true,
      allowLocalDownload: injection.allowLocalDownload === true,
      workingDirectories: normalizeWorkingDirectories(injection),
      workingProjectIds: normalizeWorkingProjectIds(injection),
    })) : [],
    settings: typeof state.settings === 'object' && state.settings !== null ? { ...defaults, ...state.settings } : defaults,
  }
}

function validateReferences(state: SshState): void {
  const ids = new Set(state.profiles.map(profile => profile.id))
  const ftpIds = new Set(state.ftpProfiles.map(profile => profile.id))
  const credentialIds = new Set(state.credentialEntries.map(entry => entry.id))
  const proxyIds = new Set(state.proxyEntries.map(entry => entry.id))
  const groups = (state.groupProxies ?? []).map(parseGroupProxy)
  if (new Set(groups.map(group => group.id)).size !== groups.length) throw new Error('Duplicate group proxy configuration')
  for (const group of groups) if (group.proxyId !== undefined && !proxyIds.has(group.proxyId)) throw Object.assign(new Error(`Group ${group.name} references a missing proxy`), { status: 400 })
  if (ids.size !== state.profiles.length) throw new Error('duplicate SSH profile id')
  if (ftpIds.size !== state.ftpProfiles.length) throw new Error('duplicate FTP profile id')
  if (credentialIds.size !== state.credentialEntries.length) throw new Error('duplicate SSH credential entry id')
  if (proxyIds.size !== state.proxyEntries.length) throw new Error('duplicate SSH proxy entry id')
  for (const profile of state.profiles) {
    if (profile.credentialId !== undefined && !credentialIds.has(profile.credentialId)) throw Object.assign(new Error('SSH profile references a missing credential entry'), { status: 400 })
    if (profile.proxy.type === 'saved' && !proxyIds.has(profile.proxy.proxyId)) throw Object.assign(new Error('SSH profile references a missing proxy entry'), { status: 400 })
    if (profile.proxy.type === 'jump' && (profile.proxy.profileIds.length === 0 || profile.proxy.profileIds.some(id => !ids.has(id) || id === profile.id) || new Set(profile.proxy.profileIds).size !== profile.proxy.profileIds.length)) {
      throw Object.assign(new Error('jump proxy chain must reference unique existing profiles other than itself'), { status: 400 })
    }
  }
  for (const profile of state.ftpProfiles) {
    if (profile.credentialId !== undefined) {
      const credential = state.credentialEntries.find(entry => entry.id === profile.credentialId)
      if (credential === undefined || credential.authType !== 'password') throw Object.assign(new Error('FTP profile requires an existing password credential entry'), { status: 400 })
    }
    if (profile.proxy.type === 'saved' && !proxyIds.has(profile.proxy.proxyId)) throw Object.assign(new Error('FTP profile references a missing proxy entry'), { status: 400 })
  }
  for (const rule of state.forwardRules) if (!ids.has(rule.profileId)) throw new Error(`forward rule references missing profile ${rule.profileId}`)
  const projectIds = new Set(state.remoteProjects.map(project => project.id))
  const projects = new Map(state.remoteProjects.map(project => [project.id, project]))
  if (projectIds.size !== state.remoteProjects.length) throw new Error('duplicate remote project id')
  for (const project of state.remoteProjects) if (!ids.has(project.profileId)) throw new Error(`remote project references missing profile ${project.profileId}`)
  state.workspaceMounts = (state.workspaceMounts ?? []).map(item => {
    const mounts = availableWorkspaceMounts(item, state)
    const changed = JSON.stringify(mounts) !== JSON.stringify({
      profileIds: item.profileIds, mountedProjectIds: item.mountedProjectIds, workingProjectIds: item.workingProjectIds,
    })
    return { ...item, ...mounts, revision: changed ? randomBytes(16).toString('hex') : item.revision }
  })
  for (const injection of state.injections) {
    injection.profileIds = [...new Set(injection.profileIds.filter(id => ids.has(id)))]
    injection.mountedProjectIds = Object.fromEntries(injection.profileIds.map(profileId => [profileId, mountedProjects(injection, profileId).filter(projectId => projects.get(projectId)?.profileId === profileId)]))
    if(injection.commandAuthorizations)injection.commandAuthorizations=Object.fromEntries(Object.entries(injection.commandAuthorizations).filter(([id,value])=>injection.profileIds.includes(id)&&typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)))
    injection.workingDirectories = Object.fromEntries(Object.entries(injection.workingDirectories).filter(([profileId]) => injection.profileIds.includes(profileId)))
    injection.workingProjectIds = Object.fromEntries(Object.entries(injection.workingProjectIds ?? {}).filter(([profileId, projectId]) => {
      const project = projects.get(projectId)
      return injection.profileIds.includes(profileId) && project?.profileId === profileId
    }))
    injection.fileEndpointIds = [...new Set((injection.fileEndpointIds ?? []).filter(endpointId => {
      const [kind, id] = endpointId.split(':', 2)
      return kind === 'sftp' ? ids.has(id ?? '') : kind === 'ftp' && ftpIds.has(id ?? '')
    }))]
  }
}

function isStoredFtpProfile(value: unknown): value is FtpProfile {
  if (typeof value !== 'object' || value === null) return false
  const profile = value as Partial<FtpProfile>
  const proxy = profile.proxy
  return typeof profile.id === 'string' && typeof profile.name === 'string' &&
    (profile.protocol === 'ftp' || profile.protocol === 'ftps-explicit' || profile.protocol === 'ftps-implicit') &&
    typeof profile.host === 'string' && Number.isInteger(profile.port) && profile.port! >= 1 && profile.port! <= 65_535 && typeof profile.username === 'string' &&
    typeof profile.initialPath === 'string' && Number.isInteger(profile.connectTimeoutMs) && profile.connectTimeoutMs! >= 1000 && profile.connectTimeoutMs! <= 120_000 &&
    typeof profile.createdAt === 'number' && typeof profile.updatedAt === 'number' &&
    typeof proxy === 'object' && proxy !== null && (proxy.type === 'none' || proxy.type === 'saved' && typeof proxy.proxyId === 'string')
}

function normalizeStoredFtpProfile(value: unknown): FtpProfile | undefined {
  if (!isStoredFtpProfile(value)) return undefined
  const rawTags = (value as { tags?: unknown }).tags
  const tags = Array.isArray(rawTags) ? rawTags.filter((tag): tag is string => typeof tag === 'string') : []
  const uniqueTags = new Map<string, string>()
  for (const rawTag of tags) {
    const tag = rawTag.trim()
    if (tag.length < 1 || tag.length > 32 || uniqueTags.size >= 20) continue
    const key = tag.toLocaleLowerCase('zh-CN')
    if (!uniqueTags.has(key)) uniqueTags.set(key, tag)
  }
  return { ...value, tags: [...uniqueTags.values()] }
}

function isStoredRemoteProject(value: unknown): value is RemoteProject {
  if (typeof value !== 'object' || value === null) return false
  const project = value as Partial<RemoteProject>
  return typeof project.id === 'string' && typeof project.profileId === 'string' && typeof project.name === 'string' && typeof project.path === 'string' && typeof project.createdAt === 'number' && typeof project.updatedAt === 'number'
}

function normalizeStoredProfile(profile: SshProfile): SshProfile {
  const proxy = profile.proxy as SshProfile['proxy'] & { profileId?: unknown; profileIds?: unknown }
  if (proxy.type !== 'jump') return profile
  const profileIds = Array.isArray(proxy.profileIds)
    ? proxy.profileIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : typeof proxy.profileId === 'string' && proxy.profileId.length > 0 ? [proxy.profileId] : []
  return { ...profile, proxy: { type: 'jump', profileIds: [...new Set(profileIds)] } }
}

function normalizeWorkingDirectories(injection: unknown): Record<string, string> {
  if (typeof injection !== 'object' || injection === null) return {}
  const value = (injection as { workingDirectories?: unknown }).workingDirectories
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => {
    const [profileId, cwd] = entry
    return profileId.length > 0 && profileId.length <= 100 && typeof cwd === 'string' && cwd.trim().length > 0 && cwd.length <= 4096 && !/[\0\r\n]/.test(cwd)
  }).map(([profileId, cwd]) => [profileId, cwd.trim()]))
}

function normalizeWorkingProjectIds(injection: unknown): Record<string, string> {
  if (typeof injection !== 'object' || injection === null) return {}
  const value = (injection as { workingProjectIds?: unknown }).workingProjectIds
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => {
    const [profileId, projectId] = entry
    return profileId.length > 0 && profileId.length <= 100 && typeof projectId === 'string' && projectId.length > 0 && projectId.length <= 100
  }))
}

function normalizeFileEndpointIds(injection: unknown): string[] {
  if (typeof injection !== 'object' || injection === null) return []
  const value = (injection as { fileEndpointIds?: unknown }).fileEndpointIds
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && /^(?:sftp|ftp):[^:\s]{1,100}$/.test(id)))]
}

function normalizeFilePermission(injection: unknown): SessionInjection['filePermission'] {
  return typeof injection === 'object' && injection !== null && (injection as { filePermission?: unknown }).filePermission === 'transfer' ? 'transfer' : 'browse'
}

function normalizeRequireFileApproval(injection: unknown): boolean {
  return !(typeof injection === 'object' && injection !== null && (injection as { requireFileApproval?: unknown }).requireFileApproval === false)
}

async function fileExists(path: string): Promise<boolean> {
  try { await readFile(path); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

function availableWorkspaceMounts(config: WorkspaceMountConfiguration, state: SshState): Omit<WorkspaceMountConfiguration, 'revision' | 'workspaceId'> {
  const profileIds = config.profileIds.filter(id => state.profiles.some(profile => profile.id === id))
  const mountedProjectIds = Object.fromEntries(profileIds.map(id => [
    id, (config.mountedProjectIds[id] ?? []).filter(projectId => state.remoteProjects.some(project => project.id === projectId && project.profileId === id)),
  ]))
  const workingProjectIds = Object.fromEntries(profileIds.flatMap(id => {
    const mounted = mountedProjectIds[id] ?? []
    const desired = config.workingProjectIds[id]
    const projectId = desired && mounted.includes(desired) ? desired : mounted[0]
    return projectId === undefined ? [] : [[id, projectId]]
  }))
  return { profileIds, mountedProjectIds, workingProjectIds }
}
