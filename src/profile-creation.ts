import {randomBytes} from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {normalizeCredentialEntryDraft,normalizeProfileDraft,normalizeFtpProfileDraft,normalizeSecrets,type SshCredentialPayload,type SshState,type SshProfile,type FtpProfile,type FtpProfileDraft,type CredentialEntry} from './domain.js'
import {findDuplicateProfileEndpoint} from './profile-endpoint.js'
import type {SshStore} from './store.js'
import type {SshCredentialVault} from './credentials.js'

type VaultOptions = { saveToVault?: unknown; vaultName?: unknown }

function invalid(message: string): Error { return Object.assign(new Error(message), { status: 400 }) }

// The new grant is private until the entry and the referencing profile commit together.
export async function createPasswordEntry(
  store: SshStore, credentials: SshCredentialVault, name: unknown, username: string, password: string | undefined,
  attach?: (state: SshState, entry: CredentialEntry) => void,
  beforePersist?: () => Promise<() => Promise<void>>,
): Promise<CredentialEntry> {
  if (!password) throw invalid('请提供要保存到密钥库的登录密码')
  const draft = normalizeCredentialEntryDraft({ name, username, authType: 'password' })
  const now = Date.now()
  const entry: CredentialEntry = { ...draft, id: createId('credential'), createdAt: now, updatedAt: now }
  await credentials.replaceEntry(entry.id, { password })
  try {
    await store.update(state => {
      if (state.credentialEntries.some(item => item.name === entry.name)) {
        throw Object.assign(new Error('密钥库中已有同名条目，请选择已有凭据或更换条目名称'), { status: 409, code: 'DUPLICATE_CREDENTIAL_NAME' })
      }
      state.credentialEntries.push(entry)
      attach?.(state, entry)
    }, beforePersist)
    return entry
  } catch (error) {
    await credentials.deleteEntry(entry.id)
    throw error
  }
}

/** A legacy vault-backed host may still have stale login fields. Only its proxy can be reused. */
export function mergeHostSecrets(previous: SshProfile | undefined, stored: SshCredentialPayload, input: SshCredentialPayload): SshCredentialPayload {
  if (!previous?.credentialId) return { ...stored, ...input }
  return stored.proxyPassword ? { proxyPassword: stored.proxyPassword, ...input } : { ...input }
}

/** Use the same login storage policy for drafts saved by the browser and by the SSH tool. */
export async function saveSshLogin(
  store: SshStore, credentials: SshCredentialVault, profile: SshProfile, secrets: SshCredentialPayload,
  options: VaultOptions, previous: SshProfile | undefined, commit: (state: SshState) => void,
): Promise<void> {
  const { saveToVault, vaultName } = options
  if (saveToVault !== undefined && typeof saveToVault !== 'boolean') throw invalid('saveToVault must be boolean')
  if (!saveToVault && vaultName !== undefined) throw invalid('指定密钥库名称时需要启用 saveToVault')
  if (saveToVault && (profile.credentialId || profile.authType !== 'password')) throw invalid('新建密钥库密码时，请使用独立账号密码，不要同时选择已有凭据')
  if (!saveToVault && !profile.credentialId && previous?.credentialId &&
      (profile.authType === 'password' && !secrets.password || profile.authType === 'private-key' && !secrets.privateKey))
    throw invalid('切换为独立凭据时，请填写登录密码或私钥')
  const original = previous ? await credentials.read(profile.id) : {}
  const local = mergeHostSecrets(previous, original, secrets)
  const shared = saveToVault || profile.credentialId !== undefined
  const proxyPassword = local.proxyPassword
  const own = shared ? (proxyPassword ? { proxyPassword } : {}) : local
  const write = async (value: SshCredentialPayload) => {
    if (Object.keys(value).length) await credentials.replace(profile.id, value)
    else await credentials.delete(profile.id)
  }
  const changed = !isDeepStrictEqual(own, original) || (!previous && !shared)
  const checkAndCommit = (state: SshState) => {
    if (previous && state.profiles.find(p => p.id === previous.id)?.updatedAt !== previous.updatedAt)
      throw Object.assign(new Error('主机已更新，请刷新后重试'), { status: 409 })
    if (profile.credentialId) {
      const entry = state.credentialEntries.find(item => item.id === profile.credentialId)
      if (!entry) throw invalid('密钥库条目不存在，请重新选择')
      profile.username = entry.username
      profile.authType = entry.authType
    }
    commit(state)
  }
  const password = secrets.password ?? (previous?.authType === 'password' && !previous.credentialId && previous.username === profile.username ? original.password : undefined)
  if (saveToVault && !password) throw invalid('请提供要保存到密钥库的登录密码')
  if (changed && !previous) await credentials.replace(profile.id, own)
  const stageEdit = changed && previous ? async () => {
    await write(own)
    return () => write(original)
  } : undefined
  try {
    if (saveToVault) {
      await createPasswordEntry(store, credentials, vaultName ?? profile.name, profile.username, password, (state, entry) => {
        profile.credentialId = entry.id
        checkAndCommit(state)
      }, stageEdit)
    } else {
      await store.update(checkAndCommit, stageEdit)
    }
  } catch (error) {
    if (changed && !previous) await write(original)
    throw error
  }
}

