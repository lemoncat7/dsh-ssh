import type { SessionInjection } from './domain.js'
import type { SshStore } from './store.js'
import { commandAuthorized } from './chat-authorization.js'
import { mountedProjects, withMountedProfiles } from './project-mounts.js'

type Endpoint = { identity: string; controller: AbortController }
interface Run {
  owner: object
  runId: string
  parent: string
  access: SessionInjection
  endpoints: Map<string, Endpoint>
}

/** Only live, host-verified child runs can borrow mounts. No entry is part of SshState. */
export class SubagentMounts {
  private readonly runs = new Map<string, Run>()
  constructor(private readonly store: SshStore) {}

  start(owner: object, id: string, runId: string, parent: string): void {
    if (this.runs.get(id)?.runId === runId || id === parent) return
    this.end(id)
    if (this.store.ownInjection(id)) return
    const access = this.store.injection(parent)
    if (!access?.fileEndpointIds.length) return
    access.sessionId = id
    // Project selection was already resolved on the parent. The child is not a project member.
    delete access.mountMode
    const endpoints = new Map<string, Endpoint>()
    for (const endpoint of access.fileEndpointIds) {
      endpoints.set(endpoint, { identity: this.identity(endpoint), controller: new AbortController() })
    }
    this.runs.set(id, { owner, runId, parent, access, endpoints })
    this.store.markWorkspaceChanged()
  }

  private identity(endpoint: string): string {
    return JSON.stringify(endpoint.startsWith('sftp:')
      ? this.store.profile(endpoint.slice(5)) : this.store.ftpProfile(endpoint.slice(4)))
  }

  has(id: string): boolean { return this.runs.has(id) }

  /** Capture only the original set. A removal or stricter policy cannot be undone by a later remount. */
  get(id: string): SessionInjection | undefined {
    const run = this.runs.get(id)
    if (!run) return undefined
    const parent = this.store.injection(run.parent)
    const access = run.access
    for (const [endpoint, lease] of run.endpoints) {
      if (parent?.fileEndpointIds.includes(endpoint) && lease.identity === this.identity(endpoint)
        && this.stillAllowed(endpoint, access, parent)) continue
      run.endpoints.delete(endpoint)
      lease.controller.abort(new Error('Subagent mount revoked'))
    }
    if (!run.endpoints.size) return undefined
    const ids = access.profileIds.filter(profileId => run.endpoints.has('sftp:' + profileId))
    const view = structuredClone(withMountedProfiles(access, ids))
    view.fileEndpointIds = [...run.endpoints.keys()]
    if (view.commandAuthorizations) {
      view.commandAuthorizations = Object.fromEntries(Object.entries(view.commandAuthorizations).filter(([key]) => ids.includes(key)))
    }
    return view
  }

  private stillAllowed(endpoint: string, initial: SessionInjection, parent: SessionInjection): boolean {
    if (endpoint.startsWith('ftp:')) {
      return (initial.filePermission === 'browse' || parent.filePermission === 'transfer')
        && (initial.requireFileApproval || !parent.requireFileApproval)
    }
    const id = endpoint.slice(5)
    const profile = this.store.profile(id)
    return !!profile && initial.permission === parent.permission
      && (initial.requireCommandApproval || !parent.requireCommandApproval)
      && (!commandAuthorized(initial, profile) || commandAuthorized(parent, profile))
      && mountedProjects(initial, id).every(project => mountedProjects(parent, id).includes(project))
  }

  refresh(): void {
    for (const id of this.runs.keys()) {
      if (this.store.ownInjection(id)) this.release(id)
      else this.get(id)
    }
  }

  signal(id: string, endpoint: string): AbortSignal | undefined {
    return this.runs.get(id)?.endpoints.get(endpoint)?.controller.signal
  }

  setDirectory(id: string, profileId: string, cwd: string, signal: AbortSignal): void {
    const access = this.runs.get(id)?.access
    if (!access || !this.get(id)?.profileIds.includes(profileId) || signal.aborted || this.signal(id, 'sftp:' + profileId) !== signal) {
      throw new Error('Subagent SSH mount changed while resolving the directory')
    }
    access.workingDirectories[profileId] = cwd
    const project = this.store.remoteProjects(profileId).find(p => p.path === cwd && mountedProjects(access, profileId).includes(p.id))
    if (project) access.workingProjectIds[profileId] = project.id
    else delete access.workingProjectIds[profileId]
    this.store.markWorkspaceChanged()
  }

  end(id: string, runId?: string, owner?: object): void {
    const run = this.runs.get(id)
    if (!run || (runId !== undefined && run.runId !== runId) || (owner && owner !== run.owner)) return
    this.release(id)
    this.store.markWorkspaceChanged()
  }

  private release(id: string): void {
    const run = this.runs.get(id)
    if (!run) return
    this.runs.delete(id)
    for (const lease of run.endpoints.values()) lease.controller.abort(new Error('Subagent run ended'))
    for (const [child, nested] of this.runs) if (nested.parent === id) this.release(child)
  }

  clear(): void { for (const id of this.runs.keys()) this.release(id) }
}
