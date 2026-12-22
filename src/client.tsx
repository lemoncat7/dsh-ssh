import { TerminalDesk, type OpenTerminalRequest } from './terminal-desk.js'
import { disposeTerminalViews } from './terminal-session.js'
import workspaceRedesignCss from './workspace-redesign.css'
import { readWorkbenchState, writeWorkbenchState, readTerminalStorage, writeTerminalStorage } from './terminal-workspace-state.js'
import { useSshLocale } from './use-ssh-locale.js'
import { canSubscribeActivity, currentSession } from './current-session.js'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { createHostMentionSource } from './host-mention-source.js'
import { t } from './i18n.js'
import { bindHostLocale, type HostLocale } from './ssh-locale-binding.js'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { SshActivityPanel, type ActivityController, type ActivityViewMode } from './activity-panel.js'
import { disposeActivityTerminalViews } from './activity-terminal.js'
import adaptiveUiCss from './adaptive-workspace.css'
import borderGlowCss from './border-glow.css'
import { useBorderGlowSurface } from './border-glow.js'
import interactiveSurfacesCss from './interactive-surfaces.css'
import activitySurfaceCss from './activity-surface.css'
import { activatePluginWorkspace, observePluginWorkspace } from './workspace-ownership.js'
import {
  IconChevronDownOutlineRegular as IconChevronDownOutline14, IconCloseOutlineRegular as IconCloseOutline16, IconDataOutlineRegular as IconDataOutline16,
  IconEditOutlineRegular as IconEditOutline16, IconPanelLeftOutlineRegular as IconPanelLeftOutline16, IconPlusOutlineRegular as IconPlusOutline16,
  IconStopFillRegular as IconStopFill16, IconTrashOutlineRegular as IconTrashOutline16, IconChevronLeftOutlineRegular as IconChevronLeftOutline14,
  IconUserOutlineRegular as IconUserOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import xtermCss from '@xterm/xterm/css/xterm.css'
import cssText from './client.css'
import dialogCss from './dialog.css'
import interactionThemeCss from './interaction-theme.css'
import controlSurfacesCss from './control-surfaces.css'
import remoteWorkspaceCss from './remote-workspace-tree.css'
import hostWorkbenchCss from './host-workbench.css'
import {
  activityEventStreamUrl, api, initializeTransferPreferences, loadForwards, loadFtpProfiles, loadInjection, loadProfiles, loadProxyEntries, loadVaultEntries, moveProfileToGroup,
  profileAddress,
  type ForwardStatus, type ForwardView, type FtpProfileView,
  saveSessionAccess, type InjectionView, type ProfileView, type ProxyEntryView, type RemoteProjectView, type TerminalOpenedEvent, type VaultEntryView,
} from './client-api.js'
import { WorkspaceTopAnchor } from './sidebar-anchor.js'
import { refreshWorkspace, useWorkspaceRefresh } from './use-workspace-refresh.js'
import { GroupProxyEditor } from './group-proxy-editor.js'
import type { GroupProxy } from './domain.js'
import { SettingsPane } from './settings-pane.js'
import { SyncPane } from './sync-panel.js'
import syncCss from './sync-panel.css'
import { CommandsPanel } from './commands-panel.js'
import workbenchPagesCss from './workbench-pages.css'
import { RemoteWorkspaceTree, type RemoteTarget } from './remote-workspace-tree.js'
import { emptyAccess, useSessionAccess } from './session-access.js'
import { subscribeSessionAccess } from './session-access-channel.js'
import { sessionRemotes } from './session-remotes.js'
import { VaultPasswordDialog } from './vault-password-dialog.js'
import { HostSelect } from './host-select.js'
import { Dialog, Field, PasswordInput, Segment, ServerGlyph, errorMessage } from './ui-components.js'
import { useConfirmationDialog } from './confirmation-dialog.js'
import { ProfileDeleteDialog, ProfileEditor } from './profile-editor.js'
import { FileTransferWorkspace } from './file-transfer-workspace.js'
import fileTransferCss from './file-transfer-workspace.css'
import { createDockedPanel, supportsDockedPanels } from './docked-panel-compat.js'
import { registerMainPanel, type WorkspaceProps } from './main-panel-compat.js'
import { dismissWorkbenchSidebar, observeActiveTab, observeWorkbenchClearance } from './workbench-layout.js'

const PLUGIN_ID = '@lemoncat7/dsh-ssh'
const STYLE_ID = `${PLUGIN_ID}/client`
const SIDEBAR_REMOTE_LIMIT = 3
const WORKBENCH_PAGE_KEY = 'dsh-ssh:page:v3'
type SidebarActionProps = PropsRuntime<'sidebar.footer.action'>

interface RemoteController {
  open(profileId?: string): void
  toggle(): void
  close(): void
  isOpen(): boolean
  selected(): string | undefined
  subscribe(listener: () => void): () => void
  createProjectSession(workspaceId: string, project: RemoteProjectView, permission: InjectionView['permission'], requireCommandApproval: boolean): Promise<string>
}

export const inject = ['slots', 'layout', 'sessions', 'workspaces', 'uiWorkspace']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => { void initializeTransferPreferences().catch(() => {}); return () => {} }, 'dsh-ssh: shared transfer preferences')
  ctx.inject(['locale'], child => {
    child.effect(() => bindHostLocale(child.get('locale') as HostLocale), 'dsh-ssh: display language')
  })
  ctx.effect(installStyles, 'dsh-ssh: styles')
  ctx.effect(() => () => { disposeTerminalViews(); disposeActivityTerminalViews() }, 'dsh-ssh: retained terminal views')
  const docked = supportsDockedPanels(ctx)
  const activityController = createActivityController(ctx)
  const controller = createController(ctx, () => { if (!docked) activityController.close() })
  ctx.inject(['inputTriggers'], child => {
    child.effect(() => child.inputTriggers.registerSource(createHostMentionSource(id => controller.open(id))), 'dsh-ssh: @ saved hosts')
  })
  ctx.effect(() => observePluginWorkspace(PLUGIN_ID, () => { controller.close(); if (!docked) activityController.close() }), 'dsh-ssh: exclusive workspace')
  ctx.effect(() => () => { controller.close(); activityController.dispose() }, 'dsh-ssh: workspace lifecycle')
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'ssh-remote', order: -100,
  }, props => <WorkspaceTopAnchor id="ssh-remote" order={-100}><RemoteSidebar
    {...props}
    controller={controller}
    activityController={activityController}
    collapseSidebar={() => ctx.layout.toggleSidebar()}
  /></WorkspaceTopAnchor>))
}

