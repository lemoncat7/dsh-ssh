import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { connectHttpProxy, connectSocks5Proxy } from '../lib/proxy.js'

async function listen(t, serve) {
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    serve(socket)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const s of sockets) s.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  return server.address().port
}

for (const [protocol, connect] of [['HTTP', connectHttpProxy], ['SOCKS5', connectSocks5Proxy]]) {
  for (const termination of ['abort', 'timeout']) {
    test(`${protocol} closes an established socket on handshake ${termination}`, { timeout: 5000 }, async t => {
      const entered = Promise.withResolvers(), closed = Promise.withResolvers()
      const port = await listen(t, peer => {
        peer.once('close', closed.resolve)
        peer.once('data', () => {
          peer.write(protocol === 'HTTP' ? Buffer.from('HTTP/1.1 ') : Buffer.from([5]))
          entered.resolve()
        })
      })
      const controller = new AbortController()
      const reason = new Error('directory panel closed')
      const pending = connect('127.0.0.1', port, 'remote.test', 21, {}, termination === 'abort' ? 10_000 : 150, controller.signal)
      const failed = assert.rejects(pending, termination === 'abort' ? error => error === reason : /proxy handshake timed out/)
      await entered.promise
      if (termination === 'abort') controller.abort(reason)
      await Promise.all([failed, closed.promise])
    })
  }

  test(`${protocol} preserves coalesced and subsequent tunnel bytes after handing off the socket`, { timeout: 5000 }, async t => {
    const first = Buffer.alloc(40_000, 65), second = Buffer.from(' next bytes\r\n')
    const controller = new AbortController()
    const port = await listen(t, peer => {
      const done = header => {
        peer.once('data', () => peer.end(second))
        peer.write(Buffer.concat([header, first]))
      }
      peer.once('data', () => {
        if (protocol === 'HTTP') return done(Buffer.from('HTTP/1.1 200 Connection established\r\n\r\n'))
        peer.once('data', () => {
          peer.once('data', () => done(Buffer.from([5, 0, 0, 3, 1, 97, 0, 21])))
          peer.write(Buffer.from([1, 0]))
        })
        peer.write(Buffer.from([5, 2]))
      })
    })
    const socket = await connect('127.0.0.1', port, 'remote.test', 21, { username: 'dev', password: 'test' }, 1000, controller.signal)
    t.after(() => socket.destroy())
    controller.abort()
    const received = []
    await new Promise((resolve, reject) => {
      socket.on('data', chunk => received.push(chunk))
      socket.once('end', resolve)
      socket.once('error', reject)
      socket.write('go')
    })
    assert.deepEqual(Buffer.concat(received), Buffer.concat([first, second]))
  })
}

test('partial proxy replies cannot extend the handshake deadline', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers()
  const port = await listen(t, peer => {
    peer.once('data', () => {
      const header = Buffer.from('HTTP/1.1 200 Connection established\r\n\r\n')
      let index = 0
      const timer = setInterval(() => {
        peer.write(header.subarray(index, ++index))
        if (index === header.length) clearInterval(timer)
      }, 20)
      peer.once('close', () => { clearInterval(timer); closed.resolve() })
    })
  })
  await assert.rejects(connectHttpProxy('127.0.0.1', port, 'remote.test', 21, {}, 200), /proxy handshake timed out after 200 ms/)
  await closed.promise
})
