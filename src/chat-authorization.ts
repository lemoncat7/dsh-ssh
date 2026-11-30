import {createHash} from 'node:crypto'
import type {SessionEvent} from '@deepseek-ai/dsh-session'
import type {SessionInjection,SshProfile} from './domain.js'
import {hasName,currentHumanText,consentMatches} from './temporary-consent.js'

export function profileIdentity(profile:SshProfile):string {
 return createHash('sha256').update(JSON.stringify(profile)).digest('hex')
}
export function commandAuthorized(access:SessionInjection|undefined,profile:SshProfile):boolean {
 return !!access?.profileIds.includes(profile.id)&&(access.requireCommandApproval===false||access.commandAuthorizations?.[profile.id]===profileIdentity(profile))
}
/** The speaker is taken from a host/plugin provenance record, never the quoted chat text. */
export function humanAuthorizationContext(events:readonly SessionEvent[],turn:number):{text:string;actor:string}|undefined {
 const raw=currentHumanText(events,turn)
 if(raw===undefined)return
 const message=[...events].reverse().find(e=>e.type==='user/message'&&e.data.source.kind==='user')
 if(message?.type!=='user/message')return
 const origin=[...events].reverse().find(e=>String(e.type)==='plugin:dsh-partner/input-origin'&&(e.data as unknown as {messageId?:string}).messageId===message.data.id)
 if(origin){
  const data=origin.data as unknown as {channelId:string;userId:string;imageRequest?:string}
  let text=typeof data.imageRequest==='string'?data.imageRequest:raw
  if(text.includes('当前群内发言：'))text=text.slice(text.indexOf('当前群内发言：')+'当前群内发言：'.length).replace(/^[\s\S]*?\[QQ 群[^\n]*\]\s*/u,'')
  if(text.includes('当前发言：'))text=text.slice(text.indexOf('当前发言：')+'当前发言：'.length)
  return {text:text.replace(/^\s*\[对方 @ 了你\]\s*/u,'').trim(),actor:JSON.stringify([data.channelId,data.userId])}
 }
 // Hosts without channel provenance keep their native human identity when supplied.
 const source=message.data.source as unknown as Record<string,unknown>
 return {text:raw,actor:JSON.stringify([source.userId??source.senderId??'local',source.channelId??''])}
}
export type AuthorizationChoice='mount'|'temporary'|'cancel'
export function pendingAuthorizationChoice(text:string):AuthorizationChoice|undefined {
 const value=text.trim().replace(/[。.!！\s]+$/gu,'')
 if(/^(?:1|挂载|挂载到当前会话|挂载到会话|本会话挂载)$/u.test(value))return 'mount'
 if(/^(?:2|临时|临时授权|临时授权本次任务|仅本次任务|同意|允许|可以|好的?|行|没问题|确认临时访问|yes|ok)$/iu.test(value))return 'temporary'
 if(/^(?:0|取消|拒绝|不同意|不要授权)$/u.test(value))return 'cancel'
}
export function explicitAuthorizationChoice(text:string,profile:SshProfile):AuthorizationChoice|undefined {
 const names=[profile.id,profile.name,profile.host]
 if(!names.some(name=>hasName(text,name)))return
 if(/^(?:请)?(?:把\s*)?(?:挂载|将[^\n]*挂载|把[^\n]*挂载)/u.test(text)&&!/[?？`<>“”「」"'\n]|不要|取消|是否|如果|例如|他说/u.test(text))return 'mount'
 if(consentMatches(text,profile))return 'temporary'
}

/** Other speakers may chat between the request and its owner's next answer. */
export function nextAuthorizationAnswer(events:readonly SessionEvent[],from:number,to:number,actor:string):boolean {
 let turn=-1
 const origins=new Map<string,string>()
 for(const event of events){
  if(event.type==='turn/start')turn=event.data.turn
  if(turn>=to)break
  if(String(event.type)==='plugin:dsh-partner/input-origin'){
   const data=event.data as unknown as {messageId:string;channelId:string;userId:string}
   origins.set(data.messageId,JSON.stringify([data.channelId,data.userId]))
  }
  if(turn<=from||event.type!=='user/message'||event.data.source.kind!=='user')continue
  const source=event.data.source as unknown as Record<string,unknown>
  const speaker=origins.get(event.data.id)??JSON.stringify([source.userId??source.senderId??'local',source.channelId??''])
  if(speaker===actor)return false
 }
 return true
}