function createController(ctx: ClientContext, beforeOpen: () => void): RemoteController {
  const runtime = ctx as unknown as { sessions: ISessions; workspaces: IWorkspaces }
  const listeners = new Set<() => void>()
  let selected: string | undefined
  let dispose: (() => void) | undefined
  const notify = (): void => { for (const listener of listeners) listener() }
  const controller: RemoteController = {
    open(profileId) {
      beforeOpen()
      if (dispose === undefined || profileId !== undefined) selected = profileId
      if (dispose === undefined) {
        activatePluginWorkspace(PLUGIN_ID)
        dispose = registerMainPanel(ctx, PLUGIN_ID, -2, props => (
          <RemoteWorkspace {...props} controller={controller} />
        ), () => controller.close())
      }
      notify()
    },
    toggle() { if (dispose === undefined) controller.open(); else controller.close() },
    close() { if (dispose === undefined) return; const current = dispose; dispose = undefined; selected = undefined; current(); notify() },
    isOpen: () => dispose !== undefined,
    selected: () => selected,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async createProjectSession(workspaceId, project, permission, requireCommandApproval) {
      const sessionId = await runtime.sessions.create({ workspaceId: workspaceId as WorkspaceId })
      await saveSessionAccess({ ...emptyAccess(String(sessionId)), profileIds: [project.profileId], permission, requireCommandApproval, workingDirectories: { [project.profileId]: project.path }, workingProjectIds: { [project.profileId]: project.id } })
      ctx.uiWorkspace.openSession(sessionId)
      return String(sessionId)
    },
  }
  return controller
}

function createActivityController(ctx: ClientContext): ActivityController {
  if (supportsDockedPanels(ctx)) return createDockedActivityController(ctx)
  const runtime = ctx as unknown as { sessions: ISessions }
  const listeners = new Set<() => void>()
  const states = new Map<string, { open: boolean; selectedProfileId?: string; requestedView: ActivityViewMode }>()
  let currentSessionId = normalizeSessionId(currentSession(runtime.sessions.list.getSnapshot()))
  let mountedSessionId: string | undefined
  let restoreFrame: number | undefined
  let dispose: (() => void) | undefined
  const notify = (): void => { for (const listener of listeners) listener() }
  const cancelRestore = (): void => {
    if (restoreFrame === undefined) return
    window.cancelAnimationFrame(restoreFrame)
    restoreFrame = undefined
  }
  const unmount = (): boolean => {
    if (dispose === undefined) return false
    const current = dispose
    dispose = undefined
    mountedSessionId = undefined
    current()
    return true
  }
  const mount = (targetSessionId: string, openDetails = true): void => {
    if (mountedSessionId === targetSessionId && dispose !== undefined) return
    unmount()
    mountedSessionId = targetSessionId
    dispose = ctx.slots.register({ name: 'details', priority: -2 }, props => (
      <SshActivityPanel key={String(props.sessionId)} {...props} controller={controller} />
    ))
    if (openDetails) ctx.layout.openDetails()
  }
  const syncCurrentSession = (): void => {
    const snapshot = runtime.sessions.list.getSnapshot()
    const nextSessionId = normalizeSessionId(currentSession(snapshot))
    if (nextSessionId === currentSessionId) return
    cancelRestore()
    const wasMounted = unmount()
    currentSessionId = nextSessionId
    if (nextSessionId !== undefined && states.get(nextSessionId)?.open === true) {
      mount(nextSessionId, false)
      // DSH intentionally closes details in AppFrame's layout effect whenever
      // the selected session changes. Restore only after that commit, and only
      // if the same session still owns an open SSH panel.
      restoreFrame = window.requestAnimationFrame(() => {
        restoreFrame = undefined
        if (currentSessionId === nextSessionId && mountedSessionId === nextSessionId && states.get(nextSessionId)?.open === true) ctx.layout.openDetails()
      })
    } else if (wasMounted) ctx.layout.closeDetails()
    notify()
  }
  const controller: ActivityController = {
    open(sessionId, profileId, view) {
      const previous = states.get(sessionId)
      const nextView = view ?? (profileId === undefined ? previous?.requestedView ?? 'local-directory' : 'remote-directory')
      const selectedProfileId = profileId ?? previous?.selectedProfileId
      states.set(sessionId, { open: true, ...(selectedProfileId === undefined ? {} : { selectedProfileId }), requestedView: nextView })
      activatePluginWorkspace(PLUGIN_ID)
      if (sessionId === currentSessionId) { cancelRestore(); mount(sessionId); ctx.layout.openDetails() }
      notify()
    },
    toggle(sessionId) {
      if (states.get(sessionId)?.open === true) return controller.close(sessionId)
      controller.open(sessionId)
    },
    close(sessionId) {
      const targetSessionId = sessionId ?? currentSessionId
      if (targetSessionId === undefined) return
      const previous = states.get(targetSessionId)
      if (previous !== undefined) states.set(targetSessionId, { ...previous, open: false })
      if (targetSessionId === currentSessionId) {
        cancelRestore()
        if (unmount()) ctx.layout.closeDetails()
      }
      notify()
    },
    isOpen: sessionId => states.get(sessionId)?.open === true,
    selected: sessionId => states.get(sessionId)?.selectedProfileId,
    requestedView: sessionId => states.get(sessionId)?.requestedView,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    dispose() {
      disposeSelection()
      cancelRestore()
      unmount()
      states.clear()
      listeners.clear()
    },
  }
  const disposeSelection = runtime.sessions.list.subscribe(syncCurrentSession)
  return controller
}

function normalizeSessionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function createDockedActivityController(ctx: ClientContext): ActivityController {
  const states = new Map<string, { profileId: string | undefined; view: ActivityViewMode }>()
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  const panel = createDockedPanel(ctx, '@lemoncat7/dsh-ssh/activity', () => t("activity-panel.sshActivity"),
    props => <SshActivityPanel key={String(props.sessionId)} {...props} controller={controller} />, notify)
  const controller: ActivityController = {
    open(sessionId, profileId, view) {
      states.set(sessionId, { profileId: profileId ?? states.get(sessionId)?.profileId,
        view: view ?? (profileId === undefined ? states.get(sessionId)?.view ?? 'local-directory' : 'remote-directory') })
      panel.open(sessionId)
    },
    toggle(sessionId) { if (panel.isOpen(sessionId)) controller.close(sessionId); else controller.open(sessionId) },
    close(sessionId) {
      const target = sessionId ?? normalizeSessionId(currentSession((ctx.sessions as unknown as ISessions).list.getSnapshot()))
      if (target !== undefined) panel.close(target)
    },
    isOpen: panel.isOpen,
    selected: sessionId => states.get(sessionId)?.profileId,
    requestedView: sessionId => states.get(sessionId)?.view,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() { panel.dispose(); states.clear(); listeners.clear() },
  }
  return controller
}