export async function createSshProfile(store:SshStore,credentials:SshCredentialVault,input:unknown,secretInput:unknown,options:VaultOptions={}):Promise<SshProfile> {
  const draft=normalizeProfileDraft(input),secrets=normalizeSecrets(secretInput),now=Date.now()
  const profile:SshProfile={...draft,id:createId('host'),port:draft.port??22,proxy:draft.proxy??{type:'none'},keepAliveIntervalMs:draft.keepAliveIntervalMs??15_000,connectTimeoutMs:draft.connectTimeoutMs??15_000,terminalType:draft.terminalType??'xterm-256color',tags:draft.tags??[],createdAt:now,updatedAt:now}
  await saveSshLogin(store, credentials, profile, secrets, options, undefined, state => {
    const duplicate=findDuplicateProfileEndpoint(state.profiles,profile)
    if(duplicate)throw Object.assign(new Error(`该主机地址和端口已存在：${duplicate.name}`),{status:409,code:'DUPLICATE_PROFILE_ENDPOINT'})
    state.profiles.push(profile)
  })
  return profile
}

export function requiredPasswordCredential(store: SshStore, id: string): CredentialEntry {
  const entry = store.credentialEntry(id)
  if (!entry) throw Object.assign(new Error('credential entry was not found'), { status: 404 })
  if (entry.authType !== 'password') throw Object.assign(new Error('FTP connections require a password credential'), { status: 400 })
  return entry
}

export function resolveFtpProfileDraft(store: SshStore, input: unknown): FtpProfileDraft {
  return normalizeFtpProfileDraft(input, id => requiredPasswordCredential(store, id).username)
}

/** FTP passwords remain in the credential provider, outside profile state. */
export async function createFtpProfile(store:SshStore,credentials:SshCredentialVault,input:unknown,secretInput:unknown):Promise<FtpProfile> {
  const draft=resolveFtpProfileDraft(store,input),secrets=normalizeSecrets(secretInput),now=Date.now()
  if(draft.authMode!=='anonymous'&&draft.credentialId===undefined&&!secrets.password)throw Object.assign(new Error('FTP password is required'),{status:400})
  const profile:FtpProfile={...draft,id:createId('ftp'),port:draft.port??(draft.protocol==='ftps-implicit'?990:21),proxy:draft.proxy??{type:'none'},initialPath:draft.initialPath??'/',connectTimeoutMs:draft.connectTimeoutMs??15_000,createdAt:now,updatedAt:now}
  if(profile.authMode!=='anonymous'&&profile.credentialId===undefined)await credentials.replaceFtp(profile.id,{password:secrets.password!})
  try {await store.update(state=>{state.ftpProfiles.push(profile)})}
  catch(error){if(profile.credentialId===undefined)await credentials.deleteFtp(profile.id).catch(()=>{});throw error}
  return profile
}

function createId(prefix:string):string{return `${prefix}-${randomBytes(10).toString('hex')}`}
