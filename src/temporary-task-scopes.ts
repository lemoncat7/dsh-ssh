import type {SshProfile} from './domain.js'
import {profileIdentity} from './chat-authorization.js'
interface Scope {valid:()=>boolean;owner:string;turn:number;profile:SshProfile;identity:string;done:boolean;children:Map<string,{runId:string;retained:boolean;ended?:boolean}>;jobs:Map<string,{owner:string;claim?:number}>; continuations:Set<string>;controller:AbortController;timer:ReturnType<typeof setTimeout>}
/** Host-owned lifecycle edges extend one authorization to its actual child work. */
export class TemporaryTaskScopes {
 private scopes=new Set<Scope>()
 constructor(private readonly profile:(id:string)=>SshProfile|undefined,private readonly jobActive:(owner:string,id:string)=>boolean=()=>false){}
 grant(owner:string,turn:number,profile:SshProfile,valid:()=>boolean=()=>true):void {
  this.prune()
  if(this.scopes.size>=256)throw Error('临时任务授权已达上限')
  const scope:Scope={valid,owner,turn,profile,identity:profileIdentity(profile),done:false,children:new Map(),jobs:new Map(),continuations:new Set(),controller:new AbortController(),timer:undefined!}
  scope.timer=setTimeout(()=>this.remove(scope),3600000);scope.timer.unref?.();this.scopes.add(scope)
 }
 signal(sessionId:string,turn:number,profile:SshProfile):AbortSignal|undefined {
  this.prune();return [...this.scopes].find(s=>(s.owner===sessionId&&s.turn===turn&&!s.done||s.children.has(sessionId)||s.continuations.has(JSON.stringify([sessionId,turn])))&&s.profile.id===profile.id&&s.identity===profileIdentity(profile))?.controller.signal
 }
 childStart(parent:string,turn:number,id:string,runId:string,retained:boolean):void {
  this.prune()
  for(const scope of this.scopes)if(scope.owner===parent&&scope.turn===turn&&!scope.done||scope.children.has(parent)||scope.children.has(id)||scope.continuations.has(JSON.stringify([parent,turn])))scope.children.set(id,{runId,retained})
 }
 childEnd(id:string,runId:string):void {
  for(const scope of this.scopes){const child=scope.children.get(id);if(child?.runId===runId)child.ended=true}
  this.prune()
 }
 childCleaned(owner:string,id:string):void {for(const scope of this.scopes)if(scope.owner===owner||scope.children.has(owner)){scope.children.delete(id);for(const [key,job] of scope.jobs)if(job.owner===id)scope.jobs.delete(key)};this.prune()}
 job(owner:string,turn:number,id:string):void {for(const scope of this.scopes)if(scope.owner===owner&&scope.turn===turn&&!scope.done||scope.children.has(owner)||scope.continuations.has(JSON.stringify([owner,turn])))scope.jobs.set(id,{owner})}
 resumeJob(owner:string,turn:number,id:string):void {
  for(const scope of this.scopes){const job=scope.jobs.get(id);if(job?.owner===owner&&job.claim===undefined){job.claim=turn;scope.continuations.add(JSON.stringify([owner,turn]))}}
 }
 finishTurn(owner:string,turn:number):void {
  for(const scope of this.scopes){
   if(scope.owner===owner&&scope.turn===turn)scope.done=true
   scope.continuations.delete(JSON.stringify([owner,turn]))
   for(const [id,job] of scope.jobs)if(job.owner===owner&&job.claim===turn&&!this.jobActive(owner,id))scope.jobs.delete(id)
  }
  this.prune()
 }
 revoke(owner:string,descendants=false):void {for(const scope of [...this.scopes])if(scope.owner===owner||descendants&&scope.children.has(owner))this.remove(scope)}
 clear():void {for(const scope of [...this.scopes])this.remove(scope)}
 prune():void {
  for(const scope of [...this.scopes]){
   if(!scope.valid()||!this.profile(scope.profile.id)||profileIdentity(this.profile(scope.profile.id)!)!==scope.identity){this.remove(scope);continue}
   for(const [id,child] of scope.children)if(child.ended&&!child.retained&&![...scope.jobs.values()].some(job=>job.owner===id))scope.children.delete(id)
   if(scope.done&&!scope.children.size&&!scope.jobs.size)this.remove(scope)
  }
 }
 private remove(scope:Scope):void {clearTimeout(scope.timer);scope.controller.abort(new Error('临时 SSH 任务授权已结束'));this.scopes.delete(scope)}
}