function RemoteSidebar(props: SidebarActionProps & { controller: RemoteController; activityController: ActivityController; collapseSidebar(): void }): JSX.Element {
  useSshLocale()
  const sessionId = props.useSessions((state: SessionListState) => currentSession(state))
  const currentSessionId = sessionId === undefined ? undefined : String(sessionId)
  const [profiles, setProfiles] = useState<ProfileView[]>([])
  const [ftpProfiles, setFtpProfiles] = useState<FtpProfileView[]>([])
  const [injection, setInjection] = useState<InjectionView | null>(null)
  const sidebarSession = useRef(currentSessionId)
  sidebarSession.current = currentSessionId
  const sidebarGeneration = useRef(0)
  const sidebarAccessVersion = useRef(0)
  const [open, setOpen] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const remoteOpen = useSyncExternalStore(props.controller.subscribe, props.controller.isOpen)
  const activityOpen = useSyncExternalStore(
    props.activityController.subscribe,
    () => currentSessionId !== undefined && props.activityController.isOpen(currentSessionId),
  )
  useEffect(() => subscribeSessionAccess(value => {
    if (value.sessionId === currentSessionId) { sidebarAccessVersion.current++; setInjection(value) }
  }), [currentSessionId])
  const refreshSidebar = useCallback(async (): Promise<boolean> => {
    const id = sidebarSession.current, generation = ++sidebarGeneration.current, accessVersion = sidebarAccessVersion.current
    // Independent reads must not waterfall; a previous session must not win
    // a race and overwrite the current session's mount information.
    try {
      const [next, ftp, access] = await Promise.all([loadProfiles(), loadFtpProfiles(), id === undefined ? Promise.resolve(null) : loadInjection(id)])
      if (id !== sidebarSession.current || generation !== sidebarGeneration.current) return false
      setProfiles(next)
      setFtpProfiles(ftp)
      if (accessVersion === sidebarAccessVersion.current) setInjection(access)
      return true
    } catch { return false }
  }, [])
  useEffect(() => {
    void refreshSidebar()
    return () => { sidebarGeneration.current++ }
  }, [currentSessionId, remoteOpen, refreshSidebar])
  useWorkspaceRefresh(refreshSidebar)
  const availableProfiles = currentSessionId === undefined ? [] : sessionRemotes(injection?.sessionId === currentSessionId ? injection : null, profiles, ftpProfiles)
  const hasMore = availableProfiles.length > SIDEBAR_REMOTE_LIMIT
  useEffect(() => { setShowAll(false) }, [currentSessionId])
  useEffect(() => { if (!hasMore || !open) setShowAll(false) }, [hasMore, open])
  useEffect(() => {
    if (currentSessionId === undefined || !canSubscribeActivity(currentSessionId, injection)) return
    const source = new EventSource(activityEventStreamUrl(currentSessionId))
    const opened = (raw: Event): void => {
      const event = parseTerminalOpenedEvent(raw)
      if (event === undefined || event.sessionId !== currentSessionId || sidebarSession.current !== currentSessionId) return
      props.activityController.open(currentSessionId, event.profileId, 'terminals')
    }
    source.addEventListener('terminal-opened', opened)
    return () => {
      source.removeEventListener('terminal-opened', opened)
      source.close()
    }
  }, [currentSessionId, injection?.sessionId, injection?.permission, props.activityController])
  const openActivity = (profileId?: string): void => {
    if (currentSessionId === undefined) return
    props.controller.close()
    props.activityController.open(currentSessionId, profileId, profileId === undefined ? 'local-directory' : 'remote-directory')
  }
  const toggleActivity = (): void => {
    if (currentSessionId === undefined) return
    if (activityOpen) props.activityController.close(currentSessionId)
    else { props.controller.close(); props.activityController.open(currentSessionId) }
  }
  const openWorkspace = (event: MouseEvent<HTMLButtonElement>): void => {
    dismissWorkbenchSidebar(event.currentTarget, props.collapseSidebar)
    props.controller.open()
  }

  if (!props.wide) {
    return <section className="dsh-ssh-sidebar is-rail">
      <button type="button" data-ssh-interactive="choice" className={`dsh-ssh-rail-button${activityOpen ? ' is-active' : ''}`} title={currentSessionId === undefined ? t("client.openASessionToSeeTheSshSidebar") : activityOpen ? t("client.collapseSshSidebar") : t("client.expandSshSidebar")} aria-label={activityOpen ? t("client.collapseSshSidebar") : t("client.expandSshSidebar")} aria-pressed={activityOpen} disabled={currentSessionId === undefined} onClick={toggleActivity}><ServerGlyph /></button>
    </section>
  }
  return <section className="dsh-ssh-sidebar">
    <div className="dsh-ssh-sidebar-heading">
      <button type="button" className="dsh-ssh-sidebar-title" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className="dsh-ssh-disclosure" data-open={open}><IconChevronDownOutline14 size={14} /></span><span>{t("client.theRemote")}</span>
      </button>
      <button type="button" data-ssh-interactive="choice" className={`dsh-ssh-icon-button${activityOpen ? ' is-active' : ''}`} aria-label={activityOpen ? t("client.collapseSshSidebar") : t("client.expandSshSidebar")} title={currentSessionId === undefined ? t("client.openASessionToSeeTheSshSidebar") : activityOpen ? t("client.collapseSshSidebar") : t("client.expandSshSidebar")} aria-pressed={activityOpen} disabled={currentSessionId === undefined} onClick={toggleActivity}><IconPanelLeftOutline16 size={16} className="dsh-ssh-panel-right-icon" /></button>
    </div>
    {open && <div className="dsh-ssh-sidebar-list">
      <button type="button" className="dsh-ssh-sidebar-panel" onClick={openWorkspace}><ServerGlyph /><span>{t("client.sshPanel")}</span></button>
      {currentSessionId === undefined ? <p className="dsh-ssh-sidebar-note">{t("client.availableRemotesAppearOnceASessionIsOpen")}</p>
        : availableProfiles.length === 0 ? <p className="dsh-ssh-sidebar-note">{t("client.noRemotesGrantedToThisSession")}</p>
          : (showAll ? availableProfiles : availableProfiles.slice(0, SIDEBAR_REMOTE_LIMIT)).map(profile => <button type="button" data-ssh-interactive="choice" aria-pressed={activityOpen && props.activityController.selected(currentSessionId) === profile.id} className={`dsh-ssh-sidebar-row${activityOpen && props.activityController.selected(currentSessionId) === profile.id ? ' is-active' : ''}`} key={profile.id} onClick={() => openActivity(profile.id)}>
            <span className="dsh-ssh-status-dot is-injected" aria-hidden="true" />
            <span className="dsh-ssh-sidebar-copy"><strong>{profile.name}</strong><small>{profile.host}</small></span>
            <span className="dsh-ssh-injected-mark">{profile.kind === 'ftp' ? profile.protocol === 'ftp' ? 'FTP' : 'FTPS' : t("client.mounted")}</span>
          </button>)}
      {hasMore && <button type="button" className="dsh-ssh-sidebar-more" aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
        <IconChevronDownOutline14 size={14} />
        {showAll ? t('ui-components.collapse') : t('client.showMoreRemotes', [availableProfiles.length - SIDEBAR_REMOTE_LIMIT])}
      </button>}
    </div>}
  </section>
}

