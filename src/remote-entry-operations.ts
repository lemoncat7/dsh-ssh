import type { RemoteFileSystemSession } from './remote-files.js'
import { normalizeRemotePath, remoteJoin, remoteName } from './remote-files.js'
import { isRemoteDirectoryName } from './remote-directory-name.js'

export interface RemoteEntrySelection {
  directory: string
  paths: string[]
}

export interface RemoteEntryMove extends RemoteEntrySelection {
  destinationDirectory: string
}

export function parseDirectoryCreateRequest(input: Record<string, unknown>): { directory: string; name: string } {
  const { directory, name } = input
  if (typeof directory !== 'string' || !directory || directory.trim() !== directory || directory.length > 4096 || /[\0\r\n]/.test(directory)) {
    throw operationError(400, 'Invalid parent directory')
  }
  if (!isRemoteDirectoryName(name)) throw operationError(400, 'name must be a single folder name without leading or trailing whitespace')
  return { directory, name }
}

export async function createRemoteDirectory(session: RemoteFileSystemSession, request: { directory: string; name: string }, signal: AbortSignal, authorize: () => void): Promise<{ path: string }> {
  signal.throwIfAborted()
  authorize()
  const parent = await session.list(request.directory, signal)
  signal.throwIfAborted()
  authorize()
  const conflict = () => Object.assign(operationError(409, 'A file or folder with this name already exists'), { code: 'DIRECTORY_EXISTS' })
  if (parent.entries.some(entry => entry.name === request.name)) throw conflict()
  const path = remoteJoin(parent.path, request.name)
  if (path.length > 4096 || /[\0\r\n]/.test(path)) throw operationError(400, 'Invalid remote directory path')
  try {
    await session.createDirectory(path, signal)
  } catch (error) {
    signal.throwIfAborted()
    const code = (error as { code?: unknown } | null)?.code
    const message = error instanceof Error ? error.message : ''
    if (code === 'EEXIST' || /already exists?|file exists|已存在/i.test(message)) throw conflict()
    if (code === 3 || code === 'EACCES' || code === 'EPERM' || /permission denied|access (?:is )?denied|not permitted|not allowed|insufficient.*(?:permission|privilege)|read.only|拒绝访问|没有权限/i.test(message)) {
      throw Object.assign(operationError(403, 'Permission denied creating a folder in this directory'), { code: 'DIRECTORY_PERMISSION_DENIED' })
    }
    if (code === 550 || code === 553 || code === 4) {
      throw Object.assign(operationError(422, 'The server refused to create the folder. Check the name and write permissions.'), { code: 'DIRECTORY_REJECTED' })
    }
    throw error
  }
  return { path }
}

export async function deleteRemoteEntries(session: RemoteFileSystemSession, selection: RemoteEntrySelection): Promise<void> {
  const directory = await session.list(selection.directory)
  assertDirectChildren(directory.path, directory.entries.map(entry => entry.path), selection.paths)
  for (const path of selection.paths) await session.remove(path, true)
}

export async function moveRemoteEntries(session: RemoteFileSystemSession, request: RemoteEntryMove): Promise<void> {
  const source = await session.list(request.directory)
  const destination = await session.list(request.destinationDirectory)
  if (sameRemotePath(source.path, destination.path)) return
  assertDirectChildren(source.path, source.entries.map(entry => entry.path), request.paths)
  for (const path of request.paths) if (isRemoteDescendant(path, destination.path)) throw operationError(400, 'a directory cannot be moved into itself or one of its descendants')
  const destinationNames = new Set(destination.entries.map(entry => entry.name))
  for (const path of request.paths) if (destinationNames.has(remoteName(path))) throw operationError(409, `destination already contains ${remoteName(path)}`)
  for (const path of request.paths) await session.move(path, remoteJoin(destination.path, remoteName(path)))
}

function assertDirectChildren(directory: string, availablePaths: string[], requestedPaths: string[]): void {
  const available = new Set(availablePaths)
  for (const path of requestedPaths) if (!available.has(path)) throw operationError(404, `remote path ${path} is not a direct child of ${directory}`)
}

function sameRemotePath(left: string, right: string): boolean { return comparableRemotePath(left) === comparableRemotePath(right) }
function isRemoteDescendant(parent: string, target: string): boolean {
  const normalizedParent = comparableRemotePath(parent)
  const normalizedTarget = comparableRemotePath(target)
  return normalizedTarget === normalizedParent || normalizedTarget.startsWith(`${normalizedParent}/`)
}
function comparableRemotePath(value: string): string { return normalizeRemotePath(value).replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/' }
function operationError(status: number, message: string): Error { return Object.assign(new Error(message), { status }) }

export function parseRenameRequest(input: Record<string, unknown>) {
  const { sourceName } = input
  if (!isRemoteDirectoryName(sourceName)) throw operationError(400, 'Invalid original name')
  return { ...parseDirectoryCreateRequest(input), sourceName }
}

export async function renameRemoteEntry(session: RemoteFileSystemSession, request: ReturnType<typeof parseRenameRequest>, signal: AbortSignal, authorize: () => void): Promise<{ path: string }> {
  signal.throwIfAborted()
  authorize()
  const parent = await session.list(request.directory, signal)
  signal.throwIfAborted()
  authorize()
  const source = parent.entries.find(entry => entry.name === request.sourceName)
  if (!source || source.path !== remoteJoin(parent.path, request.sourceName)) throw operationError(404, 'The original file or folder was not found')
  if (request.sourceName === request.name) return { path: source.path }
  const path = remoteJoin(parent.path, request.name)
  if (path.length > 4096 || /[\0\r\n]/.test(path)) throw operationError(400, 'Invalid remote path')
  const conflict = () => Object.assign(operationError(409, 'A file or folder with this name already exists'), { code: 'RENAME_EXISTS' })
  if (parent.entries.some(entry => entry.name === request.name)) throw conflict()
  try { await session.move(source.path, path, signal, authorize) }
  catch (error) {
    if (error instanceof Error && /already (contains|exists)|file exists|已存在/i.test(error.message)) throw conflict()
    throw error
  }
  return { path }
}
