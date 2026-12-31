import { useRemoteFileDetails } from './remote-file-details.js'
import { readDownloadConcurrency, readUploadConcurrency, transferConcurrencyChoices } from './transfer-concurrency.js'
import { useSshLocale } from './use-ssh-locale.js'
import { trackDownloadClick } from './browser-transfers.js'
import { BrowserTransferTask, TransferTaskList, isBrowserTransferActive, useBrowserTransferTasks } from './transfer-task-list.js'
import { t } from './i18n.js'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FormEvent } from 'react'
import { IconChevronLeftOutlineRegular as IconChevronLeftOutline14, IconCloseOutlineRegular as IconCloseOutline16, IconDataOutlineRegular as IconDataOutline16, IconPlusOutlineRegular as IconPlusOutline16, IconTrashOutlineRegular as IconTrashOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  uploadFileEndpointFile,
  initializeTransferPreferences, saveTransferPreferences, type TransferPreferences,
  inspectFileEndpointEntry, cancelFileTransfer, deleteFileEndpointEntries, dismissFileTransferJob, fileEndpointDownloadUrl, loadFileEndpointDirectory, loadFileEndpoints, loadTransferJobs, startFileTransfer,
  type FileEndpointView, type FtpProfileView, type ProxyEntryView, type SftpDirectoryView, type SftpEntryView, type TransferJobView, type VaultEntryView,
} from './client-api.js'
import type { SessionAccessState } from './session-access.js'
import { Dialog, errorMessage } from './ui-components.js'
import { FtpConnectionsDialog } from './ftp-profile-editor.js'
import {
  REMOTE_FILES_DRAG_TYPE, canTransferIntoRemoteDirectory, isNavigableRemoteEntry, isSameRemoteTransferLocation, parseRemoteFilesDragPayload,
  type RemoteFilesDragPayload,
} from './file-transfer-intent.js'
import { executeRemoteFileDrop } from './remote-file-drop.js'
import { CopyRemoteUrl } from './copy-remote-url.js'
import { RenameButton, useRemoteNames } from './new-folder.js'
import { FileEntryDeleteDialog } from './file-entry-delete-dialog.js'
import { sortFileEntries, type FileEntrySortDirection, type FileEntrySortKey } from './file-entry-sort.js'
import { formatFileTime } from './file-entry-time.js'
import { FileSortColumn as SortColumn } from './file-sort-column.js'
import { useBorderGlowSurface } from './border-glow.js'
import { nextTransferTabName, normalizeTransferTabNames } from './file-transfer-tab-names.js'

