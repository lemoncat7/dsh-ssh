import type { FtpProfile, RemoteProject, SessionInjection, SshProfile } from './domain.js'

export interface SessionRemote {
  id: string
  endpointId: string
  kind: 'sftp' | 'ftp'
  protocol: 'sftp' | FtpProfile['protocol']
  name: string
  host: string
  port: number
  username: string
  cwd: string
  mountedDirectories?: Array<{ id: string; name: string; path: string }>
}

/** Shared sidebar/activity view of the current session's explicit remote grants. */
export function sessionRemotes(
  access: Pick<SessionInjection, 'profileIds' | 'fileEndpointIds' | 'workingDirectories' | 'workingProjectIds' | 'mountedProjectIds'> | null | undefined,
  ssh: ReadonlyArray<Pick<SshProfile, 'id' | 'name' | 'host' | 'port' | 'username'>>,
  ftp: ReadonlyArray<Pick<FtpProfile, 'id' | 'name' | 'host' | 'port' | 'username' | 'protocol' | 'initialPath'>>,
  projects: readonly RemoteProject[] = [],
): SessionRemote[] {
  const result: SessionRemote[] = []
  if (!access) return result
  for (const id of new Set(access?.profileIds ?? [])) {
    const profile = ssh.find(item => item.id === id)
    if (!profile) continue
    const { name, host, port, username } = profile
    result.push({ id, name, host, port, username, endpointId: `sftp:${id}`, kind: 'sftp', protocol: 'sftp', cwd: access.workingDirectories?.[id] ?? '~',
      mountedDirectories: projects.filter(project => project.profileId === id && (access.mountedProjectIds?.[id] ?? [access.workingProjectIds?.[id]]).includes(project.id)).map(({ id, name, path }) => ({ id, name, path })) })
  }
  for (const endpointId of new Set(access.fileEndpointIds ?? [])) {
    if (!endpointId.startsWith('ftp:')) continue
    const profile = ftp.find(item => endpointId === `ftp:${item.id}`)
    if (profile) {
      const { name, host, port, username, protocol } = profile
      result.push({ id: endpointId, endpointId, name, host, port, username, protocol, kind: 'ftp', cwd: profile.initialPath || '/' })
    }
  }
  return result
}
