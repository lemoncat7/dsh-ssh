import {defineTool,type ParameterSchemaSpec,type ToolDefinition} from '@deepseek-ai/dsh-tools'
import {normalizeProfileDraft,normalizeSecrets} from './domain.js'
import {createPasswordEntry,createSshProfile,createFtpProfile,saveSshLogin} from './profile-creation.js'
import type {SshStore} from './store.js'
import type {SshCredentialVault} from './credentials.js'

export const PROFILE_CREATION_TOOLS=new Set(['ssh_profile_create','ftp_profile_create','ssh_credential_create','ssh_profile_save_to_vault'])
const common={
  name:{type:'string',required:true,description:'Connection display name, 1–80 characters.'},
  host:{type:'string',required:true,description:'Server hostname or IP address, without a URL scheme.'},
  port:{type:'integer',description:'SSH defaults to 22; FTP/explicit FTPS to 21; implicit FTPS to 990.'},
  group:{type:'string',description:'Optional existing or new group name.'},
  tags:{type:'array',items:{type:'string'},description:'Optional connection tags.'},
  connectTimeoutMs:{type:'integer',description:'Connection timeout, 1000–120000 milliseconds.'},
  credentialId:{type:'string',description:'Exact vault entry ID explicitly supplied by the user or returned by an authorized creation in this conversation. Never guess IDs. Omit login secrets when linking an entry.'},
} as const satisfies ParameterSchemaSpec
const secrets={
  password:{type:'string',description:'Connection password supplied by the user; saved in the credential provider, never returned.'},
  privateKey:{type:'string',description:'For SSH private-key authentication: the actual PEM key text, not a path.'},
  passphrase:{type:'string',description:'Optional SSH private-key passphrase.'},
  proxyPassword:{type:'string',description:'Optional inline SSH proxy password.'},
} as const satisfies ParameterSchemaSpec
const output={schema:{type:'string' as const},render:(_args:unknown,value:unknown)=>[{type:'text' as const,text:String(value)}]}