interface PaneState { id: string; endpointId: string; path: string }
interface TransferTab { id: string; name: string; panes: PaneState[] }
type TransferDragSource = RemoteFilesDragPayload
const STORAGE_KEY = 'dsh-ssh:file-transfer:tabs:v3'
const FILE_ROW_HEIGHT = 38
const transferClockFormatter = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function FileTransferWorkspace({ ftpProfiles, vaultEntries, proxyEntries, access, onProfilesChanged }: { ftpProfiles: FtpProfileView[]; vaultEntries: VaultEntryView[]; proxyEntries: ProxyEntryView[]; access: SessionAccessState; onProfilesChanged(): void }): JSX.Element {
  useSshLocale()
  const [uploadConcurrency, setUploadConcurrency] = useState(readUploadConcurrency)
  const [downloadConcurrency, setDownloadConcurrency] = useState(readDownloadConcurrency)
  const [preferencesPending, setPreferencesPending] = useState(true)
  const stageGlow = useBorderGlowSurface<HTMLElement>()
  const [endpoints, setEndpoints] = useState<FileEndpointView[]>([])
  const [jobs, setJobs] = useState<TransferJobView[]>([])
  const [cancellingJobs, setCancellingJobs] = useState<Set<string>>(() => new Set())
  const jobsGenerationRef = useRef(0)
  const [tabs, setTabs] = useState<TransferTab[]>(() => restoreTabs())
  const [activeTabId, setActiveTabId] = useState(() => tabs[0]?.id ?? 'transfer-1')
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  // A permission dialog belongs to the session it was opened for. Keep the
  // transfer tabs and their live directory connections when switching chats.
  useEffect(() => { setAccessOpen(false) }, [access.sessionId])
  const [conflictJob, setConflictJob] = useState<TransferJobView>()
  const [dragSource, setDragSource] = useState<TransferDragSource>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let stopped = false
    void initializeTransferPreferences().then(value => {
      if (!stopped) { setUploadConcurrency(value.uploadConcurrency); setDownloadConcurrency(value.downloadConcurrency) }
    }).catch(reason => { if (!stopped) setError(errorMessage(reason)) }).finally(() => { if (!stopped) setPreferencesPending(false) })
    return () => { stopped = true }
  }, [])
  const updatePreferences = async (patch: Partial<TransferPreferences>): Promise<void> => {
    setPreferencesPending(true)
    try {
      const value = await saveTransferPreferences(patch)
      setUploadConcurrency(value.uploadConcurrency); setDownloadConcurrency(value.downloadConcurrency); setError(undefined)
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setPreferencesPending(false) }
  }
  const [directoryRevisions, setDirectoryRevisions] = useState<Record<string, number>>({})
  const previousJobStatesRef = useRef(new Map<string, TransferJobView['state']>())
  const autoConflictJobIdsRef = useRef(new Set<string>())
  const dismissedJobIdsRef = useRef(new Set<string>())

  const refreshEndpoints = useCallback(async () => {
    try {
      const next = await loadFileEndpoints(); setEndpoints(next)
      setTabs(current => normalizeTabs(current, next))
    } catch (reason) { setError(errorMessage(reason)) }
  }, [])
  useEffect(() => { void refreshEndpoints() }, [refreshEndpoints, ftpProfiles])
  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs)) } catch {} }, [tabs])
  useEffect(() => {
    const previous = previousJobStatesRef.current
    const changed = jobs.filter(job => isFinished(job.state) && previous.has(job.id) && !isFinished(previous.get(job.id)!))
    previousJobStatesRef.current = new Map(jobs.map(job => [job.id, job.state]))
    if (changed.length === 0) return
    setDirectoryRevisions(current => {
      const next = { ...current }
      for (const job of changed) {
        const key = directoryKey(job.request.destinationEndpointId, job.request.destinationDirectory)
        next[key] = (next[key] ?? 0) + 1
      }
      return next
    })
  }, [jobs])
  useEffect(() => {
    let stopped = false; let timer: number | undefined
    const poll = async (): Promise<void> => {
      if (document.visibilityState === 'hidden') { timer = window.setTimeout(() => { void poll() }, 1800); return }
      const generation = jobsGenerationRef.current
      try { const next = await loadTransferJobs(); if (!stopped && generation === jobsGenerationRef.current) setJobs(next.filter(job => !dismissedJobIdsRef.current.has(job.id))) } catch {}
      if (!stopped) timer = window.setTimeout(() => { void poll() }, 800)
    }
    void poll(); return () => { stopped = true; if (timer !== undefined) clearTimeout(timer) }
  }, [])
  const active = tabs.find(tab => tab.id === activeTabId) ?? tabs[0]
  const updateActive = (mutator: (tab: TransferTab) => TransferTab): void => setTabs(current => current.map(tab => tab.id === active?.id ? mutator(tab) : tab))
  const addTab = (): void => {
    const id = `transfer-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36)}`
    const tab = createTab(id, nextTransferTabName(new Set(tabs.map(item => item.name))))
    setTabs(current => [...current, tab]); setActiveTabId(id)
  }
  const closeTab = (id: string): void => {
    if (tabs.length === 1) return
    const index = tabs.findIndex(tab => tab.id === id)
    const next = tabs.filter(tab => tab.id !== id)
    setTabs(next); if (activeTabId === id) setActiveTabId(next[Math.max(0, index - 1)]!.id)
  }
  const setPaneCount = (count: number): void => updateActive(tab => ({ ...tab, panes: Array.from({ length: count }, (_, index) => tab.panes[index] ?? createPane(`${tab.id}-pane-${index}`)) }))
  const refreshDirectory = (endpointId: string, directory: string): void => {
    const key = directoryKey(endpointId, directory)
    setDirectoryRevisions(current => ({ ...current, [key]: (current[key] ?? 0) + 1 }))
  }
  const dropFiles = async (source: TransferDragSource, destination: PaneState, destinationDirectory: string): Promise<void> => {
    try {
      setError(undefined)
      const result = await executeRemoteFileDrop(source, { paneId: destination.id, endpointId: destination.endpointId, directory: destinationDirectory })
      if (result.job !== undefined) {
        autoConflictJobIdsRef.current.add(result.job.id)
        setJobs(current => [result.job!, ...current.filter(item => item.id !== result.job!.id)])
      }
      if (result.operation === 'move') {
        setDirectoryRevisions(current => {
          const next = { ...current }
          for (const key of [directoryKey(source.endpointId, source.directory), directoryKey(destination.endpointId, destinationDirectory)]) next[key] = (next[key] ?? 0) + 1
          return next
        })
      }
    } catch (reason) { setError(errorMessage(reason)) }
  }
  useEffect(() => {
    if (conflictJob !== undefined) return
    for (const job of jobs) {
      if (!autoConflictJobIdsRef.current.has(job.id)) continue
      if (isTransferConflict(job)) {
        autoConflictJobIdsRef.current.delete(job.id)
        setConflictJob(job)
        return
      }
      if (isFinished(job.state)) autoConflictJobIdsRef.current.delete(job.id)
    }
  }, [jobs, conflictJob])
  const openConflict = (job: TransferJobView): void => {
    autoConflictJobIdsRef.current.delete(job.id)
    setConflictJob(job)
  }
  const retryConflict = async (conflictPolicy: 'skip' | 'overwrite' | 'rename'): Promise<void> => {
    if (conflictJob === undefined) return
    const previous = conflictJob
    let next: TransferJobView
    try { next = await startFileTransfer({ ...previous.request, conflictPolicy }) }
    catch (reason) { setError(errorMessage(reason)); return }
    dismissedJobIdsRef.current.add(previous.id)
    setJobs(current => [next, ...current.filter(job => job.id !== previous.id && job.id !== next.id)])
    setConflictJob(undefined)
    try { await dismissFileTransferJob(previous.id) }
    catch (reason) { setError(errorMessage(reason)) }
  }
  const cancelJob = async (id: string): Promise<void> => {
    if (cancellingJobs.has(id)) return
    setCancellingJobs(current => new Set([...current, id]))
    try {
      const job = await cancelFileTransfer(id)
      jobsGenerationRef.current += 1
      setJobs(current => current.map(item => item.id === id ? job : item))
    } catch (reason) { setError(errorMessage(reason)) }
    finally { setCancellingJobs(current => { const next = new Set(current); next.delete(id); return next }) }
  }
  const dismissJob = async (id: string): Promise<void> => {
    try {
      await dismissFileTransferJob(id)
      dismissedJobIdsRef.current.add(id)
      jobsGenerationRef.current += 1
      setJobs(current => current.filter(job => job.id !== id))
      if (conflictJob?.id === id) setConflictJob(undefined)
    } catch (reason) { setError(errorMessage(reason)) }
  }
  return <div className="dsh-ssh-transfer-workspace">
    {error && <div className="dsh-ssh-banner is-error" role="alert"><span>{error}</span><button type="button" onClick={() => setError(undefined)} aria-label={t("client.close")}><IconCloseOutline16 size={16} /></button></div>}
    <section ref={stageGlow.ref} onPointerMove={stageGlow.onPointerMove} onPointerLeave={stageGlow.onPointerLeave} className="dsh-ssh-transfer-stage dsh-ssh-border-surface">
      <div className="dsh-ssh-transfer-tabbar" role="tablist" aria-label={t("file-transfer-workspace.fileTransferTasksPage")}>
        <div className="dsh-ssh-transfer-tabs">{tabs.map(tab => <span data-ssh-interactive="choice" className={`dsh-ssh-transfer-tab${tab.id === active?.id ? ' is-active' : ''}`} key={tab.id}><button type="button" role="tab" aria-selected={tab.id === active?.id} onClick={() => setActiveTabId(tab.id)}>{transferTabLabel(tab)}</button>{tabs.length > 1 && <button type="button" className="is-close" aria-label={t("file-transfer-workspace.close", [transferTabLabel(tab)])} onClick={() => closeTab(tab.id)}><IconCloseOutline16 size={13} /></button>}</span>)}<button type="button" data-ssh-interactive="control" className="is-add" aria-label={t("file-transfer-workspace.newTransferTasksPage")} onClick={addTab}><IconPlusOutline16 size={15} /></button></div>
        <div className="dsh-ssh-pane-layout" aria-label={t("file-transfer-workspace.panes")}>{[1, 2, 3, 4].map(count => <button key={count} type="button" data-ssh-interactive="choice" aria-pressed={active?.panes.length === count} className={active?.panes.length === count ? 'is-active' : ''} onClick={() => setPaneCount(count)}>{count}  {t("file-transfer-workspace.panes2")}</button>)}</div>
      </div>
      {endpoints.length === 0 ? <div className="dsh-ssh-transfer-empty"><IconDataOutline16 size={24} /><strong>{t("file-transfer-workspace.noFileConnectionsAvailableYet")}</strong><p>{t("file-transfer-workspace.createAnFtpFtpsConnectionOrAddAnSsh")}</p><button type="button" className="dsh-ssh-primary-button" onClick={() => setConnectionsOpen(true)}>{t("file-transfer-workspace.newFtpConnection")}</button></div>
        : active && <div className={`dsh-ssh-transfer-panes has-${active.panes.length}`}>{active.panes.map(pane => <FileTransferPane key={pane.id} pane={pane} onDirectoryChanged={refreshDirectory} endpoints={endpoints} downloadConcurrency={downloadConcurrency} dragSource={dragSource} refreshRevision={directoryRevisions[directoryKey(pane.endpointId, pane.path)] ?? 0} onManageConnections={() => setConnectionsOpen(true)} onSessionAccess={() => setAccessOpen(true)} accessCount={access.value?.fileEndpointIds.filter(id => id.startsWith('ftp:')).length ?? 0} onDragSourceChange={setDragSource} onChange={patch => updateActive(tab => ({ ...tab, panes: tab.panes.map(item => item.id === pane.id ? { ...item, ...patch } : item) }))} onExternalDrop={(source, destinationDirectory) => { void dropFiles(source, pane, destinationDirectory) }} />)}</div>}
      <div className="dsh-ssh-transfer-queues">
      <TransferQueue jobs={jobs} endpoints={endpoints} cancellingJobs={cancellingJobs} onCancel={cancelJob} onDismiss={dismissJob} onConflict={openConflict} />
      </div>
    </section>
    {connectionsOpen && <FtpConnectionsDialog profiles={ftpProfiles} vaultEntries={vaultEntries} proxyEntries={proxyEntries} onClose={() => setConnectionsOpen(false)} onChanged={() => { onProfilesChanged(); void refreshEndpoints() }} />}
    {accessOpen && <FileAccessDialog endpoints={endpoints} access={access} onClose={() => setAccessOpen(false)}
      uploadConcurrency={uploadConcurrency} downloadConcurrency={downloadConcurrency}
      preferencesPending={preferencesPending}
      onUploadConcurrency={value => { void updatePreferences({ uploadConcurrency: value }) }}
      onDownloadConcurrency={value => { void updatePreferences({ downloadConcurrency: value }) }} />}
    {conflictJob && <ConflictDialog job={conflictJob} onClose={() => setConflictJob(undefined)} onRetry={retryConflict} />}
  </div>
}

