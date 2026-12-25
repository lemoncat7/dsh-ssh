import type { ActivityProfileView } from './client-api.js'

export type RemoteUrlTarget = Pick<ActivityProfileView, 'host' | 'port' | 'protocol' | 'kind'>

/** Build the remote address, never the authenticated DSH download route or the user@host display label. */
export function remoteFileUrl(target: RemoteUrlTarget, path: string): string {
  const { host, port, protocol = target.kind === 'ftp' ? 'ftp' : 'sftp' } = target
  if (!host || /[\s\\/@?#]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid remote address')
  }
  const scheme = protocol === 'ftps-explicit' || protocol === 'ftps-implicit' ? 'ftps' : protocol
  const hostname = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host
  // The URL serializer would drop the default FTP port. Keep the configured port explicit.
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  return scheme + '://' + hostname + ':' + port + (encodedPath.startsWith('/') ? '' : '/') + encodedPath
}
