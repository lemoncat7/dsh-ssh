import { Buffer } from 'node:buffer'
import net, { type Socket } from 'node:net'

export interface ProxyCredentials { username?: string; password?: string }

export async function connectHttpProxy(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  credentials: ProxyCredentials,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  return negotiateProxy(proxyHost, proxyPort, timeoutMs, signal, async socket => {
    const authority = `${targetHost}:${targetPort}`
    const headers = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive']
    if (credentials.username !== undefined) {
      const token = Buffer.from(`${credentials.username}:${credentials.password ?? ''}`).toString('base64')
      headers.push(`Proxy-Authorization: Basic ${token}`)
    }
    socket.write(`${headers.join('\r\n')}\r\n\r\n`)
    const response = (await readUntil(socket, Buffer.from('\r\n\r\n'), 32_768)).toString('latin1')
    const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(response)?.[1]
    if (status !== '200') {
      throw new Error(`HTTP proxy CONNECT failed${status === undefined ? '' : ` with status ${status}`}`)
    }
  })
}

export async function connectSocks5Proxy(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  credentials: ProxyCredentials,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  return negotiateProxy(proxyHost, proxyPort, timeoutMs, signal, async socket => {
    const useAuth = credentials.username !== undefined
    socket.write(Buffer.from(useAuth ? [5, 2, 0, 2] : [5, 1, 0]))
    const greeting = await readExact(socket, 2)
    if (greeting[0] !== 5 || greeting[1] === 0xff) throw new Error('SOCKS5 proxy rejected authentication methods')
    if (greeting[1] === 2) {
      const username = Buffer.from(credentials.username ?? '', 'utf8')
      const password = Buffer.from(credentials.password ?? '', 'utf8')
      if (username.length > 255 || password.length > 255) throw new Error('SOCKS5 credentials are too long')
      socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]))
      const auth = await readExact(socket, 2)
      if (auth[1] !== 0) throw new Error('SOCKS5 proxy authentication failed')
    } else if (greeting[1] !== 0) {
      throw new Error(`SOCKS5 proxy selected unsupported authentication method ${String(greeting[1])}`)
    }
    const host = Buffer.from(targetHost, 'utf8')
    if (host.length > 255) throw new Error('SOCKS5 target host is too long')
    socket.write(Buffer.concat([
      Buffer.from([5, 1, 0, 3, host.length]), host,
      Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
    ]))
    const head = await readExact(socket, 4)
    if (head[0] !== 5 || head[1] !== 0) throw new Error(`SOCKS5 proxy connection failed with code ${String(head[1])}`)
    const atyp = head[3]
    if (atyp === 1) await readExact(socket, 4 + 2)
    else if (atyp === 4) await readExact(socket, 16 + 2)
    else if (atyp === 3) {
      const length = (await readExact(socket, 1))[0]
      await readExact(socket, (length ?? 0) + 2)
    } else throw new Error('SOCKS5 proxy returned an invalid address type')
  })
}

async function negotiateProxy(
  host: string, port: number, timeoutMs: number, signal: AbortSignal | undefined,
  handshake: (socket: Socket) => Promise<void>,
): Promise<Socket> {
  const socket = await connectSocket(host, port, timeoutMs, signal)
  let timeoutError: Error | undefined
  const abort = (): void => { socket.destroy() }
  const timer = setTimeout(() => {
    timeoutError = new Error(`proxy handshake timed out after ${timeoutMs} ms`)
    socket.destroy()
  }, timeoutMs)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    await handshake(socket)
    signal?.throwIfAborted()
    return socket
  } catch (error) {
    socket.destroy()
    signal?.throwIfAborted()
    throw timeoutError ?? error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function connectSocket(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => socket.destroy(new Error(`connection to ${host}:${port} timed out`)), timeoutMs)
    const abort = (): void => { socket.destroy(signal?.reason instanceof Error ? signal.reason : new Error('connection was aborted')) }
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); socket.off('error', failed) }
    const failed = (error: Error): void => { cleanup(); reject(error) }
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('connect', () => { cleanup(); resolve(socket) })
    socket.once('error', failed)
  })
}

async function readUntil(socket: Socket, marker: Buffer, max: number): Promise<Buffer> {
  let buffer = Buffer.alloc(0)
  while (true) {
    buffer = Buffer.concat([buffer, await readChunk(socket)])
    const separator = buffer.indexOf(marker)
    const end = separator === -1 ? buffer.length : separator + marker.length
    if (end > max) throw new Error('proxy response exceeded limit')
    if (separator === -1) continue
    if (buffer.length > end) socket.unshift(buffer.subarray(end))
    return buffer.subarray(0, end)
  }
}

async function readExact(socket: Socket, length: number): Promise<Buffer> {
  let buffer = Buffer.alloc(0)
  while (buffer.length < length) buffer = Buffer.concat([buffer, await readChunk(socket)])
  const extra = buffer.subarray(length)
  if (extra.length > 0) socket.unshift(extra)
  return buffer.subarray(0, length)
}

function readChunk(socket: Socket): Promise<Buffer> {
  if (socket.destroyed || socket.readableEnded) return Promise.reject(new Error('proxy closed the connection'))
  return new Promise((resolve, reject) => {
    // Stay in paused/readable mode: the tunnel owner must receive any payload
    // sent alongside or immediately after the final proxy reply.
    const onReadable = (): void => {
      const chunk = socket.read() as Buffer | null
      if (chunk === null) return
      cleanup()
      resolve(chunk)
    }
    const onError = (error: Error): void => { cleanup(); reject(error) }
    const onEnd = (): void => onError(new Error('proxy closed the connection'))
    const cleanup = (): void => {
      socket.off('readable', onReadable)
      socket.off('error', onError)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
    }
    socket.on('readable', onReadable)
    socket.once('error', onError)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    onReadable()
  })
}