function FileTransferPane({ pane, onDirectoryChanged, endpoints, downloadConcurrency, dragSource, refreshRevision, onChange, onExternalDrop, onDragSourceChange, onManageConnections, onSessionAccess, accessCount }: { pane: PaneState; onDirectoryChanged(endpointId: string, directory: string): void; endpoints: FileEndpointView[]; downloadConcurrency: number; dragSource?: TransferDragSource | undefined; refreshRevision: number; onChange(patch: Partial<PaneState>): void; onExternalDrop(source: TransferDragSource, destinationDirectory: string): void; onDragSourceChange(source?: TransferDragSource): void; onManageConnections(): void; onSessionAccess(): void; accessCount: number }): JSX.Element {
  const sshLocale = useSshLocale()
  const [openedFile, setOpenedFile] = useState<SftpEntryView>()
  const uploadInput = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const uploadLocation = useRef({ endpointId: pane.endpointId, path: pane.path })
  uploadLocation.current = { endpointId: pane.endpointId, path: pane.path }
  const [view, setView] = useState<SftpDirectoryView>()
  const [selected, setSelected] = useState<string[]>([])
  const [draftPath, setDraftPath] = useState(pane.path)
  const [loading, setLoading] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [sort, setSort] = useState<{ key: FileEntrySortKey; direction: FileEntrySortDirection }>({ key: 'name', direction: 'asc' })
  const [dragOver, setDragOver] = useState(false)
  const [directoryDropTarget, setDirectoryDropTarget] = useState<string>()
  const [deleteTarget, setDeleteTarget] = useState<SftpEntryView[]>()
  const [error, setError] = useState<string>()
  const bodyRef = useRef<HTMLDivElement>(null)
  const loadGenerationRef = useRef(0)
  const endpoint = endpoints.find(item => item.id === pane.endpointId)
  const details = useRemoteFileDetails(endpoint && { paneId: pane.id, endpointId: endpoint.id }, openedFile, formatBytes(openedFile?.size ?? 0))
  const names = useRemoteNames(endpoint && { paneId: pane.id, endpointId: endpoint.id, endpointName: endpoint.name }, view?.path, loading || uploading || !!error || draftPath !== view?.path, () => {
    if (endpoint && view) onDirectoryChanged(endpoint.id, view.path)
  })
  const entries = useMemo(() => sortFileEntries(view?.entries ?? [], sort.key, sort.direction), [view?.entries, sort, sshLocale])
  const virtualized = entries.length > 200
  const virtualStart = virtualized ? Math.max(0, Math.floor(scrollTop / FILE_ROW_HEIGHT) - 8) : 0
  const visibleEntries = useMemo(() => virtualized ? entries.slice(virtualStart, Math.min(entries.length, virtualStart + 56)) : entries, [entries, virtualStart, virtualized, sshLocale])
  const load = useCallback(async (path = pane.path): Promise<void> => {
    if (endpoint === undefined) return
    const generation = ++loadGenerationRef.current
    setLoading(true); setError(undefined)
    try { const next = await loadFileEndpointDirectory(pane.id, endpoint.id, path); if (generation !== loadGenerationRef.current) return; setView(next); setDraftPath(next.path); setSelected([]); setScrollTop(0); if (bodyRef.current) bodyRef.current.scrollTop = 0; onChange({ endpointId: endpoint.id, path: next.path }) }
    catch (reason) { if (generation === loadGenerationRef.current) setError(errorMessage(reason)) } finally { if (generation === loadGenerationRef.current) setLoading(false) }
  }, [endpoint?.id, pane.path])
  useEffect(() => { if (endpoint !== undefined) void load(pane.path) }, [endpoint?.id, refreshRevision])
  useEffect(() => { if (dragSource === undefined) { setDragOver(false); setDirectoryDropTarget(undefined) } }, [dragSource])
  const openEntry = async (path: string): Promise<void> => {
    if (!endpoint) return
    const generation = ++loadGenerationRef.current
    setLoading(true); setError(undefined)
    try {
      const entry = await inspectFileEndpointEntry(pane.id, endpoint.id, path)
      if (generation !== loadGenerationRef.current) return
      if (isNavigableRemoteEntry(entry)) await load(entry.path)
      else setOpenedFile(entry)
    } catch (reason) {
      if (generation === loadGenerationRef.current) setError(errorMessage(reason))
    } finally {
      if (generation === loadGenerationRef.current) setLoading(false)
    }
  }
  useEffect(() => { setOpenedFile(undefined) }, [endpoint?.id])
  const submitPath = (event: FormEvent): void => { event.preventDefault(); void openEntry(draftPath) }
  const uploadFiles = async (files: File[]): Promise<void> => {
    if (!endpoint || !view || uploading || files.length === 0) return
    const target = { endpointId: endpoint.id, path: view.path }
    setUploading(true); setError(undefined)
    const failures: string[] = []
    try {
      for (const file of files) {
        try { await uploadFileEndpointFile(target.endpointId, target.path, file) }
        catch (reason) {
          if (reason instanceof Error && reason.name === 'AbortError') break
          failures.push(`${file.name}: ${errorMessage(reason)}`)
        }
      }
      if (uploadLocation.current.endpointId === target.endpointId && uploadLocation.current.path === target.path) {
        await load(target.path)
        if (failures.length) setError(failures.join('\n'))
      }
    } finally { setUploading(false) }
  }
  const changeSort = (key: FileEntrySortKey): void => {
    setSort(current => current.key === key ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' } : { key, direction: 'asc' })
    setScrollTop(0)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }
  const chooseEndpoint = (next: FileEndpointView): void => { loadGenerationRef.current += 1; onChange({ endpointId: next.id, path: next.initialPath }); setDraftPath(next.initialPath); setView(undefined); setError(undefined) }
  const showConnections = (): void => { loadGenerationRef.current += 1; onChange({ endpointId: '', path: '/' }); setView(undefined); setSelected([]); setError(undefined); setLoading(false) }
  const select = (entry: SftpEntryView, additive: boolean): void => setSelected(current => additive ? current.includes(entry.path) ? current.filter(path => path !== entry.path) : [...current, entry.path] : [entry.path])
  const removeSelected = async (): Promise<void> => {
    if (deleteTarget === undefined || view === undefined || endpoint === undefined) return
    try {
      await deleteFileEndpointEntries({ paneId: pane.id, endpointId: endpoint.id, directory: view.path, paths: deleteTarget.map(entry => entry.path) })
      setSelected([])
    } finally { await load(view.path) }
  }
  const drop = (event: DragEvent): void => {
    event.preventDefault(); setDragOver(false)
    const payload = parseRemoteFilesDragPayload(event.dataTransfer.getData(REMOTE_FILES_DRAG_TYPE))
    onDragSourceChange(undefined)
    if (payload === undefined || payload.paneId === pane.id || isSameRemoteTransferLocation(payload, { endpointId: pane.endpointId, directory: pane.path })) return
    onExternalDrop(payload, pane.path)
  }
  if (endpoint === undefined) return <section className="dsh-ssh-file-pane is-connections">
    <header><span className="dsh-ssh-pane-heading"><strong>{t("file-transfer-workspace.connectionList")}</strong><small>{t("file-transfer-workspace.clickAConnectionToBrowseRemoteFiles")}</small></span><div className="dsh-ssh-connection-actions"><button type="button" data-ssh-interactive="control" className="dsh-ssh-pane-manage-button" onClick={onSessionAccess}>{t("file-transfer-workspace.sessionAccessAction")} {accessCount}</button><button type="button" data-ssh-interactive="control" className="dsh-ssh-pane-manage-button" onClick={onManageConnections}>{t("file-transfer-workspace.ftpManager")}</button></div></header>
    <div className="dsh-ssh-endpoint-list">{endpoints.map(item => <button type="button" data-ssh-interactive="row" key={item.id} className="dsh-ssh-endpoint-row" onClick={() => chooseEndpoint(item)}><span className={`dsh-ssh-protocol-badge is-${item.protocol}`}>{protocolShort(item.protocol)}</span><span><strong title={item.name}>{item.name}</strong><small title={item.address}>{item.address}</small></span><span><i className={`dsh-ssh-protocol-dot is-${item.protocol}`} aria-hidden="true" />{item.group ?? (item.kind === 'sftp' ? t("file-transfer-workspace.sshHosts") : t("file-transfer-workspace.fileConnections"))}</span></button>)}</div>
    <footer><span>{endpoints.length}  {t("file-transfer-workspace.availableConnections")}</span><small>{t("file-transfer-workspace.sftpReusesSshHostConfiguration")}</small></footer>
  </section>
  return <section className={`dsh-ssh-file-pane${dragOver ? ' is-drop-target' : ''}`} onDragOver={event => { if (event.dataTransfer.types.includes(REMOTE_FILES_DRAG_TYPE) && canDropIntoPane(dragSource, pane)) { event.preventDefault(); event.dataTransfer.dropEffect = dragSource?.endpointId === pane.endpointId ? 'move' : 'copy'; setDirectoryDropTarget(undefined); setDragOver(true) } else if (dragOver) setDragOver(false) }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) { setDragOver(false); setDirectoryDropTarget(undefined) } }} onDrop={drop}>
    <header><button type="button" className="dsh-ssh-pane-back" aria-label={t("file-transfer-workspace.backToConnectionList")} onClick={showConnections}><IconChevronLeftOutline14 size={14} /></button><span className="dsh-ssh-pane-endpoint"><strong>{endpoint.name}</strong><small title={endpoint.address}>{endpoint.address}</small></span><span className={`dsh-ssh-protocol-badge is-${endpoint.protocol}`}>{protocolShort(endpoint.protocol)}</span></header>
    <form className="dsh-ssh-file-pathbar" onSubmit={submitPath}><button type="button" aria-label={t("file-transfer-workspace.parentDirectory")} disabled={view?.parent === null || loading} onClick={() => { if (view?.parent) void load(view.parent) }}><UpGlyph /></button><button type="button" aria-label={t("file-transfer-workspace.refreshDirectory")} disabled={loading} onClick={() => { void load() }}><RefreshGlyph /></button><input aria-label={t("file-transfer-workspace.remotePath")} value={draftPath} onChange={event => setDraftPath(event.target.value)} /><button type="submit" disabled={loading}>{t("file-transfer-workspace.goTo")}</button>{names.button}<button type="button" disabled={loading || uploading || !view} aria-label={t("local-transfer.uploadAction")} title={t("local-transfer.uploadAction")} onClick={() => uploadInput.current?.click()}>{uploading ? t("local-transfer.uploading") : t("browser-transfer.upload")}</button><input ref={uploadInput} type="file" multiple hidden onChange={event => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; void uploadFiles(files) }} /></form>
    <div className="dsh-ssh-file-table" role="grid" aria-busy={loading}>
      <div className="dsh-ssh-file-table-head" role="row">
        <SortColumn label={t("client.name")} sortKey="name" current={sort} onSort={changeSort} />
        <SortColumn label={t("file-transfer-workspace.size")} sortKey="size" current={sort} onSort={changeSort} />
        <SortColumn label={t("file-transfer-workspace.modified")} sortKey="modifiedAt" current={sort} onSort={changeSort} />
        <span role="columnheader" aria-label={t("file-transfer-workspace.actions")} />
      </div>
      <div ref={bodyRef} className="dsh-ssh-file-table-body" onScroll={event => { if (virtualized) setScrollTop(event.currentTarget.scrollTop) }}>{loading && !view ? <div className="dsh-ssh-file-loading">{t("file-transfer-workspace.readingDirectory")}</div> : error ? <div className="dsh-ssh-file-error"><span>{error}</span><button type="button" onClick={() => { void load() }}>{t("commands-panel.retry")}</button></div> : entries.length === 0 ? <div className="dsh-ssh-table-empty">{t("file-transfer-workspace.thisDirectoryIsEmpty")}</div> : <div className={virtualized ? 'dsh-ssh-file-virtual-list' : undefined} style={virtualized ? { height: `${entries.length * FILE_ROW_HEIGHT}px` } : undefined}>{visibleEntries.map((entry, offset) => <FileEntryRow key={entry.path} entry={entry} paneId={pane.id} endpoint={endpoint} downloadConcurrency={downloadConcurrency} sourceDirectory={view?.path ?? pane.path} dragSource={dragSource} dropTarget={directoryDropTarget === entry.path} selected={selected.includes(entry.path)} selectedPaths={selected} {...virtualized ? { style: { position: 'absolute', insetInline: 0, transform: `translateY(${(virtualStart + offset) * FILE_ROW_HEIGHT}px)` } } : {}} onRename={names.rename} onDelete={() => setDeleteTarget([entry])} onDirectoryTarget={target => { setDragOver(false); setDirectoryDropTarget(target) }} onDropIntoDirectory={(payload, target) => { setDirectoryDropTarget(undefined); onDragSourceChange(undefined); onExternalDrop(payload, target) }} onDragSourceChange={onDragSourceChange} onSelect={additive => select(entry, additive)} onOpen={() => { void openEntry(entry.path) }} />)}</div>}</div>
    </div>
    <footer><span>{selected.length > 0 ? t("file-transfer-workspace.selectedItems", [selected.length]) : t("file-transfer-workspace.items", [view?.entries.length ?? 0])}</span></footer>
    {dragOver && <div className="dsh-ssh-file-drop-overlay"><strong>{dragSource?.endpointId === pane.endpointId ? t("file-transfer-workspace.moveToThisDirectory") : t("file-transfer-workspace.copyToThisDirectory")}</strong><span>{view?.path ?? pane.path}</span></div>}
    {openedFile !== undefined && <Dialog variant="confirmation" className="dsh-ssh-file-download-dialog" title={openedFile.name} subtitle={openedFile.path} onClose={() => setOpenedFile(undefined)}>{details}<div className="dsh-ssh-dialog-actions"><a onClick={trackDownloadClick} className="dsh-ssh-secondary-button" href={fileEndpointDownloadUrl(endpoint.id, openedFile.path, downloadConcurrency)} download><DownloadGlyph /><span>{t("file-transfer-workspace.download")}</span></a></div></Dialog>}
    {names.overlay}
    {deleteTarget !== undefined && <FileEntryDeleteDialog locationName={endpoint.name} locationKind="remote" entries={deleteTarget} onClose={() => setDeleteTarget(undefined)} onDelete={removeSelected} />}
  </section>
}

