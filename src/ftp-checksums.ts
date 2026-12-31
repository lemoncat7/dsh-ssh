import type { FTPResponse } from 'basic-ftp'

export interface FileChecksums { sha256?: string; md5?: string }
export interface FileChecksumInfo { checksums?: FileChecksums; canQueryChecksums?: boolean }

const algorithms = [
  { key: 'sha256', label: 'SHA-256', length: 64, legacy: ['XSHA256'] },
  { key: 'md5', label: 'MD5', length: 32, legacy: ['XMD5', 'MD5'] },
] as const

// Accept explicit MLSD facts only. A "unique" fact is an opaque file ID.
export function listingChecksums(facts: string): FileChecksums | undefined {
  const result: FileChecksums = {}
  for (const fact of facts.split(';')) {
    const match = /^(?:[\w-]+\.)?(md5|sha-?256)=([\da-f]+)$/i.exec(fact)
    if (!match) continue
    const value = match[2]!.toLowerCase()
    if (match[1]!.toLowerCase() === 'md5' && value.length === 32) result.md5 = value
    else if (match[1]!.toLowerCase() !== 'md5' && value.length === 64) result.sha256 = value
  }
  return Object.keys(result).length ? result : undefined
}

export function checksumCommands(features: Map<string, string>) {
  const offered = new Map([...features].map(([key, value]) => [key.toUpperCase(), value.toUpperCase()]))
  const hashes = offered.get('HASH')?.replaceAll('*', '').split(';') ?? []
  return algorithms.flatMap(algorithm => {
    const option = hashes.find(name => name === algorithm.label || name === algorithm.label.replace('-', ''))
    const command = option ? 'HASH' : algorithm.legacy.find(name => offered.has(name))
    return command ? [{ ...algorithm, command, option }] : []
  })
}

// Only use advertised control-channel commands. No RETR, local hashing, or shell access.
export async function queryFtpChecksums(commands: ReturnType<typeof checksumCommands>, path: string, size: number,
    known: FileChecksums, send: (command: string) => Promise<FTPResponse>): Promise<FileChecksums> {
  const result = { ...known }
  if (/[\0\r\n]/.test(path)) return result
  for (const { key, label, length, command, option } of commands) {
    if (result[key]) continue
    if (option && (await send('OPTS HASH ' + option)).code !== 200) continue
    const reply = await send(command + ' ' + path)
    if (reply.code < 200 || reply.code >= 300) continue
    let body = reply.message.replace(/^\d{3} +/, '').trim()
    // Some legacy servers return the requested pathname before the checksum.
    if (command !== 'HASH' && body.startsWith(path + ' ')) body = body.slice(path.length + 1).trimStart()
    // HASH replies usually include the algorithm, byte range and path. Do not
    // mistake a hexadecimal filename or a partial checksum for a full digest.
    const match = /^(?:(SHA-?256|MD5) +)?(?:(\d+)-(\d+) +)?([\da-f]+)(?: +(.+))?$/i.exec(body)
    if (!match || match[4]!.length !== length) continue
    if (match[1] && match[1].toUpperCase().replace('-', '') !== label.replace('-', '')) continue
    if (match[2] && (Number(match[2]) !== 0 || Number(match[3]) !== size)) continue
    if (match[5] && match[5] !== path) continue
    result[key] = match[4]!.toLowerCase()
  }
  return result
}
