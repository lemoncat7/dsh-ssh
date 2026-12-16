import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { SshProfile, SshState } from './domain.js'

// An open prompt constrains where an input can go. It is never proof of
// identity, authorization or a remote application's echo settings.
export function terminalPrompt(output: string): 'password' | 'verification-code' | undefined {
  const last = stripVTControlCharacters(output.slice(-1024)).split(/[\r\n]/u).at(-1)?.trim() ?? ''
  if (/^(?:enter\s+|请输入\s*)?(?:verification code|one[- ]time (?:code|password)|otp|验证码|动态口令|一次性密码)\s*[:：]$/iu.test(last)) {
    return 'verification-code'
  }
  if (/^(?:\[sudo\]\s*)?(?:(?:enter\s+)?(?:\S+'s\s+)?(?:password|passphrase)(?:\s+for\s+.{1,512})?|(?:请输入\s*)?(?:\S+\s*的\s*)?(?:密码|口令))\s*[:：]$/iu.test(last)) {
    return 'password'
  }
}

export function validatePrivateInput(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)) {
    throw new Error('Sensitive terminal input requires a single nonempty line without control characters (up to 1024 characters)')
  }
}

/** Only the echo on the submitted line is in scope. Never search the rest
 * of a command's output or a later command for the same string. */
export class TerminalInputMask {
  #value = ''
  #pending = ''
  #expiry: NodeJS.Timeout | undefined

  arm(value: string): void {
    validatePrivateInput(value)
    this.clear()
    this.#value = value
    // Bound retention even if the remote end never sends another byte.
    this.#expiry = setTimeout(() => this.clear(), 30_000).unref()
  }

  clear(): void {
    if (!this.#value) return
    clearTimeout(this.#expiry)
    this.#expiry = undefined
    this.#value = ''
    this.#pending = ''
  }

  filter(chunk: string): string {
    if (!this.#value) return chunk
    const text = this.#pending + chunk
    const value = this.#value
    const end = text.search(/[\r\n]/u)
    const line = end < 0 ? text : text.slice(0, end)
    // Compare the whole visible echo, never a substring of a status message
    // or a digit inside a terminal color sequence. An escape may itself
    // arrive in two packets. Keep only a possible echo prefix.
    const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
    const visible = end < 0 ? plain.replace(/\x1b(?:\[[0-?]*[ -/]*)?$/u, '') : plain
    if (end < 0 && text.length <= 8192 && value.startsWith(visible)) {
      this.#pending = text
      return ''
    }
    this.clear()
    if (visible !== value) return text
    let replaced = false
    const masked = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[^\x1b]+/gu, part => {
      if (part.startsWith('\x1b')) return part
      if (replaced) return ''
      replaced = true
      return '[redacted]'
    })
    return masked + (end < 0 ? '' : text.slice(end))
  }
}

/** Local authorization is deliberately outside synced profiles and backups. */
export function terminalTarget(profile: SshProfile, state?: SshState): string {
  const login = profile.credentialId ? state?.credentialEntries.find(entry => entry.id === profile.credentialId) : undefined
  return JSON.stringify([profile.id, profile.host, profile.port, login?.username ?? profile.username, profile.hostFingerprint])
}

export function loginReferences(state: SshState, id: string): number {
  return state.profiles.filter(profile => profile.credentialId === id).length
    + state.ftpProfiles.filter(profile => profile.credentialId === id).length
}

export function terminalCredential(state: SshState, profile: SshProfile,
  binding = state.terminalCredentials?.find(item => item?.profileId === profile.id)): string | undefined {
  if (!binding || !profile.hostFingerprint || binding.target !== terminalTarget(profile, state)) return
  const entry = state.credentialEntries.find(entry => entry.id === binding.entryId)
  if (entry?.authType !== 'password' || entry.updatedAt !== binding.entryUpdatedAt || loginReferences(state, entry.id)) return
  return entry.id
}

export function setTerminalCredential(state: SshState, profile: SshProfile, id: unknown): void {
  const bindings = (state.terminalCredentials ?? []).filter(item => item?.profileId !== profile.id)
  if (id !== null) {
    const entry = state.credentialEntries.find(item => item.id === id)
    if (!profile.hostFingerprint || !entry || entry.authType !== 'password' || id === profile.credentialId || loginReferences(state, entry.id)) {
      throw Object.assign(new Error('Choose a separate password credential for a verified SSH host'), { status: 400 })
    }
    // A new grant must never match a confirmation for a revoked grant,
    // even if the same host and credential are selected again.
    bindings.push({ bindingId: randomUUID(), profileId: profile.id, target: terminalTarget(profile, state), entryId: entry.id, entryUpdatedAt: entry.updatedAt })
  }
  state.terminalCredentials = bindings
}