/** Creation saves configuration only; it does not connect or change session mounts. */
export function profileCreationTools(store:SshStore,credentials:SshCredentialVault):ToolDefinition[] {
  // A follow-up may promote only an unchanged login created by this live session.
  // Retain the host ID and revision, never the password.
  const createdHere = new WeakMap<object, Map<string, number>>()
  return [defineTool({
    name:'ssh_profile_create',
    description:'新增 SSH 主机，可同时存入密码库并引用（saveToVault=true），或通过 profile.credentialId 引用已有凭据。 Add a saved SSH host. When asked to save the login to 密码库 / 密钥库, set saveToVault=true in this call. A connection-only password is not a vault entry. Check credential.source and entryId in the result before claiming a vault link. Supports password, PEM private key or SSH agent authentication, grouping and proxies. Secrets use the existing credential provider and are never echoed. Saves only: no network connection, fingerprint trust or automatic session mount. Use existing mount/temporary-access authorization before commands or SFTP. Do not create a duplicate host and port.',
    parameters:{
      saveToVault:{type:'boolean',description:'Only on explicit request: create a password vault entry and link this host in one save. Requires profile.username, authType=password and secrets.password. Do not combine with credentialId.'},
      vaultName:{type:'string',description:'Optional new vault entry name when saveToVault=true. Defaults to the host display name. Never overwrites an existing entry.'},
      profile:{type:'object',required:true,additionalProperties:false,properties:{...common,
        username:{type:'string',description:'Required unless credentialId supplies the login.'},authType:{type:'string',enum:['password','private-key','agent'],description:'Required unless credentialId supplies the authentication method.'},
        hostFingerprint:{type:'string',description:'Only an independently verified fingerprint supplied by the user; omit to keep first-connection verification.'},
        proxy:{type:'object',additionalProperties:false,properties:{type:{type:'string',required:true,enum:['none','saved','http','socks5','jump']},host:{type:'string'},port:{type:'integer'},username:{type:'string'},proxyId:{type:'string'},profileIds:{type:'array',items:{type:'string'}}}},
        keepAliveIntervalMs:{type:'integer'},terminalType:{type:'string'},useDefaultConnectTimeout:{type:'boolean'},rawCommand:{type:'boolean',description:'Send one-shot commands verbatim for restricted ForceCommand hosts; ignores the selected working directory.'},
      }},
      secrets:{type:'object',additionalProperties:false,properties:secrets},
    },output,isConcurrencySafe:()=>false,
    presentCall:args=>({card:'terminal',title:`新增 SSH 主机 · ${args.profile.name}`}),
    async execute(args,exec){
      if(!exec.agent)throw new Error('创建主机需要所属 DSH 会话')
      exec.signal.throwIfAborted()
      const secret=normalizeSecrets(args.secrets)
      const id=args.profile.credentialId?.trim()
      const entry=id ? store.credentialEntry(id) : undefined
      if(id && !entry)throw new Error('所指定的密钥库凭据不存在')
      if(entry && (args.profile.authType && args.profile.authType!==entry.authType || args.profile.username && args.profile.username!==entry.username))
        throw new Error('请省略用户名和认证方式，或确保与所选凭据一致')
      if(entry && (secret.password || secret.privateKey || secret.passphrase))throw new Error('引用已有凭据时请勿同时发送登录密码或私钥')
      const draft=normalizeProfileDraft(entry ? {...args.profile,username:entry.username,authType:entry.authType} : args.profile)
      if(!entry && (draft.authType==='password'&&!secret.password || draft.authType==='private-key'&&!secret.privateKey)){
        throw new Error('请提供所选认证方式的密码或私钥，或指定已有凭据 ID')
      }
      try {
        const profile=await createSshProfile(store,credentials,draft,secret,args)
        if (!profile.credentialId && profile.authType === 'password') {
          const session = exec.agent.session
          const recent = createdHere.get(session) ?? new Map<string, number>()
          recent.set(profile.id, profile.updatedAt)
          createdHere.set(session, recent)
        }
        const credential=profile.credentialId
          ? {source:'vault',entryId:profile.credentialId,entryName:store.credentialEntry(profile.credentialId)?.name,created:args.saveToVault===true}
          : {source:'profile',created:false}
        return JSON.stringify({created:true,profile,credential,endpointId:`sftp:${profile.id}`,connected:false,mounted:false,next:'The host is saved in SSH management. Session access is unchanged; mount it or request authorized temporary access before use.'})
      }catch(error){
        if((error as {code?:string}).code==='DUPLICATE_PROFILE_ENDPOINT')throw Object.assign(new Error('该主机地址和端口已存在，未新增或修改连接'),{code:'DUPLICATE_PROFILE_ENDPOINT'})
        throw error
      }
    },
  }),defineTool({
    name:'ssh_profile_save_to_vault',
    description:'将本会话刚新增的 SSH 主机账号密码转存到密钥库并绑定。 On explicit follow-up only, move an unchanged password login created by ssh_profile_create in this live session to a new vault entry and link the host. No password argument. For older hosts use the profile editor.',
    parameters:{
      profileId:{type:'string',required:true,description:'The exact profile.id returned by ssh_profile_create in this session.'},
      vaultName:{type:'string',description:'Optional unique name. Defaults to the host display name.'},
    },output,isConcurrencySafe:()=>false,
    presentCall:()=>({card:'terminal',title:'将刚新增的 SSH 主机登录凭据转存到密钥库并引用'}),
    async execute(args,exec){
      if(!exec.agent)throw new Error('转存凭据需要所属 DSH 会话')
      exec.signal.throwIfAborted()
      const recent=createdHere.get(exec.agent.session)
      const revision=recent?.get(args.profileId)
      const previous=revision===undefined ? undefined : store.profile(args.profileId)
      if(!previous || previous.updatedAt!==revision || previous.credentialId || previous.authType!=='password')
        throw new Error('仅能转存本会话刚新增且未经修改的主机密码，其他主机请在编辑主机中选择新建密钥库条目并引用')
      const next={...previous,updatedAt:Math.max(Date.now(),previous.updatedAt+1)}
      await saveSshLogin(store,credentials,next,{}, {saveToVault:true,vaultName:args.vaultName},previous,state=>{
        state.profiles=state.profiles.map(item=>item.id===next.id ? next : item)
      })
      recent?.delete(next.id)
      return JSON.stringify({profileId:next.id,linked:true,credential:{source:'vault',created:true,entryId:next.credentialId,entryName:store.credentialEntry(next.credentialId!)?.name}})
    },
  }),defineTool({
    name:'ssh_credential_create',
    description:'单独新增密码库（密钥库）账号密码，返回凭据 ID，不绑定主机。 Only when the user explicitly requests a separate vault entry. For a new SSH host and password together use ssh_profile_create with saveToVault=true instead. Reuse the returned credentialId for additional hosts on request. Never return the password.',
    parameters:{
      name:{type:'string',required:true,description:'Unique vault display name.'},
      username:{type:'string',required:true},
      password:{type:'string',required:true,description:'Login password explicitly supplied by the user.'},
    },output,isConcurrencySafe:()=>false,
    presentCall:args=>({card:'terminal',title:`新增密钥库条目 · ${args.name}`}),
    async execute(args,exec){
      if(!exec.agent)throw new Error('创建凭据需要所属 DSH 会话')
      exec.signal.throwIfAborted()
      const entry=await createPasswordEntry(store,credentials,args.name,args.username,normalizeSecrets({password:args.password}).password)
      return JSON.stringify({created:true,credentialId:entry.id,name:entry.name,username:entry.username,authType:entry.authType,linked:false})
    },
  }),defineTool({
    name:'ftp_profile_create',
    description:'新增 FTP/FTPS 连接 / Add a saved FTP or FTPS connection to the normal file-transfer connection list. Supports password or anonymous login, explicit/implicit TLS, groups and saved proxies. Passwords use the existing credential provider and are never returned. Saves only: no test connection or automatic session authorization; authorize the returned endpoint for browsing/transfer before use.',
    parameters:{
      profile:{type:'object',required:true,additionalProperties:false,properties:{...common,
        protocol:{type:'string',required:true,enum:['ftp','ftps-explicit','ftps-implicit']},
        authMode:{type:'string',enum:['password','anonymous'],description:'Defaults to password.'},
        username:{type:'string',description:'Required only for a connection-specific password. A saved credential supplies its username and password. Anonymous login uses anonymous.'},
        initialPath:{type:'string',description:'Initial remote directory; defaults to /.'},tlsServerName:{type:'string'},
        proxy:{type:'object',additionalProperties:false,properties:{type:{type:'string',required:true,enum:['none','saved']},proxyId:{type:'string'}}},
      }},
      secrets:{type:'object',additionalProperties:false,properties:{password:secrets.password!}},
    },output,isConcurrencySafe:()=>false,
    presentCall:args=>({card:'terminal',title:`新增 FTP 连接 · ${args.profile.name}`}),
    async execute(args,exec){
      if(!exec.agent)throw new Error('创建 FTP 连接需要所属 DSH 会话')
      exec.signal.throwIfAborted()
      const profile=await createFtpProfile(store,credentials,args.profile,args.secrets)
      return JSON.stringify({created:true,profile,endpointId:`ftp:${profile.id}`,connected:false,mounted:false,next:'The connection is saved in File Transfer. Session access is unchanged; authorize this endpoint before browsing or transfer.'})
    },
  })]
}