function DownloadGlyph(): JSX.Element {
  return <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M8 2v7m0 0 2.6-2.6M8 9 5.4 6.4M3 11.5v1.25h10V11.5" /></svg>
}

function FileEntryRow({ entry, paneId, endpoint, downloadConcurrency, sourceDirectory, dragSource, dropTarget, selected, selectedPaths, style, onSelect, onOpen, onRename, onDelete, onDirectoryTarget, onDropIntoDirectory, onDragSourceChange }: { entry: SftpEntryView; paneId: string; endpoint: FileEndpointView; downloadConcurrency: number; sourceDirectory: string; dragSource?: TransferDragSource | undefined; dropTarget: boolean; selected: boolean; selectedPaths: string[]; style?: CSSProperties | undefined; onSelect(additive: boolean): void; onOpen(): void; onRename: ((entry: SftpEntryView) => void) | undefined; onDelete(): void; onDirectoryTarget(path?: string): void; onDropIntoDirectory(payload: TransferDragSource, destinationDirectory: string): void; onDragSourceChange(source?: TransferDragSource): void }): JSX.Element {
  useSshLocale()
  const endpointId = endpoint.id
  const directory = isNavigableRemoteEntry(entry)
  const modified = formatFileTime(entry).full
  // FTP defers unknown/link resolution until navigation; unverified entries
  // must not become directory drop targets or recursive transfer roots.
  const probeOnOpen = endpointId.startsWith('ftp:') && entry.navigable === undefined && (entry.kind === 'symlink' || entry.kind === 'other')
  const canOpen = true
  const acceptsDrop = directory && (dragSource === undefined || canTransferIntoRemoteDirectory(dragSource, dragSource.paths, { endpointId, directory: entry.path }))
  const dropIntoDirectory = (event: DragEvent): void => {
    if (!directory) return
    event.preventDefault(); event.stopPropagation(); onDirectoryTarget(undefined)
    const payload = parseRemoteFilesDragPayload(event.dataTransfer.getData(REMOTE_FILES_DRAG_TYPE))
    if (payload !== undefined && canTransferIntoRemoteDirectory(payload, payload.paths, { endpointId, directory: entry.path })) onDropIntoDirectory(payload, entry.path)
  }
  return <div
    role="row"
    data-ssh-interactive="row"
    data-ssh-context-row
    tabIndex={0}
    aria-selected={selected}
    aria-label={`${entry.name}${directory ? t("file-transfer-workspace.directoryClickToEnterAcceptsDragDrop") : probeOnOpen ? t("file-transfer-workspace.clickToView") : ''}`}
    draggable={entry.kind === 'file' || directory}
    className={`dsh-ssh-file-row is-${directory ? 'directory' : entry.kind}${selected ? ' is-selected' : ''}${dropTarget ? ' is-drop-target' : ''}`}
    style={style}
    onClick={event => { if (canOpen && !event.ctrlKey && !event.metaKey && !event.shiftKey) onOpen(); else onSelect(event.ctrlKey || event.metaKey) }}
    onKeyDown={event => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' && canOpen) onOpen(); if (event.key === ' ') { event.preventDefault(); onSelect(event.ctrlKey || event.metaKey) } }}
    onDragStart={event => { const paths = selected ? selectedPaths : [entry.path]; const source = { paneId, endpointId, directory: sourceDirectory, paths }; onDragSourceChange(source); event.dataTransfer.effectAllowed = 'copyMove'; event.dataTransfer.setData(REMOTE_FILES_DRAG_TYPE, JSON.stringify(source)) }}
    onDragEnd={() => onDragSourceChange(undefined)}
    onDragOver={event => { if (event.dataTransfer.types.includes(REMOTE_FILES_DRAG_TYPE) && acceptsDrop) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = dragSource?.endpointId === endpointId ? 'move' : 'copy'; onDirectoryTarget(entry.path) } }}
    onDragLeave={event => { if (dropTarget && !event.currentTarget.contains(event.relatedTarget as Node)) onDirectoryTarget(undefined) }}
    onDrop={dropIntoDirectory}
  ><span><FileGlyph directory={directory} /><i title={entry.name}>{entry.name}</i></span><span>{directory ? '—' : formatBytes(entry.size)}</span><span title={modified}>{modified}</span>
    <span className="dsh-ssh-file-row-actions dsh-ssh-context-action">
      <a className="dsh-ssh-file-row-download" href={fileEndpointDownloadUrl(endpointId, entry.path, downloadConcurrency)} download={directory ? `${entry.name}.tar` : entry.name} draggable={false} aria-label={t("file-transfer-workspace.downloadLocally", [entry.name])} title={entry.kind === 'directory' ? t("file-transfer-workspace.packageAndDownloadLocally", [entry.name]) : t("file-transfer-workspace.downloadLocally", [entry.name])} onClick={trackDownloadClick}><DownloadGlyph /></a>
      <CopyRemoteUrl target={endpoint} entry={entry} />
      {onRename && <RenameButton entry={entry} onRename={onRename} />}
      <button type="button" className="dsh-ssh-file-row-delete" draggable={false} aria-label={t("client.delete2", [entry.name])} title={t("client.delete2", [entry.name])} onClick={event => { event.stopPropagation(); onDelete() }}><IconTrashOutline16 size={14} /></button>
    </span>
  </div>
}