function RemoteWorkspace(props: WorkspaceProps & { controller: RemoteController }): JSX.Element {
  const locale = useSshLocale()
  const tabsRef = useRef<HTMLElement>(null)
  const toolbarGlow = useBorderGlowSurface<HTMLElement>()
  useLayoutEffect(() => {
    const toolbar = toolbarGlow.ref.current
    if (toolbar) return observeWorkbenchClearance(toolbar)
  }, [toolbarGlow.ref])
  const sessionId = props.useSessions((state: SessionListState) => currentSession(state))
  const workspaceList = props.useWorkspaces((state: WorkspaceSnapshot) => state)
  const [profiles, setProfiles] = useState<ProfileView[]>([])
  const [vaultEntries, setVaultEntries] = useState<VaultEntryView[]>([])
  const [proxyEntries, setProxyEntries] = useState<ProxyEntryView[]>([])
  const [groupProxies, setGroupProxies] = useState<GroupProxy[]>([])
  const [editingGroup, setEditingGroup] = useState<string | null>(null)
  const [ftpProfiles, setFtpProfiles] = useState<FtpProfileView[]>([])
  const scope = String(sessionId ?? 'no-session')
  const remembered = useMemo(() => readWorkbenchState(scope), [scope])
  const [selection, setSelection] = useState<{ scope: string; target: RemoteTarget | null }>(() => {
    const profileId = props.controller.selected()
    return { scope, target: profileId && remembered.target?.profileId !== profileId ? { profileId, path: '~' } : remembered.target }
  })
  const target = selection.scope === scope ? selection.target : remembered.target
  const setTarget = useCallback((target: RemoteTarget) => setSelection({ scope, target }), [scope])
  useEffect(() => { writeWorkbenchState(scope, remembered.hosts, target) }, [scope, remembered.hosts, target])
  type Page = 'hosts' | 'workspace' | 'transfer' | 'forwards' | 'vault' | 'proxies' | 'settings' | 'sync' | 'commands'
  const [view, setView] = useState<Page>(() => {
    const stored = readTerminalStorage(WORKBENCH_PAGE_KEY) ?? readTerminalStorage('dsh-ssh:page:v2:' + scope)
    return ['hosts', 'workspace', 'transfer', 'forwards', 'vault', 'proxies', 'settings', 'sync', 'commands'].includes(stored) ? stored : 'hosts'
  })
  useEffect(() => { writeTerminalStorage(WORKBENCH_PAGE_KEY, view) }, [view])
  useLayoutEffect(() => {
    if (tabsRef.current) return observeActiveTab(tabsRef.current)
  }, [view, locale])
  const [openRequest, setOpenRequest] = useState<OpenTerminalRequest>()
  const openSerial = useRef(0)
  const openTerminal = (next: RemoteTarget): void => { setTarget(next); setOpenRequest({ serial: ++openSerial.current, target: next }); setView('workspace') }
  const [syncMounted, setSyncMounted] = useState(view === 'sync')
  const [transferMounted, setTransferMounted] = useState(view === 'transfer')
  const [deskMounted, setDeskMounted] = useState(view === 'workspace')
  const [catalogueMounted, setCatalogueMounted] = useState(view === 'hosts')
  useEffect(() => {
    if (view === 'workspace') setDeskMounted(true)
    if (view === 'hosts') setCatalogueMounted(true)
  }, [view])
  const [editing, setEditing] = useState<ProfileView | 'new'>()
  const [deleting, setDeleting] = useState<ProfileView>()
  const [refreshKey, setRefreshKey] = useState(0)
  const [error, setError] = useState<string>()
  const access = useSessionAccess(sessionId === undefined ? undefined : String(sessionId))
  const refreshGeneration = useRef(0)
  const refreshing = useRef<Promise<boolean | void>>()
  const refresh = useCallback((fresh = false): Promise<boolean | void> => {
    if (!fresh && refreshing.current) return refreshing.current
    const generation = ++refreshGeneration.current
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)
    const operation = (async (): Promise<boolean | void> => { try {
      const options = { signal: controller.signal, cache: 'no-store' as const }
      const profilesReady = api<ProfileView[]>('/profiles', options).then(next => {
        if (generation !== refreshGeneration.current) return
        setProfiles(next)
      })
      const [, ftp, credentials, proxies, groups] = await Promise.all([profilesReady, api<FtpProfileView[]>('/ftp-profiles', options), api<VaultEntryView[]>('/vault', options), api<ProxyEntryView[]>('/proxies', options), api<GroupProxy[]>('/group-proxies', options)])
      if (generation !== refreshGeneration.current) return false
      setFtpProfiles(ftp)
      setVaultEntries(credentials)
      setProxyEntries(proxies)
      setGroupProxies(groups)
      setError(undefined)
    } catch (reason) { if (generation === refreshGeneration.current) setError(message(reason)); return false }
    finally { clearTimeout(timeout) } })()
    refreshing.current = operation
    void operation.finally(() => { if (refreshing.current === operation) refreshing.current = undefined })
    return operation
  }, [])
  useEffect(() => props.controller.subscribe(() => {
    const next = props.controller.selected()
    if (next !== undefined) setTarget({ profileId: next, path: target?.profileId === next ? target.path : '~' })
  }), [props.controller, setTarget, target])
  useEffect(() => { void refresh(true) }, [refresh, refreshKey])
  useWorkspaceRefresh(async () => {
    const [result] = await Promise.all([refresh(), access.refresh()])
    return result
  })
  const selected = profiles.find(item => item.id === target?.profileId)
  useEffect(() => {
    if (selected || access.loading || profiles.length === 0) return
    const mounted = profiles.find(profile => access.value?.profileIds.includes(profile.id)) ?? profiles[0]
    if (mounted) setTarget({ profileId: mounted.id, path: access.value?.workingDirectories[mounted.id] ?? '~' })
  }, [access.loading, access.value, profiles, selected, setTarget])
  const currentWorkspaceId = workspaceList.items.find((item: WorkspaceView) => sessionId !== undefined && item.sessionIds.includes(sessionId))?.workspaceId
  const subtitle = view === 'workspace' ? t('desk.openTerminals') : view === 'transfer' ? 'FTP · FTPS · SFTP'
    : selected === undefined ? t("client.selectAHost") : `${selected.username}@${selected.host}`
  const toolbar = <header ref={toolbarGlow.ref} onPointerMove={toolbarGlow.onPointerMove} onPointerLeave={toolbarGlow.onPointerLeave} className="dsh-ssh-toolbar dsh-ssh-border-surface">
      <div className="dsh-ssh-brand">
        <button type="button" className="dsh-ssh-icon-button" aria-label={t("client.backToSession")} title={t("client.backToSession")} onClick={() => props.controller.close()}><IconChevronLeftOutline14 size={15} /></button>
        <span className="dsh-ssh-brand-glyph"><ServerGlyph /></span>
        <span><strong>{t("client.sshWorkbench")}</strong><small title={subtitle}>{subtitle}</small></span>
      </div>
      <nav ref={tabsRef} className="dsh-ssh-segments" role="tablist" aria-label={t("client.sshWorkbenchView")}>
        <Segment active={view === 'hosts'} onClick={() => setView('hosts')}>{t('remote-workspace-tree.hostsProjects')}</Segment>
        <Segment active={view === 'workspace'} onClick={() => setView('workspace')}>{t("client.terminalsFiles")}</Segment>
        <Segment active={view === 'transfer'} onClick={() => { setTransferMounted(true); setView('transfer') }}>{t("client.fileTransfer")}</Segment>
        <Segment active={view === 'commands'} onClick={() => setView('commands')}>{t("client.savedCommands")}</Segment>
        <Segment active={view === 'forwards'} onClick={() => setView('forwards')}>{t("client.portForwarding")}</Segment>
        <Segment active={view === 'vault'} onClick={() => setView('vault')}>{t("client.credentialVault")}</Segment>
        <Segment active={view === 'proxies'} onClick={() => setView('proxies')}>{t("client.proxyVault")}</Segment>
        <Segment active={view === 'sync'} onClick={() => { setSyncMounted(true); setView('sync') }}>{t("sync.title")}</Segment>
        <Segment active={view === 'settings'} onClick={() => setView('settings')}>{t("client.settings")}</Segment>
      </nav>
    </header>
  const notice = error && <div className="dsh-ssh-banner is-error" role="alert"><span>{error}</span><button onClick={() => setError(undefined)} aria-label={t("client.close")}><IconCloseOutline16 size={16} /></button></div>
  const catalogue = <RemoteWorkspaceTree key={scope} catalogue active={view === 'hosts'} onOpen={openTerminal} onDeleteProfile={setDeleting}
        profiles={profiles}
        groupConfigs={groupProxies}
        onGroupProxy={setEditingGroup}
        access={access.value}
        accessLoading={access.loading}
        accessSaving={access.saving}
        accessError={access.error}
        workspaces={workspaceList.items}
        currentWorkspaceId={currentWorkspaceId === undefined ? undefined : String(currentWorkspaceId)}
        recentWorkspaceId={workspaceList.recentWorkspaceId === undefined ? undefined : String(workspaceList.recentWorkspaceId)}
        selected={target}
        onSelect={setTarget}
        onProfiles={access.setProfiles}
        onMountMode={access.setMountMode}
        onToggleProject={access.toggleProject}
        onProjectsChanged={access.refresh}
        onDirectory={(profileId, path, projectId) => {
          access.setDirectory(profileId, path, projectId)
          if (path !== undefined) setTarget({ profileId, path, ...(projectId === undefined ? {} : { projectId }) })
        }}
        onPermission={access.setPermission}
        onApproval={access.setRequireCommandApproval}
        onCreateSession={async (project, workspaceId) => {
          const defaults = await api<{ permission: 'exec' | 'terminal'; requireCommandApproval: boolean }>('/session-defaults')
          await props.controller.createProjectSession(workspaceId, project, defaults.permission, defaults.requireCommandApproval)
        }}
        onNewProfile={() => setEditing('new')}
        onNewGroup={() => setEditingGroup('')}
        onEditProfile={setEditing}
        onMoveProfile={async (profile, group) => { await moveProfileToGroup(profile.id, group); await refresh(true) }}
      />
  return <main className="dsh-ssh-workspace dsh-ssh-workspace-v2">
    {toolbar}{notice}
    <section className="dsh-ssh-page-body">
      <div hidden={view !== 'hosts'} className="dsh-ssh-catalogue-page">{(view === 'hosts' || catalogueMounted) && catalogue}</div>
      <div hidden={view !== 'workspace'} className="dsh-ssh-desk-page">{(view === 'workspace' || deskMounted) && <TerminalDesk legacyScope={scope} profiles={profiles} active={view === 'workspace'} request={openRequest} onManage={() => setView('hosts')} />}</div>
      <div className="dsh-ssh-tool-page" hidden={view === 'hosts' || view === 'workspace' || view === 'transfer'}><div className="dsh-ssh-tool-card dsh-ssh-scroll-surface">
      {view === 'commands' && <CommandsPanel />}
      {view === 'vault' && <VaultPane entries={vaultEntries} onChanged={() => setRefreshKey(value => value + 1)} />}
      {view === 'proxies' && <ProxyPane entries={proxyEntries} onChanged={() => setRefreshKey(value => value + 1)} />}
      {view === 'settings' && <SettingsPane />}
      {view === 'forwards' && <ForwardPane profiles={profiles} />}
      {syncMounted && <div className="dsh-ssh-persistent-page" hidden={view !== 'sync'}><SyncPane active={view === 'sync'} /></div>}
      </div></div>
      {transferMounted && <div className="dsh-ssh-persistent-page" hidden={view !== 'transfer'}><FileTransferWorkspace ftpProfiles={ftpProfiles} vaultEntries={vaultEntries} proxyEntries={proxyEntries} access={access} onProfilesChanged={() => setRefreshKey(value => value + 1)} /></div>}
    </section>
    {editingGroup !== null && <GroupProxyEditor key={editingGroup || 'new-group'} name={editingGroup || undefined} value={groupProxies.find(group => group.name === editingGroup)} proxies={proxyEntries} onClose={() => setEditingGroup(null)} onSaved={() => { setEditingGroup(null); setRefreshKey(value => value + 1) }} />}
    {editing !== undefined && <ProfileEditor profile={editing === 'new' ? undefined : editing} profiles={profiles} groups={groupProxies.map(group => group.name)} vaultEntries={vaultEntries} proxyEntries={proxyEntries} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); setRefreshKey(value => value + 1) }} />}
    {deleting !== undefined && <ProfileDeleteDialog profile={deleting} dependents={profiles.filter(profile => profile.id !== deleting.id && profile.proxy.type === 'jump' && profile.proxy.profileIds.includes(deleting.id))} onClose={() => setDeleting(undefined)} onDeleted={() => { setDeleting(undefined); setEditing(undefined); setRefreshKey(value => value + 1) }} />}
  </main>
}

