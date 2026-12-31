import { Client, FTPError, type FileInfo } from 'basic-ftp'
import { FtpListingFormatError, parseFtpListing } from './ftp-listing-parser.js'
import { checksumCommands } from './ftp-checksums.js'

type DirectoryCommand = 'LIST' | 'MLSD'

export class FtpListingClient extends Client {
  checksumMethods: ReturnType<typeof checksumCommands> = []

  override async features(): Promise<Map<string, string>> {
    const features = await super.features()
    this.checksumMethods = checksumCommands(features)
    return features
  }

  override parseList = parseFtpListing
  private directoryCommand?: DirectoryCommand

  override async list(path = ''): Promise<FileInfo[]> {
    let emptyMlsd = false
    let sawNonemptyListing = false
    if (!this.directoryCommand) {
      try {
        const entries = await super.list(path)
        // Some servers advertise MLSD but send no facts or omit regular files.
        if (entries.length || this.availableListCommands[0] !== 'MLSD') return entries
        emptyMlsd = true
      } catch (error) {
        // basic-ftp tries other commands for FTP reply errors, but stops immediately
        // if the data arrived successfully and the listing could not be parsed.
        if (error instanceof FtpListingFormatError) sawNonemptyListing = true
        else if (!unsupportedCommand(error)) throw error
      }
    }

    const previous = path ? await this.pwd() : undefined
    if (path) await this.cd(path)
    try {
      // Removing path/options fixes servers that put usage text on the data
      // channel. MLSD can also work on servers with an incomplete FEAT reply.
      const commands: DirectoryCommand[] = this.directoryCommand === 'MLSD' ? ['MLSD', 'LIST'] : ['LIST', 'MLSD']
      for (const command of commands) {
        await this.prepareTransfer(this.ftp)
        let entries: FileInfo[]
        try {
          entries = await this._requestListWithCommand(command)
        } catch (error) {
          if (error instanceof FtpListingFormatError) {
            sawNonemptyListing = true
            continue
          }
          if (unsupportedCommand(error)) continue
          throw error
        }
        if (!entries.length && sawNonemptyListing) continue
        if (!emptyMlsd || entries.length) this.directoryCommand = command
        return entries
      }
      if (emptyMlsd && !sawNonemptyListing) return []
      throw new FtpListingFormatError()
    } finally {
      if (previous !== undefined && !this.closed) await this.cd(previous)
    }
  }
}

function unsupportedCommand(error: unknown): boolean {
  return error instanceof FTPError && [500, 501, 502, 504].includes(error.code)
}
