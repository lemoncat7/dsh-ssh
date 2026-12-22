import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { loadInjection, saveMountMode, saveSessionAccess, type InjectionView } from './client-api.js'
import type { MountMode } from './domain.js'
import { publishSessionAccess } from './session-access-channel.js'
import { mountedProjects, withMountedProfiles } from './project-mounts.js'

export interface SessionAccessState {
  sessionId: string | undefined
  value: InjectionView | null
  loading: boolean
  saving: boolean
  error?: string | undefined
  setProfiles(profileIds: string[]): void
  setDirectory(profileId: string, path?: string, projectId?: string): void
  toggleProject(profileId: string, projectId: string, path: string): void
  setPermission(permission: InjectionView['permission']): void
  setRequireCommandApproval(value: boolean): void
  setFileEndpoints(endpointIds: string[]): void
  setFilePermission(permission: InjectionView['filePermission']): void
  setRequireFileApproval(value: boolean): void
  setMountMode(workspaceId: string | null, mode: MountMode): Promise<InjectionView>
  replace(value: InjectionView): Promise<InjectionView>
  refresh(): Promise<void>
}

export function useSessionAccess(sessionId?: string): SessionAccessState {
  const [value, setValue] = useState<InjectionView | null>(null)
  const [loading, setLoading] = useState(sessionId !== undefined)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const valueRef = useRef<InjectionView | null>(null)
  const confirmedRef = useRef<InjectionView | null>(null)
  // A new visit to A after A → B → A must reject callbacks from the first visit.
  const visit = useMemo(() => ({ sessionId }), [sessionId])
  const active = useRef<typeof visit>()
  const reads = useRef(0)
  const writes = useRef(new Map<string, Promise<InjectionView>>())

  const refresh = useCallback(async (): Promise<void> => {
    if (!sessionId || active.current !== visit) return
    const revision = ++reads.current
    const current = (): boolean => active.current === visit && revision === reads.current
    try {
      // Only wait for saves to this session. An old session's slow save must
      // neither block the new one nor race a read when switching back.
      await writes.current.get(sessionId)?.catch(() => {})
      if (!current()) return
      const next = await loadInjection(sessionId) ?? emptyAccess(sessionId)
      if (!current() || next.sessionId !== sessionId) return
      valueRef.current = next
      confirmedRef.current = next
      setValue(next)
      setError(undefined)
      publishSessionAccess(next)
    } catch (reason) {
      if (current()) setError(errorMessage(reason))
    } finally {
      if (current()) setLoading(false)
    }
  }, [sessionId, visit])

  useLayoutEffect(() => {
    active.current = visit
    valueRef.current = null
    confirmedRef.current = null
    setValue(null)
    setError(undefined)
    setSaving(false)
    setLoading(sessionId !== undefined)
    void refresh()
    return () => { active.current = undefined }
  }, [sessionId, visit, refresh])

  const commit = useCallback(async (
    id: string, save: () => Promise<InjectionView>, optimistic?: InjectionView,
  ): Promise<InjectionView> => {
    if (active.current !== visit || id !== sessionId || valueRef.current?.sessionId !== id) throw new Error('No active SSH session')
    reads.current++
    if (optimistic) {
      valueRef.current = optimistic
      setValue(optimistic)
      publishSessionAccess(optimistic)
    }
    setError(undefined)
    setSaving(true)
    const previous = writes.current.get(id)
    const request = (previous ?? Promise.resolve()).catch(() => undefined).then(save)
    writes.current.set(id, request)
    try {
      const stored = await request
      if (stored.sessionId !== id) throw new Error('SSH session changed')
      if (active.current === visit) confirmedRef.current = stored
      if (active.current === visit && writes.current.get(id) === request) {
        valueRef.current = stored
        setValue(stored)
        publishSessionAccess(stored)
      }
      return stored
    } catch (reason) {
      if (optimistic && active.current === visit) {
        setError(errorMessage(reason))
        if (writes.current.get(id) === request && confirmedRef.current) {
          valueRef.current = confirmedRef.current
          setValue(confirmedRef.current)
          publishSessionAccess(confirmedRef.current)
        }
      }
      throw reason
    } finally {
      if (writes.current.get(id) === request) {
        writes.current.delete(id)
        if (active.current === visit) setSaving(false)
      }
    }
  }, [sessionId, visit])

  const replace = useCallback((next: InjectionView): Promise<InjectionView> =>
    commit(next.sessionId, () => saveSessionAccess(next), next), [commit])

  const update = useCallback((patch: Partial<InjectionView>, changeMounts = false): void => {
    const current = valueRef.current
    if (!current || active.current !== visit || current.sessionId !== sessionId) return
    if (changeMounts && current.mountMode === 'inherit') {
      const { mountSource, ...access } = current
      if (!mountSource) { setError('项目挂载信息已变化，请刷新后重试'); return }
      const next: InjectionView = { ...access, ...patch, mountMode: 'independent' }
      delete next.mountSource
      void commit(current.sessionId, () => saveSessionAccess(next, mountSource), next).catch(() => {})
      return
    }
    void replace({ ...current, ...patch }).catch(() => {})
  }, [commit, replace, sessionId, visit])

  const switching = active.current !== visit
  return {
    sessionId,
    value: switching ? null : value,
    loading: switching ? sessionId !== undefined : loading,
    saving: !switching && saving,
    error: switching ? undefined : error,
    setMountMode: (workspaceId, mode) => {
      if (!sessionId) return Promise.reject(new Error('No active SSH session'))
      return commit(sessionId, () => saveMountMode(sessionId, workspaceId, mode))
    },
    refresh,
    setProfiles: profileIds => {
      const current = valueRef.current
      if (current) update(withMountedProfiles(current, profileIds), true)
    },
    toggleProject: (profileId, projectId, path) => {
      const current = valueRef.current
      if (!current || !current.profileIds.includes(profileId)) return
      const ids = mountedProjects(current, profileId)
      const removing = ids.includes(projectId)
      const nextIds = removing ? ids.filter(id => id !== projectId) : [...ids, projectId]
      const workingDirectories = { ...current.workingDirectories }
      const workingProjectIds = { ...current.workingProjectIds }
      if (!removing && workingProjectIds[profileId] === undefined) {
        workingDirectories[profileId] = path
        workingProjectIds[profileId] = projectId
      } else if (removing && workingProjectIds[profileId] === projectId) {
        delete workingDirectories[profileId]
        delete workingProjectIds[profileId]
      }
      update({ workingDirectories, workingProjectIds, mountedProjectIds: Object.fromEntries(current.profileIds.map(id => [id, id === profileId ? nextIds : mountedProjects(current, id)])) }, true)
    },
    setDirectory: (profileId, path, projectId) => {
      const current = valueRef.current
      if (!current) return
      const workingDirectories = { ...current.workingDirectories }
      const workingProjectIds = { ...current.workingProjectIds }
      if (path === undefined) delete workingDirectories[profileId]
      else workingDirectories[profileId] = path
      if (projectId === undefined) delete workingProjectIds[profileId]
      else workingProjectIds[profileId] = projectId
      update({ workingDirectories, workingProjectIds }, true)
    },
    setPermission: permission => update({ permission }),
    setRequireCommandApproval: requireCommandApproval => update({ requireCommandApproval }),
    setFileEndpoints: fileEndpointIds => update({ fileEndpointIds }),
    setFilePermission: filePermission => update({ filePermission }),
    setRequireFileApproval: requireFileApproval => update({ requireFileApproval }),
    replace,
  }
}

export function emptyAccess(sessionId: string): InjectionView {
  return { sessionId, profileIds: [], permission: 'exec', requireCommandApproval: true, fileEndpointIds: [], filePermission: 'browse', requireFileApproval: true, workingDirectories: {}, workingProjectIds: {}, updatedAt: 0 }
}

function errorMessage(reason: unknown): string { return reason instanceof Error ? reason.message : String(reason) }