function TransferQueue({ jobs, endpoints, cancellingJobs, onCancel, onDismiss, onConflict }: { jobs: TransferJobView[]; endpoints: FileEndpointView[]; cancellingJobs: ReadonlySet<string>; onCancel(id: string): Promise<void>; onDismiss(id: string): Promise<void>; onConflict(job: TransferJobView): void }): JSX.Element {
  useSshLocale()
  const browserJobs = useBrowserTransferTasks()
  const active = jobs.filter(job => job.state === 'queued' || job.state === 'scanning' || job.state === 'transferring')
  const combined = [
    ...jobs.map(job => ({ kind: 'remote' as const, job, active: active.includes(job) })),
    ...browserJobs.map(job => ({ kind: 'browser' as const, job, active: isBrowserTransferActive(job) })),
  ].sort((a, b) => Number(b.active) - Number(a.active) || b.job.createdAt - a.job.createdAt)
  return <TransferTaskList activeCount={active.length + browserJobs.filter(isBrowserTransferActive).length} count={combined.length}>
    {combined.length === 0 ? <p>{t("file-transfer-workspace.dragFromOnePaneToAnotherOrSelectFiles")}</p> : combined.map(item => {
      if (item.kind === 'browser') return <BrowserTransferTask key={'browser-' + item.job.id} job={item.job} />
      const job = item.job
      const cancelling = cancellingJobs.has(job.id) && !isFinished(job.state)
      const progress = job.state === 'completed' ? 100 : job.totalBytes > 0 ? Math.min(99, job.transferredBytes / job.totalBytes * 100) : 0
      const status = cancelling ? t('browser-transfer.cancelling') : jobLabel(job, progress)
      return <article key={job.id}><span className={`dsh-ssh-transfer-state is-${job.state}`} aria-hidden="true" /><span className="dsh-ssh-transfer-job-copy"><strong>{remoteLabel(job.request.sourcePaths)} <i>→</i> {endpointName(endpoints, job.request.destinationEndpointId)}</strong><small title={job.error ?? status}>{status}</small><span className="dsh-ssh-transfer-job-time">{jobTimeLabel(job)}</span><span className="dsh-ssh-transfer-progress"><i style={{ transform: `scaleX(${progress / 100})` }} /></span></span><span className="dsh-ssh-transfer-job-actions">{!isFinished(job.state) ? <button type="button" className="dsh-ssh-icon-button" disabled={cancelling} aria-label={cancelling ? t('browser-transfer.cancelling') : t("file-transfer-workspace.cancelTransfer")} onClick={() => { void onCancel(job.id) }}><IconCloseOutline16 size={15} /></button> : <>{isTransferConflict(job) && <button type="button" className="dsh-ssh-job-resolve" onClick={() => onConflict(job)}>{t("file-transfer-workspace.handle")}</button>}<button type="button" className="dsh-ssh-icon-button" aria-label={t('browser-transfer.closeRecord')} onClick={() => { void onDismiss(job.id) }}><IconCloseOutline16 size={15} /></button></>}</span></article>
    })}
  </TransferTaskList>
}