function ForwardPane({ profiles }: { profiles: ProfileView[] }): JSX.Element {
  useSshLocale()
  const [profileId, setProfileId] = useState('')
  const profilesById = useMemo(() => new Map(profiles.map(profile => [profile.id, profile])), [profiles])
  const selected = profilesById.get(profileId)
  const [rules, setRules] = useState<ForwardView[]>([])
  const [statuses, setStatuses] = useState<ForwardStatus[]>([])
  const statusesById = useMemo(() => new Map(statuses.map(status => [status.ruleId, status])), [statuses])
  const [editing, setEditing] = useState<ForwardView | 'new'>()
  const { confirm, confirmation } = useConfirmationDialog()
  const [error, setError] = useState<string>()
  const refresh = useCallback(async () => { try { const result = await loadForwards(); setRules(result.rules); setStatuses(result.statuses) } catch (reason) { setError(message(reason)) } }, [])
  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      await refresh()
      if (!disposed) timer = window.setTimeout(() => { void poll() }, document.visibilityState === 'hidden' ? 15000 : 4000)
    }
    void poll()
    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [refresh])
  const visible = selected ? rules.filter(rule => rule.profileId === selected.id) : rules
  const action = async (id: string, name: 'start' | 'stop'): Promise<void> => { try { await api(`/forwards/${id}/${name}`, { method: 'POST', body: '{}' }); await refresh() } catch (reason) { setError(message(reason)) } }
  const remove = (id: string): void => {
    const rule = rules.find(item => item.id === id)
    if (!rule) return
    confirm({ title: t('client.delete2', [rule.name]), description: forwardSummary(rule, statusesById.get(id)), onConfirm: async () => { await api(`/forwards/${id}`, { method: 'DELETE' }); await refresh() } })
  }
  return <div className="dsh-ssh-forward-pane">
    {confirmation}
    <label className="dsh-ssh-page-target"><span>{t('client.host')}</span><HostSelect profiles={profiles} value={selected?.id ?? ''} onChange={setProfileId} emptyLabel={t('forwards.allHosts')} /></label>
    <div className="dsh-ssh-page-tools"><p className="dsh-ssh-page-hint">{t("client.localRemoteAndDynamicSocks5")}</p><button className="dsh-ssh-primary-button" disabled={profiles.length === 0} onClick={() => setEditing('new')}><IconPlusOutline16 size={16} />{t("client.newRule")}</button></div>
    {error && <p className="dsh-ssh-inline-error">{error}</p>}
    <div className="dsh-ssh-forward-list">
      {visible.length === 0 ? <div className="dsh-ssh-table-empty">{selected ? t("client.thisHostHasNoPortForwardingRulesYet") : t('forwards.noRules')}</div> : visible.map(rule => {
        const status = statusesById.get(rule.id)
        return <article className="dsh-ssh-forward-row" key={rule.id}>
          <span className={`dsh-ssh-forward-kind is-${rule.kind}`}>{rule.kind === 'local' ? 'L' : rule.kind === 'remote' ? 'R' : 'D'}</span>
          <span className="dsh-ssh-forward-copy"><strong>{rule.name}</strong>{!selected && <small>{profilesById.get(rule.profileId)?.name ?? rule.profileId}</small>}<small>{forwardSummary(rule, status)}</small></span>
          <span className={`dsh-ssh-state-label is-${status?.state ?? 'stopped'}`}>{forwardState(status)}</span>
          <span className="dsh-ssh-forward-actions">
            <button className="dsh-ssh-icon-button" onClick={() => setEditing(rule)} aria-label={t("client.edit")}><IconEditOutline16 size={16} /></button>
            {status?.state === 'running' ? <button className="dsh-ssh-icon-button" onClick={() => { void action(rule.id, 'stop') }} aria-label={t("client.stop")}><IconStopFill16 size={16} /></button>
              : <button className="dsh-ssh-small-primary" onClick={() => { void action(rule.id, 'start') }}>{t("client.start")}</button>}
            <button className="dsh-ssh-icon-button is-danger" onClick={() => { void remove(rule.id) }} aria-label={t("client.delete")}><IconTrashOutline16 size={16} /></button>
          </span>
        </article>
      })}
    </div>
    {editing !== undefined && <ForwardEditor profile={selected} value={editing === 'new' ? undefined : editing} profiles={profiles} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); void refresh() }} />}
  </div>
}

