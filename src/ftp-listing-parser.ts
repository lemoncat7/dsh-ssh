import { listingChecksums } from './ftp-checksums.js'
import { FileInfo, FileType } from 'basic-ftp'
import * as dos from 'basic-ftp/dist/parseListDOS.js'
import * as mlsd from 'basic-ftp/dist/parseListMLSD.js'
import * as unix from 'basic-ftp/dist/parseListUnix.js'

export class FtpListingFormatError extends Error {
  constructor() {
    super('FTP 服务器返回的目录列表格式无法识别。请提供一行保留列格式、已隐去文件名的 LIST 样例。')
  }
}

// EPLF uses comma-terminated facts, one tab, and the verbatim filename.
function parseEplf(line: string): FileInfo | undefined {
  const tab = line.indexOf('\t')
  if (tab < 2 || line[tab - 1] !== ',' || tab === line.length - 1) throw new FtpListingFormatError()
  const name = line.slice(tab + 1)
  if (name === '.' || name === '..') return undefined
  const entry = new FileInfo(name)
  const facts = line.slice(1, tab - 1).split(',')
  if (facts.includes('/')) entry.type = facts.includes('r') ? FileType.Unknown : FileType.Directory
  else if (facts.includes('r')) entry.type = FileType.File
  for (const fact of facts) {
    if (/^s\d+$/.test(fact)) entry.size = Number(fact.slice(1))
    if (/^m\d+$/.test(fact)) {
      const date = new Date(Number(fact.slice(1)) * 1000)
      if (Number.isFinite(date.getTime())) entry.modifiedAt = date
    }
  }
  return entry
}

export function parseFtpListing(text: string): FileInfo[] {
  const entries: FileInfo[] = []
  for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || /^total\s+\d+\s*$/i.test(line)) continue
    let entry: FileInfo | undefined
    let mlsdRecord = false
    if (line.startsWith('+')) {
      entry = parseEplf(line)
    } else if (dos.testLine(line.trimStart())) {
      entry = dos.parseLine(line.trimStart())
    } else {
      // GNU ls and BSD ls append a context or extended-attributes marker.
      line = line.replace(/^(\s*[bcdelfmpSs-][rwxstSTL-]{9})[.@](?=\s)/, '$1')
      if (unix.testLine(line)) entry = unix.parseLine(line)
      else if (mlsd.testLine(line)) {
        const split = line.indexOf(' ')
        if (split < 0 || split === line.length - 1 || (split > 0 && line[split - 1] !== ';')) throw new FtpListingFormatError()
        try { entry = mlsd.parseLine(line) }
        catch { throw new FtpListingFormatError() }
        if (entry && entry.type === FileType.Unknown && !entry.rawModifiedAt && !entry.size) throw new FtpListingFormatError()
        if (entry?.isFile) {
          const checksums = listingChecksums(line.slice(0, split))
          if (checksums) Object.assign(entry, { checksums })
        }
        mlsdRecord = true
      } else throw new FtpListingFormatError()
    }
    if (!entry) continue // Self and parent directory entries.
    if (!entry.name || entry.name === '.' || entry.name === '..' || /[\\\x00\r\n]/.test(entry.name) || (!mlsdRecord && entry.name.includes('/'))) {
      throw new FtpListingFormatError()
    }
    entries.push(entry)
  }
  // Preserve MLSD unique-id link resolution. It drops the extra absolute-path
  // records some servers send solely to describe the target of a symlink.
  const children = mlsd.transformList(entries)
  if (children.length !== entries.length) {
    const linkIds = new Set(children.filter(entry => entry.isSymbolicLink).map(entry => entry.uniqueID))
    if (entries.some(entry => entry.name.includes('/') && (!entry.uniqueID || !linkIds.has(entry.uniqueID)))) {
      throw new FtpListingFormatError()
    }
  }
  return children
}