function ConflictDialog({ job, onClose, onRetry }: { job: TransferJobView; onClose(): void; onRetry(policy: 'skip' | 'overwrite' | 'rename'): Promise<void> }): JSX.Element {
  useSshLocale()
  const [policy, setPolicy] = useState<'skip' | 'overwrite' | 'rename'>('rename')
  const [saving, setSaving] = useState(false)
  return <Dialog variant="confirmation" className="dsh-ssh-transfer-conflict-dialog" title={t("file-transfer-workspace.aFileWithTheSameNameExistsAtThe")} subtitle={t("file-transfer-workspace.chooseHowToHandleThisBatchOfTransfers")} onClose={onClose}><div className="dsh-ssh-transfer-conflict-copy"><strong>{remoteLabel(job.request.sourcePaths)}</strong><span>{job.request.destinationDirectory}</span></div><div className="dsh-ssh-conflict-options">{([['rename', t("file-transfer-workspace.autoRename"), t("file-transfer-workspace.keepBothFilesAppendANumberToTheName")], ['skip', t("file-transfer-workspace.skipFilesWithTheSameName"), t("file-transfer-workspace.continueTransferringTheRemainingItems")], ['overwrite', t("file-transfer-workspace.overwriteTheTargetFiles"), t("file-transfer-workspace.replaceTheDestinationContentWithTheSourceContent")]] as const).map(option => <button type="button" data-ssh-interactive="choice" aria-pressed={policy === option[0]} key={option[0]} className={policy === option[0] ? 'is-active' : ''} onClick={() => setPolicy(option[0])}><i aria-hidden="true" /><span><strong>{option[1]}</strong><small>{option[2]}</small></span></button>)}</div><div className="dsh-ssh-dialog-actions"><button type="button" className="dsh-ssh-secondary-button" data-ssh-dialog-close onClick={onClose}>{t("client.cancel")}</button><button type="button" className="dsh-ssh-primary-button" disabled={saving} onClick={() => { setSaving(true); void onRetry(policy).finally(() => setSaving(false)) }}>{saving ? t("file-transfer-workspace.reQueuing") : t("file-transfer-workspace.continueTransfer")}</button></div></Dialog>
}