function VaultPane({ entries, onChanged }: { entries: VaultEntryView[]; onChanged(): void }): JSX.Element {
  useSshLocale()
  const [revealing, setRevealing] = useState<VaultEntryView>()
  const [editing, setEditing] = useState<VaultEntryView | 'new'>()
  const { confirm, confirmation } = useConfirmationDialog()
  const remove = (entry: VaultEntryView): void => confirm({
    title: t("client.delete2", [entry.name]),
    description: t("client.deleteTheCredentialVaultEntryThisActionCannotBe", [entry.name]),
    onConfirm: async () => { await api(`/vault/${entry.id}`, { method: 'DELETE' }); onChanged() },
  })
  return <div className="dsh-ssh-vault-pane">
    <div className="dsh-ssh-page-tools"><p className="dsh-ssh-page-hint">{t("client.keepCommonAccountsInOnePlaceConnectionConfigsOnly")}</p><button type="button" className="dsh-ssh-primary-button" onClick={() => setEditing('new')}><IconPlusOutline16 size={16} />{t("client.newCredential")}</button></div>
    {confirmation}
    {entries.length === 0 ? <div className="dsh-ssh-vault-empty"><span><IconUserOutline16 size={20} /></span><strong>{t("client.noSavedCredentialsYet")}</strong><p>{t("client.passwordsAndPrivateKeysAreStoredOnlyInThe")}</p><button type="button" className="dsh-ssh-secondary-button" onClick={() => setEditing('new')}><IconPlusOutline16 size={15} />{t("client.addCredential")}</button></div>
      : <div className="dsh-ssh-vault-list">{entries.map(entry => <article className="dsh-ssh-vault-row" key={entry.id}><span className="dsh-ssh-vault-glyph"><IconUserOutline16 size={16} /></span><span><strong>{entry.name}</strong><small>{entry.username} · {entry.authType === 'password' ? t("client.password") : t("client.privateKey")}</small></span><span className={`dsh-ssh-vault-state${entry.credential.configured ? ' is-ready' : ''}`}>{entry.credential.configured ? t("client.available") : t("client.missingCredentials")}</span><small>{entry.references}  {t("client.connections")}</small><span className="dsh-ssh-vault-actions">{entry.authType === 'password' && entry.credential.fields.includes('password') && <button type="button" className="dsh-ssh-secondary-button" aria-label={t('vault-password.openFor', [entry.name])} onClick={() => setRevealing(entry)}>{t('client.password')}</button>}<button type="button" className="dsh-ssh-icon-button" aria-label={t("client.edit2", [entry.name])} onClick={() => setEditing(entry)}><IconEditOutline16 size={16} /></button><button type="button" className="dsh-ssh-icon-button is-danger" disabled={entry.references > 0} aria-label={t("client.delete2", [entry.name])} title={entry.references > 0 ? t("client.stillInUseByConnections") : t("client.deleteCredential")} onClick={() => { void remove(entry) }}><IconTrashOutline16 size={16} /></button></span></article>)}</div>}
    {revealing && <VaultPasswordDialog key={revealing.id} entry={revealing} onClose={() => setRevealing(undefined)} />}
    {editing !== undefined && <VaultEditor value={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); onChanged() }} />}
  </div>
}

