import assert from 'node:assert/strict'
import test from 'node:test'
import { remoteFileUrl } from '../lib/remote-file-url.js'
import { FtpFileSystemAdapter } from '../lib/ftp-adapter.js'
import { SftpFileSystemAdapter } from '../lib/sftp-adapter.js'

test('remote file URLs use the endpoint host and explicit port without the login name or display label', () => {
  const ftp = { id: 'f', username: 'user@team', host: '192.0.2.1', port: 21, protocol: 'ftp' }
  const ssh = { id: 's', username: 'deploy', host: 'build.example.com', port: 2222 }
  const [source] = new FtpFileSystemAdapter({ ftpProfiles: () => [ftp] }).endpoints()
  const [destination] = new SftpFileSystemAdapter({ profiles: () => [ssh], profile: () => ssh }).endpoints()
  assert.equal(remoteFileUrl(source, '/release/bin/setup.exe'), 'ftp://192.0.2.1:21/release/bin/setup.exe')
  assert.equal(remoteFileUrl(destination, '/srv/build.zip'), 'sftp://build.example.com:2222/srv/build.zip')
  assert.equal(remoteFileUrl(ssh, '/srv'), 'sftp://build.example.com:2222/srv')
})

test('each path component is encoded once, preserving literal escapes, Unicode and URL delimiters', () => {
  const host = { host: 'files.example.com', protocol: 'ftp', port: 2121 }
  const url = remoteFileUrl(host, '/安装 包/a#b?%20.exe')
  assert.equal(url, 'ftp://files.example.com:2121/%E5%AE%89%E8%A3%85%20%E5%8C%85/a%23b%3F%2520.exe')
  assert.equal(decodeURIComponent(new URL(url).pathname), '/安装 包/a#b?%20.exe')
})

test('both TLS variants use ftps and IPv6 gets exactly one pair of brackets', () => {
  const value = { host: '2001:db8::1', protocol: 'ftps-explicit', port: 21 }
  assert.equal(remoteFileUrl(value, '/abc'), 'ftps://[2001:db8::1]:21/abc')
  assert.equal(remoteFileUrl({ host: '[::1]', protocol: 'ftps-implicit', port: 990 }, '/abc'), 'ftps://[::1]:990/abc')
  assert.throws(() => remoteFileUrl({ ...value, host: 'user:password@server' }, '/abc'))
  assert.throws(() => remoteFileUrl({ ...value, port: 0 }, '/abc'))
})