function FileAccessDialog({ endpoints: allEndpoints, access, onClose, uploadConcurrency, downloadConcurrency, preferencesPending, onUploadConcurrency, onDownloadConcurrency }: {
  endpoints: FileEndpointView[]
  access: SessionAccessState
  onClose(): void
  uploadConcurrency: number
  downloadConcurrency: number
  preferencesPending: boolean
  onUploadConcurrency(value: number): void
  onDownloadConcurrency(value: number): void
}): JSX.Element {
  useSshLocale()
  const value = access.value
  const endpoints = allEndpoints.filter(endpoint => endpoint.kind === 'ftp'); const mounted = endpoints.filter(endpoint => value?.fileEndpointIds.includes(endpoint.id)).length
  const toggle = (id: string): void => access.setFileEndpoints(value?.fileEndpointIds.includes(id) ? value.fileEndpointIds.filter(item => item !== id) : [...(value?.fileEndpointIds ?? []), id])
  return <Dialog scroll="custom" className="dsh-ssh-file-access-dialog" title={t("file-transfer-workspace.sessionAccess2")} subtitle={t("file-transfer-workspace.manageTheRemoteFileConnectionsAvailableToThisSession")} onClose={onClose}>
    <div className="dsh-ssh-file-access-body dsh-ssh-scroll-surface">
      {access.error && <p className="dsh-ssh-inline-error" role="alert">{access.error}</p>}
      {!value && !access.loading && !access.error && <p>{t('client.availableRemotesAppearOnceASessionIsOpen')}</p>}
      {(value || access.loading) && <section className="dsh-ssh-file-access-section" aria-labelledby="dsh-ssh-file-access-connections">
        <header><span><strong id="dsh-ssh-file-access-connections">{t("file-transfer-workspace.fileConnections")}</strong><small>{t("file-transfer-workspace.letTheCurrentSessionBrowseSelectedFtpFtpsOr")}</small></span><i>{mounted.toString().padStart(2, '0')} / {endpoints.length.toString().padStart(2, '0')}</i></header>
        <div className="dsh-ssh-file-access-list">{access.loading ? <FileAccessSkeleton /> : endpoints.length === 0 ? <div className="dsh-ssh-file-access-empty"><strong>{t("file-transfer-workspace.noConnectionsAvailable")}</strong><small>{t("file-transfer-workspace.addAnFtpInFileTransferFirstOrAdd")}</small></div> : endpoints.map(endpoint => <FileAccessEndpoint key={endpoint.id} endpoint={endpoint} enabled={value?.fileEndpointIds.includes(endpoint.id) ?? false} onToggle={() => toggle(endpoint.id)} />)}</div>
      </section>}
      {value && <section className="dsh-ssh-file-access-section is-options" aria-labelledby="dsh-ssh-file-access-policy">
        <header><span><strong id="dsh-ssh-file-access-policy">{t("file-transfer-workspace.accessPolicy")}</strong><small>{t("file-transfer-workspace.filePermissionsAreSeparateFromSshCommandAndTerminal")}</small></span></header>
        <div className="dsh-ssh-file-access-options">
          <div className="dsh-ssh-file-access-policy-row"><span><strong>{t("file-transfer-workspace.fileOperationPermissions")}</strong><small>{t("file-transfer-workspace.browseModeDoesNotExposeCrossEndpointTransferTools")}</small></span><FilePermissionPicker value={value?.filePermission ?? 'browse'} onChange={access.setFilePermission} /></div>
          <div className="dsh-ssh-file-access-policy-row"><span><strong>{t("file-transfer-workspace.confirmBeforeTransfer")}</strong><small>{t("file-transfer-workspace.requireDshApprovalWhenTheAiStartsATransfer")}</small></span><FileApprovalSwitch checked={value?.requireFileApproval ?? true} onChange={access.setRequireFileApproval} /></div>
        </div>
      </section>}
      <section className="dsh-ssh-file-access-section is-options" aria-labelledby="dsh-ssh-transfer-concurrency">
        <header><span>
          <strong id="dsh-ssh-transfer-concurrency">{t('file-transfer-workspace.sftpConcurrency')}</strong>
          <small>{t('file-transfer-workspace.sftpConcurrencyHint')}</small>
        </span></header>
        <div className="dsh-ssh-file-access-options">
          <TransferConcurrencyPicker label={t('browser-transfer.concurrency')} value={uploadConcurrency} disabled={preferencesPending} onChange={onUploadConcurrency} />
          <TransferConcurrencyPicker label={t('browser-transfer.downloadConcurrency')} value={downloadConcurrency} disabled={preferencesPending} onChange={onDownloadConcurrency} />
        </div>
      </section>
    </div>
    <footer className="dsh-ssh-file-access-footer"><span className={access.saving ? 'is-saving' : 'is-saved'}><i aria-hidden="true" />{access.saving ? t("file-transfer-workspace.savingChanges") : t("file-transfer-workspace.autosaves", [mounted > 0 ? t("file-transfer-workspace.authorizedConnections", [mounted]) : t("file-transfer-workspace.noAuthorizedConnections")])}</span><button type="button" className="dsh-ssh-primary-button" data-ssh-dialog-close disabled={access.saving} onClick={onClose}>{access.saving ? t("client.saving2") : t("file-transfer-workspace.done")}</button></footer>
  </Dialog>
}

function TransferConcurrencyPicker({ label, value, disabled, onChange }: { label: string; value: number; disabled: boolean; onChange(value: number): void }): JSX.Element {
  return <label className="dsh-ssh-file-access-policy-row">
    <span><strong>{label}</strong></span>
    <select className="dsh-ssh-transfer-concurrency-select" value={value} disabled={disabled} onChange={event => onChange(Number(event.target.value))}>
      {transferConcurrencyChoices.map(count => <option value={count} key={count}>{count}</option>)}
    </select>
  </label>
}

function FileAccessEndpoint({ endpoint, enabled, onToggle }: { endpoint: FileEndpointView; enabled: boolean; onToggle(): void }): JSX.Element {
  useSshLocale()
  return <button type="button" data-ssh-interactive="choice" className={`dsh-ssh-file-access-endpoint${enabled ? ' is-mounted' : ''}`} aria-pressed={enabled} onClick={onToggle}>
    <span className={`dsh-ssh-protocol-badge is-${endpoint.protocol}`}>{protocolShort(endpoint.protocol)}</span>
    <span className="dsh-ssh-file-access-endpoint-copy"><strong title={endpoint.name}>{endpoint.name}</strong><small title={endpoint.address}>{endpoint.address}</small></span>
    <span className="dsh-ssh-file-access-state"><i aria-hidden="true"><b /></i><em>{enabled ? t("file-transfer-workspace.authorized") : t("file-transfer-workspace.notAuthorized")}</em></span>
  </button>
}

function FileAccessSkeleton(): JSX.Element {
  useSshLocale()
  return <div className="dsh-ssh-file-access-skeleton" aria-label={t("file-transfer-workspace.readingSessionPermissions")}>{[0, 1, 2].map(index => <span key={index} style={{ '--ssh-skeleton-index': index } as CSSProperties}><i /><b><i /><i /></b><em /></span>)}</div>
}

function FilePermissionPicker({ value, onChange }: { value: 'browse' | 'transfer'; onChange(value: 'browse' | 'transfer'): void }): JSX.Element {
  useSshLocale()
  return <div className="dsh-ssh-file-permission-picker" role="radiogroup" aria-label={t("file-transfer-workspace.fileOperationPermissions")}>{([['browse', t("file-transfer-workspace.browseOnly")], ['transfer', t("file-transfer-workspace.allowTransfer")]] as const).map(([id, label]) => <button type="button" data-ssh-interactive="choice" role="radio" aria-checked={value === id} className={value === id ? 'is-active' : ''} key={id} onClick={() => onChange(id)}>{label}</button>)}</div>
}

function FileApprovalSwitch({ checked, onChange }: { checked: boolean; onChange(value: boolean): void }): JSX.Element {
  useSshLocale()
  return <button type="button" data-ssh-interactive="choice" role="switch" aria-checked={checked} className={`dsh-ssh-file-approval-switch${checked ? ' is-active' : ''}`} onClick={() => onChange(!checked)}><i aria-hidden="true"><b /></i><span>{checked ? t("file-transfer-workspace.confirmationRequired") : t("file-transfer-workspace.runDirectly")}</span></button>
}