function VaultEditor({ value, onClose, onSaved }: { value?: VaultEntryView | undefined; onClose(): void; onSaved(): void }): JSX.Element {
  useSshLocale()
  const [form, setForm] = useState<{ name: string; username: string; authType: 'password' | 'private-key'; password: string; privateKey: string; passphrase: string }>({ name: value?.name ?? '', username: value?.username ?? '', authType: value?.authType ?? 'password', password: '', privateKey: '', passphrase: '' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault(); setSaving(true); setError(undefined)
    try {
      await api(value === undefined ? '/vault' : `/vault/${value.id}`, { method: value === undefined ? 'POST' : 'PUT', body: JSON.stringify({ entry: { name: form.name, username: form.username, authType: form.authType }, secrets: { password: form.password, privateKey: form.privateKey, passphrase: form.passphrase } }) })
      onSaved()
    } catch (reason) { setError(message(reason)) } finally { setSaving(false) }
  }
  return <Dialog title={value === undefined ? t("client.createCredential") : t("client.edit2", [value.name])} subtitle={t("vault-password.editorHint")} onClose={onClose}><form className="dsh-ssh-form" onSubmit={event => { void submit(event) }}>
    <div className="dsh-ssh-form-grid"><Field label={t("client.name")}><input required maxLength={80} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder={t("client.productionOps")} /></Field><Field label={t("client.username")}><input required maxLength={128} autoComplete="username" value={form.username} onChange={event => setForm({ ...form, username: event.target.value })} /></Field></div>
    <Field label={t("client.authMethod")}><select value={form.authType} onChange={event => setForm({ ...form, authType: event.target.value as 'password' | 'private-key' })}><option value="password">{t("client.password")}</option><option value="private-key">{t("client.privateKey")}</option></select></Field>
    {form.authType === 'password' ? <Field label={t("client.password")} hint={value?.credential.fields.includes('password') ? t("client.savedLeaveBlankToKeepUnchanged") : t("vault-password.required")}><PasswordInput required={value === undefined || !value.credential.fields.includes('password')} autoComplete="new-password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} /></Field>
      : <><Field label={t("client.privateKey")} hint={value?.credential.fields.includes('privateKey') ? t("client.savedLeaveBlankToKeepUnchanged") : t("client.pasteAnOpensshOrPemPrivateKey")}><textarea required={value === undefined || !value.credential.fields.includes('privateKey')} rows={7} spellCheck={false} value={form.privateKey} onChange={event => setForm({ ...form, privateKey: event.target.value })} /></Field><Field label={t("client.keyPassphrase")}><PasswordInput autoComplete="new-password" value={form.passphrase} onChange={event => setForm({ ...form, passphrase: event.target.value })} /></Field></>}
    {error && <p className="dsh-ssh-inline-error" role="alert">{error}</p>}<div className="dsh-ssh-dialog-actions"><button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close onClick={onClose}>{t("client.cancel")}</button><button className="dsh-ssh-primary-button" disabled={saving}>{saving ? t("client.saving") : t("client.saveCredential")}</button></div>
  </form></Dialog>
}

function ProxyPane({ entries, onChanged }: { entries: ProxyEntryView[]; onChanged(): void }): JSX.Element {
  useSshLocale()
  const [editing, setEditing] = useState<ProxyEntryView | 'new'>()
  const { confirm, confirmation } = useConfirmationDialog()
  const remove = (entry: ProxyEntryView): void => confirm({
    title: t("client.delete2", [entry.name]),
    description: t("client.deleteTheProxyThisActionCannotBeUndone", [entry.name]),
    onConfirm: async () => { await api(`/proxies/${entry.id}`, { method: 'DELETE' }); onChanged() },
  })
  return <div className="dsh-ssh-proxy-pane">
    <div className="dsh-ssh-page-tools"><p className="dsh-ssh-page-hint">{t("client.keepCommonHttpAndSocks5ProxiesInOnePlace")}</p><button type="button" className="dsh-ssh-primary-button" onClick={() => setEditing('new')}><IconPlusOutline16 size={16} />{t("client.newProxy")}</button></div>
    {confirmation}
    {entries.length === 0 ? <div className="dsh-ssh-vault-empty"><span><IconDataOutline16 size={20} /></span><strong>{t("client.noSavedProxiesYet")}</strong><p>{t("client.saveOnceAndMultipleSshHostsCanShareThe")}</p><button type="button" className="dsh-ssh-secondary-button" onClick={() => setEditing('new')}><IconPlusOutline16 size={15} />{t("client.addProxy")}</button></div>
      : <div className="dsh-ssh-proxy-list">{entries.map(entry => <article className="dsh-ssh-proxy-row" key={entry.id}>
        <span className="dsh-ssh-vault-glyph"><IconDataOutline16 size={16} /></span>
        <span><strong>{entry.name}</strong><small>{entry.host}:{entry.port}{entry.username ? ` · ${entry.username}` : ''}</small></span>
        <span className="dsh-ssh-proxy-kind">{entry.proxyType === 'http' ? 'HTTP' : 'SOCKS5'}</span>
        <small>{entry.references}  {t("client.connections")}</small>
        <button type="button" className="dsh-ssh-icon-button" aria-label={t("client.edit2", [entry.name])} onClick={() => setEditing(entry)}><IconEditOutline16 size={16} /></button>
        <button type="button" className="dsh-ssh-icon-button is-danger" disabled={entry.references > 0} aria-label={t("client.delete2", [entry.name])} title={entry.references > 0 ? t("client.stillInUseByConnections") : t("client.deleteProxy")} onClick={() => { void remove(entry) }}><IconTrashOutline16 size={16} /></button>
      </article>)}</div>}
    {editing !== undefined && <ProxyEditor value={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); onChanged() }} />}
  </div>
}

