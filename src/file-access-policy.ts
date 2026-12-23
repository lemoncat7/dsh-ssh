import type { SessionInjection } from './domain.js'

export const TRANSFER_TOOL_NAMES: ReadonlySet<string> = new Set(['file_directory_create', 'file_transfer_start', 'file_transfer_cancel', 'file_download_to_local', 'file_upload_from_local'])

/** SFTP access follows mounted hosts; standalone grants only apply to FTP/FTPS. */
export function fileEndpointIds(access: Pick<SessionInjection, 'profileIds' | 'fileEndpointIds'>): string[] {
  return [...new Set([
    ...(access.profileIds ?? []).map(id => `sftp:${id}`),
    ...(access.fileEndpointIds ?? []).filter(id => id.startsWith('ftp:')),
  ])]
}

export function canTransferFiles(access: SessionInjection, endpointId: string): boolean {
  return fileEndpointIds(access).includes(endpointId) && (endpointId.startsWith('sftp:') || access.filePermission === 'transfer')
}

export function requiresFileApproval(access: SessionInjection, endpointId: string): boolean {
  return endpointId.startsWith('sftp:') ? access.requireCommandApproval !== false : access.requireFileApproval !== false
}