function restoreTabs(): TransferTab[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    const value = JSON.parse(stored ?? localStorage.getItem('dsh-ssh:file-transfer:tabs:v2') ?? '[]') as unknown
    if (!Array.isArray(value)) return [createTab('transfer-1')]
    const tabs = value.slice(0, 8).flatMap((candidate): TransferTab[] => {
      if (typeof candidate !== 'object' || candidate === null) return []
      const tab = candidate as Partial<TransferTab>
      if (typeof tab.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(tab.id) || typeof tab.name !== 'string' || !Array.isArray(tab.panes)) return []
      const panes = tab.panes.slice(0, 4).flatMap((pane): PaneState[] => {
        if (typeof pane !== 'object' || pane === null) return []
        const state = pane as Partial<PaneState>
        return typeof state.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(state.id) && typeof state.endpointId === 'string' && typeof state.path === 'string'
          ? [{ id: state.id, endpointId: '', path: '/' }]
          : []
      })
      return panes.length >= 1 ? [{ id: tab.id, name: tab.name.slice(0, 40), panes: stored === null ? panes.slice(0, 1) : panes }] : []
    })
    if (tabs.length > 0) return normalizeTransferTabNames(tabs)
  } catch {}
  return [createTab('transfer-1')]
}
function createTab(id: string, name = '任务 1'): TransferTab { return { id, name, panes: [createPane(`${id}-a`)] } }
function transferTabLabel(tab: TransferTab): string {
  // Keep the existing persisted representation; only translate generated display labels.
  const number = /^任务 (\d+)$/.exec(tab.name)?.[1]
  return number === undefined ? tab.name : t('file-transfer-workspace.tasks', [number])
}
function createPane(id: string): PaneState { return { id, endpointId: '', path: '/' } }
function normalizeTabs(tabs: TransferTab[], endpoints: FileEndpointView[]): TransferTab[] { return tabs.map(tab => ({ ...tab, panes: tab.panes.map(pane => !pane.endpointId || endpoints.some(item => item.id === pane.endpointId) ? pane : createPane(pane.id)) })) }
function endpointName(endpoints: FileEndpointView[], id: string): string { return endpoints.find(endpoint => endpoint.id === id)?.name ?? id }
function remoteLabel(paths: string[]): string { const name = paths[0]?.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? t("file-transfer-workspace.files"); return paths.length > 1 ? t("file-transfer-workspace.andMore", [name, paths.length]) : name }
function protocolShort(protocol: FileEndpointView['protocol']): string { return protocol === 'sftp' ? 'SFTP' : protocol === 'ftp' ? 'FTP' : protocol === 'ftps-explicit' ? 'FTPS' : 'FTPS-I' }
function directoryKey(endpointId: string, value: string): string { return JSON.stringify([endpointId, value.replaceAll('\\', '/').replace(/\/+$/, '') || '/']) }
function canDropIntoPane(source: TransferDragSource | undefined, pane: PaneState): boolean { return source === undefined || (source.paneId !== pane.id && !isSameRemoteTransferLocation(source, { endpointId: pane.endpointId, directory: pane.path })) }
function isFinished(state: TransferJobView['state']): boolean { return state === 'completed' || state === 'failed' || state === 'cancelled' }
function isTransferConflict(job: TransferJobView): boolean { return job.state === 'failed' && job.error?.includes('destination already contains') === true }
function formatBytes(value: number): string { if (value < 1024) return `${value} B`; if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`; if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`; return `${(value / 1024 ** 3).toFixed(2)} GB` }
function jobLabel(job: TransferJobView, progress: number): string {
  if (job.errorCode === 'FTP_CONFIRMATION_TIMEOUT') return t("file-transfer-workspace.unconfirmed")
  if (job.error) return job.error
  if (job.state === 'queued') return t("file-transfer-workspace.waitingToTransfer")
  if (job.state === 'scanning') return t("file-transfer-workspace.scanningDirectories")
  if (job.state === 'transferring') {
    if (job.confirmationRemainingMs !== undefined) return t("file-transfer-workspace.confirming", [Math.ceil(job.confirmationRemainingMs / 1000)])
    if (job.finalizing || (job.totalBytes > 0 && job.transferredBytes >= job.totalBytes)) return t("file-transfer-workspace.finalizing")
    const seconds = Math.max(1, (Date.now() - (job.startedAt ?? Date.now())) / 1000)
    const speed = job.transferredBytes / seconds
    const remaining = speed > 0 ? Math.max(0, (job.totalBytes - job.transferredBytes) / speed) : 0
    return `${progress.toFixed(0)}% · ${formatBytes(speed)}/s${remaining > 1 ? t("file-transfer-workspace.expirySuffix", [formatDuration(remaining)]) : ''}`
  }
  if (job.state === 'completed') return t("file-transfer-workspace.completedFiles", [job.completedFiles, job.skippedFiles ? t("file-transfer-workspace.skipped", [job.skippedFiles]) : ''])
  if (job.state === 'cancelled') return t("file-transfer-workspace.cancelled")
  return t("file-transfer-workspace.transferFailed")
}
function jobTimeLabel(job: TransferJobView): string {
  if (job.startedAt === undefined) return t("file-transfer-workspace.created", [formatClock(job.createdAt)])
  const end = job.completedAt ?? Date.now()
  const elapsed = formatElapsed(Math.max(0, end - job.startedAt))
  return job.completedAt === undefined ? t("file-transfer-workspace.executed", [elapsed]) : t("file-transfer-workspace.tookCompleted", [elapsed, formatClock(job.completedAt)])
}
function formatClock(timestamp: number): string { return transferClockFormatter.format(timestamp) }
function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return t("file-transfer-workspace.seconds", [seconds])
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t("file-transfer-workspace.minutesSeconds", [minutes, String(seconds % 60).padStart(2, '0')])
  return t("file-transfer-workspace.hoursMinutes", [Math.floor(minutes / 60), String(minutes % 60).padStart(2, '0')])
}
function formatDuration(seconds: number): string { if (seconds < 60) return t("file-transfer-workspace.seconds", [Math.ceil(seconds)]); const minutes = Math.ceil(seconds / 60); return minutes < 60 ? t("file-transfer-workspace.minutes", [minutes]) : t("file-transfer-workspace.hMin", [Math.floor(minutes / 60), minutes % 60]) }
function UpGlyph(): JSX.Element { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12V4m0 0L4.8 7.2M8 4l3.2 3.2" /></svg> }
function RefreshGlyph(): JSX.Element { return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.2 5.2A5 5 0 1 0 13 9M12.2 5.2V2.5m0 2.7H9.5" /></svg> }
function FileGlyph({ directory }: { directory: boolean }): JSX.Element { return <svg viewBox="0 0 16 16" aria-hidden="true">{directory ? <path d="M2 4.3h4l1.2 1.4H14v6.8H2z" /> : <path d="M3.2 2h6l3.6 3.6V14H3.2zm6 0v3.6h3.6" />}</svg> }
