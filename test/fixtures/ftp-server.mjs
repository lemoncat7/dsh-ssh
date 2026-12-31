import net from 'node:net'

export async function createFtpServer({ controlReply, transfer, rootListing, mlsdListing, advertiseMlsd = mlsdListing !== undefined, earlyData = false, interceptControl, port = 0 } = {}) {
  const sockets = new Set()
  const commands = []
  const folders = new Set()
  const passiveServers = new Set()
  let helloLocation = 'root'
  let silent = false, connections = 0
  const control = net.createServer(socket => {
    connections++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    if (interceptControl?.(socket)) return
    socket.setEncoding('utf8')
    socket.write('220 Test FTP ready\r\n')
    let input = ''
    let passive
    let passiveSocket
    let cwd = '/'
    socket.on('data', chunk => {
      if (silent) return
      input += chunk
      while (input.includes('\r\n')) {
        const end = input.indexOf('\r\n')
        const command = input.slice(0, end)
        commands.push(command)
        input = input.slice(end + 2)
        const [verb] = command.split(' ', 1)
        const custom = controlReply?.(command)
        if (custom !== undefined) { socket.write(custom + '\r\n'); continue }
        if (verb === 'USER') socket.write('331 Password required\r\n')
        else if (verb === 'PASS') socket.write('230 Logged in\r\n')
        else if (verb === 'FEAT') socket.write(!advertiseMlsd ? '211 No features\r\n' : '211-Features\r\n MLST type*;size*;modify*;\r\n211 End\r\n')
        else if (verb === 'TYPE' || verb === 'STRU' || verb === 'OPTS') socket.write('200 OK\r\n')
        else if (verb === 'PWD') socket.write(`257 "${cwd}" is current directory\r\n`)
        else if (verb === 'CWD') {
          const target = command.slice(4).trim()
          if (target === '/' || target === '/docs' || target === '/shortcut') { cwd = target === '/shortcut' ? '/docs' : target; socket.write('250 Directory changed\r\n') }
          else socket.write('550 Not a directory\r\n')
        }
        else if (verb === 'MKD') {
          const target = command.slice(4)
          if (target === '/docs/locked') socket.write('550 Permission denied\r\n')
          else if (folders.has(target)) socket.write('550 File exists\r\n')
          else if (!target.startsWith('/docs/')) socket.write('550 Invalid parent\r\n')
          else { folders.add(target); socket.write('257 "' + target + '" created\r\n') }
        }
        else if (verb === 'EPSV') {
          passive = net.createServer(data => { passiveSocket = data })
          passiveServers.add(passive)
          passive.listen(0, '127.0.0.1', () => {
            const address = passive.address()
            socket.write(`229 Entering Extended Passive Mode (|||${address.port}|)\r\n`)
          })
        } else if (transfer && (verb === 'STOR' || verb === 'RETR')) {
          passive.close()
          passiveServers.delete(passive)
          const data = passiveSocket
          passiveSocket = undefined
          sockets.add(data)
          data.on('close', () => sockets.delete(data))
          data.on('error', () => {})
          transfer(verb, socket, data)
        } else if (verb === 'LIST' || verb === 'MLSD') {
          if (earlyData) setTimeout(() => socket.write('150 Opening data connection\r\n'), 30)
          else socket.write('150 Opening data connection\r\n')
          const requested = command.slice(4).trim().split(/\s+/).filter(token => !token.startsWith('-')).at(-1) || cwd
          const root = `${helloLocation === 'root' ? '-rw-r--r-- 1 test test 5 Jan 01 2026 hello.txt\r\n' : ''}drwxr-xr-x 1 test test 0 Jan 01 2026 docs\r\nlrwxrwxrwx 1 test test 4 Jan 01 2026 shortcut -> docs\r\n`
          const docs = `${helloLocation === 'docs' ? '-rw-r--r-- 1 test test 5 Jan 01 2026 hello.txt\r\n' : ''}-rw-r--r-- 1 test test 7 Jan 01 2026 readme.md\r\n`
          const created = [...folders].map(p => 'drwxr-xr-x 1 test test 0 Jan 01 2026 ' + p.slice(6) + '\r\n').join('')
          passiveSocket?.end(verb === 'MLSD' ? mlsdListing : requested === '/docs' ? docs + created : rootListing ?? root)
          setTimeout(() => { socket.write('226 Transfer complete\r\n'); passive?.close(); passiveServers.delete(passive); passiveSocket = undefined }, earlyData ? 60 : 20)
        } else if (verb === 'RNFR') {
          socket.write(command.slice(5).trim() === '/hello.txt' && helloLocation === 'root' ? '350 Ready for destination\r\n' : '550 Not found\r\n')
        } else if (verb === 'RNTO') {
          if (command.slice(5).trim() === '/docs/hello.txt' && helloLocation === 'root') { helloLocation = 'docs'; socket.write('250 Renamed\r\n') } else socket.write('550 Rename failed\r\n')
        } else if (verb === 'DELE') {
          helloLocation = 'deleted'
          socket.write('250 File deleted\r\n')
        } else if (verb === 'QUIT') socket.end('221 Bye\r\n')
        else socket.write('502 Not implemented\r\n')
      }
    })
  })
  await new Promise((resolve, reject) => { control.once('error', reject); control.listen(port, '127.0.0.1', resolve) })
  const address = control.address()
  return {
    commands,
    port: address.port,
    get connections() { return connections },
    stopAccepting() {
      silent = true
      if (control.listening) control.close()
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      for (const server of passiveServers) server.close()
      await new Promise(resolve => control.close(resolve))
    },
  }
}