function ProxyEditor({ value, onClose, onSaved }: { value?: ProxyEntryView | undefined; onClose(): void; onSaved(): void }): JSX.Element {
  useSshLocale()
  const [form, setForm] = useState({
    name: value?.name ?? '', proxyType: value?.proxyType ?? 'socks5' as 'http' | 'socks5', host: value?.host ?? '', port: String(value?.port ?? 1080), username: value?.username ?? '', password: '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault(); setSaving(true); setError(undefined)
    try {
      await api(value === undefined ? '/proxies' : `/proxies/${value.id}`, {
        method: value === undefined ? 'POST' : 'PUT',
        body: JSON.stringify({ entry: { name: form.name, proxyType: form.proxyType, host: form.host, port: Number(form.port), ...(form.username.trim() ? { username: form.username.trim() } : {}) }, secrets: { proxyPassword: form.password } }),
      })
      onSaved()
    } catch (reason) { setError(message(reason)) } finally { setSaving(false) }
  }
  return <Dialog title={value === undefined ? t("client.createProxy") : t("client.edit2", [value.name])} subtitle={t("client.theProxyPasswordIsNotShownAgainAfterSaving")} onClose={onClose}><form className="dsh-ssh-form" onSubmit={event => { void submit(event) }}>
    <div className="dsh-ssh-form-grid"><Field label={t("client.name")}><input required maxLength={80} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder={t("client.officeSocks5")} /></Field><Field label={t("client.proxyType")}><select value={form.proxyType} onChange={event => setForm({ ...form, proxyType: event.target.value as 'http' | 'socks5' })}><option value="socks5">SOCKS5</option><option value="http">HTTP CONNECT</option></select></Field></div>
    <div className="dsh-ssh-form-grid is-host"><Field label={t("client.proxyHost")}><input required maxLength={253} value={form.host} onChange={event => setForm({ ...form, host: event.target.value })} placeholder="127.0.0.1" /></Field><Field label={t("client.proxyPort")}><input required type="number" min="1" max="65535" value={form.port} onChange={event => setForm({ ...form, port: event.target.value })} /></Field></div>
    <div className="dsh-ssh-form-grid"><Field label={t("client.proxyUsername")}><input maxLength={128} value={form.username} onChange={event => setForm({ ...form, username: event.target.value })} autoComplete="username" /></Field><Field label={t("client.proxyPassword")} hint={value?.credential.fields.includes('proxyPassword') ? t("client.savedLeaveBlankToKeepUnchanged") : t("client.optionalCannotBeReadBackAfterSaving")}><input type="password" autoComplete="new-password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} /></Field></div>
    {error && <p className="dsh-ssh-inline-error" role="alert">{error}</p>}
    <div className="dsh-ssh-dialog-actions"><button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close onClick={onClose}>{t("client.cancel")}</button><button className="dsh-ssh-primary-button" disabled={saving}>{saving ? t("client.saving") : t("client.saveProxy")}</button></div>
  </form></Dialog>
}

function ForwardEditor({ profile, profiles, value, onClose, onSaved }: { profile: ProfileView | undefined; profiles: ProfileView[]; value?: ForwardView | undefined; onClose(): void; onSaved(): void }): JSX.Element {
  useSshLocale()
  const [form, setForm] = useState({ profileId: value?.profileId ?? profile?.id ?? '', name: value?.name ?? '', kind: value?.kind ?? 'local', bindHost: value?.bindHost ?? '127.0.0.1', bindPort: String(value?.bindPort ?? 0), targetHost: value?.targetHost ?? '127.0.0.1', targetPort: String(value?.targetPort ?? 80), autoStart: value?.autoStart ?? false })
  const [editingHost, setEditingHost] = useState(false)
  const selected = profiles.find(item => item.id === form.profileId)
  const [error, setError] = useState<string>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!selected || editingHost) { setError(t('client.selectAHost')); return }
    try {
      await api(value === undefined ? '/forwards' : `/forwards/${value.id}`, { method: value === undefined ? 'POST' : 'PUT', body: JSON.stringify({ rule: { profileId: selected.id, name: form.name, kind: form.kind, bindHost: form.bindHost, bindPort: Number(form.bindPort), ...(form.kind === 'dynamic' ? {} : { targetHost: form.targetHost, targetPort: Number(form.targetPort) }), autoStart: form.autoStart } }) })
      onSaved()
    } catch (reason) { setError(message(reason)) }
  }
  return <Dialog title={value === undefined ? t("client.newPortForward") : t("client.edit2", [value.name])} subtitle={selected?.name} onClose={onClose}><form className="dsh-ssh-form" onSubmit={event => { void submit(event) }}>
    <Field label={t('client.host')}><HostSelect profiles={profiles} value={form.profileId} onChange={id => setForm({ ...form, profileId: id })} onEditingChange={setEditingHost} /></Field>
    <Field label={t("client.name")}><input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field>
    <Field label={t("client.type")}><select value={form.kind} onChange={event => setForm({ ...form, kind: event.target.value as typeof form.kind })}><option value="local">{t("client.localForwardL")}</option><option value="remote">{t("client.remoteForwardR")}</option><option value="dynamic">{t("client.dynamicSocks5D")}</option></select></Field>
    <div className="dsh-ssh-form-grid is-host"><Field label={t("client.listenAddress")}><input required value={form.bindHost} onChange={event => setForm({ ...form, bindHost: event.target.value })} /></Field><Field label={t("client.listenPort")} hint={t("client.automaticPortHint")}><input required type="number" min="0" max="65535" value={form.bindPort} onChange={event => setForm({ ...form, bindPort: event.target.value })} /></Field></div>
    {form.kind !== 'dynamic' && <div className="dsh-ssh-form-grid is-host"><Field label={t("client.targetHost")}><input required value={form.targetHost} onChange={event => setForm({ ...form, targetHost: event.target.value })} /></Field><Field label={t("client.targetPort")}><input required type="number" min="1" max="65535" value={form.targetPort} onChange={event => setForm({ ...form, targetPort: event.target.value })} /></Field></div>}
    <label className="dsh-ssh-switch-row"><span><strong>{t("client.autoStart")}</strong><small>{t("client.restoreThisForwardWhenDshStarts")}</small></span><input type="checkbox" checked={form.autoStart} onChange={event => setForm({ ...form, autoStart: event.target.checked })} /></label>
    {error && <p className="dsh-ssh-inline-error">{error}</p>}<div className="dsh-ssh-dialog-actions"><button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close onClick={onClose}>{t("client.cancel")}</button><button className="dsh-ssh-primary-button" disabled={!selected || editingHost}>{t("client.saveRule")}</button></div>
  </form></Dialog>
}

function proxyLabel(profile: ProfileView): string { return profile.proxy.type === 'none' ? t("client.direct") : profile.proxy.type === 'saved' ? t("client.commonProxies") : profile.proxy.type === 'jump' ? t("client.sshJumpHost") : profile.proxy.type === 'http' ? t("client.httpProxy") : t("client.socks5Proxy") }
const message = errorMessage
function parseTerminalOpenedEvent(raw: Event): TerminalOpenedEvent | undefined {
  if (!(raw instanceof MessageEvent) || typeof raw.data !== 'string') return undefined
  try {
    const value = JSON.parse(raw.data) as Partial<TerminalOpenedEvent>
    if (
      value.type !== 'terminal-opened' ||
      typeof value.sessionId !== 'string' ||
      typeof value.terminalId !== 'string' ||
      typeof value.profileId !== 'string' ||
      typeof value.createdAt !== 'number'
    ) return undefined
    return value as TerminalOpenedEvent
  } catch { return undefined }
}
function forwardSummary(rule: ForwardView, status?: ForwardStatus): string {
  const bind = `${rule.bindHost}:${status?.bindPort ?? rule.bindPort}`
  return rule.kind === 'dynamic' ? `${bind} → SOCKS5` : `${bind} → ${rule.targetHost}:${rule.targetPort}`
}
function forwardState(status?: ForwardStatus): string { return status?.state === 'running' ? t("client.running", [status.connections]) : status?.state === 'starting' ? t("client.starting") : status?.state === 'error' ? t("client.failed") : t("client.stopped") }

function installStyles(): () => void {
  const text = `${xtermCss}\n${adaptiveUiCss}\n${borderGlowCss}\n${cssText}\n${remoteWorkspaceCss}\n${hostWorkbenchCss}\n${workbenchPagesCss}\n${fileTransferCss}\n${interactiveSurfacesCss}\n${activitySurfaceCss}\n${dialogCss}\n${interactionThemeCss}\n${controlSurfacesCss}\n${syncCss}\n${workspaceRedesignCss}`
  document.getElementById(STYLE_ID)?.remove()
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = text
  document.head.append(style)
  return () => {
    if (document.getElementById(STYLE_ID) === style) style.remove()
  }
}
