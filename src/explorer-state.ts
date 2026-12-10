import type { ActivityProfileView, SftpDirectoryView, SftpEntryView } from './client-api.js'
import type { FileEntrySortKey, FileEntrySortDirection } from './file-entry-sort.js'

/** Navigation metadata only, scoped by session/host. Never retain file bodies. */
export interface ExplorerState { directory: string; openedFile?: SftpEntryView; scrollTop: number; sort?: { key: FileEntrySortKey; direction: FileEntrySortDirection } }
const states = new Map<string, ExplorerState>()
const limit = 128
// Only keep the most recent listing for each remote browser. Refresh and
// navigation always read the server; the snapshot is only used on remount.
const listings = new Map<string, { directory: SftpDirectoryView; expiresAt: number }>()
const listingTtlMs = 60_000
const maxListings = 16
const maxListingEntries = 2000
export function explorerStateKey(sessionId: string, profileId?: string): string {
  return JSON.stringify([sessionId, profileId ?? null])
}

export function remoteExplorerKey(sessionId: string, profile: ActivityProfileView, browsingRevision?: string): string {
  return JSON.stringify(sessionId) + ':' + JSON.stringify([browsingRevision, profile.endpointId ?? profile.id, profile.protocol, profile.host, profile.port,
    profile.username, profile.kind === 'ftp' ? profile.cwd : profile.mountedDirectories?.map(({ id, path }) => [id, path])])
}

export function pruneRemoteExplorerStates(sessionId: string, profiles: ActivityProfileView[], browsingRevision?: string): void {
  const prefix = JSON.stringify(sessionId) + ':'
  const allowed = new Set(profiles.map(profile => remoteExplorerKey(sessionId, profile, browsingRevision)))
  for (const cache of [listings, states]) {
    for (const key of cache.keys()) if (key.startsWith(prefix) && !allowed.has(key)) cache.delete(key)
  }
}

export function rememberRemoteListing(key: string, directory: SftpDirectoryView): void {
  listings.delete(key)
  if (directory.entries.length > maxListingEntries) return
  listings.set(key, { directory, expiresAt: Date.now() + listingTtlMs })
  if (listings.size > maxListings) listings.delete(listings.keys().next().value!)
}
export function forgetRemoteListing(key: string | undefined): void {
  if (key !== undefined) listings.delete(key)
}
export function recentRemoteListing(key: string | undefined, path: string): SftpDirectoryView | undefined {
  if (key === undefined) return
  const saved = listings.get(key)
  if (saved && saved.expiresAt > Date.now() && saved.directory.path === path) return saved.directory
  listings.delete(key)
}
export function readExplorerState(key: string | undefined): ExplorerState | undefined {
  return key === undefined ? undefined : states.get(key)
}
export function saveExplorerState(key: string | undefined, state: ExplorerState): void {
  if (key === undefined) return
  states.delete(key); states.set(key, { ...state, ...(state.sort ? { sort: { ...state.sort } } : {}), ...(state.openedFile ? { openedFile: { ...state.openedFile } } : {}) })
  while (states.size > limit) states.delete(states.keys().next().value!)
}
