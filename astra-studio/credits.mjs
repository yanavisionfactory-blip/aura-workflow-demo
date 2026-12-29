// Durable pilot credits and model capacity reservations. One server replica,
// one synchronous atomic ledger on the existing persistent Railway volume.
// Customer credits are quoted per workflow; internal requests are a separate
// bounded resource. No payment, card, provider identity, or connection data
// is stored in this ledger.
import fs from 'node:fs';
import path from 'node:path';
import {executionError,fingerprint} from './execution-engine.mjs';
export const CREDIT_VERSION=1;
const DAY=86400000,LEASE=48*60*60*1000;
const date=t=>new Date(t).toISOString().slice(0,10);
const reset=t=>Date.parse(date(t)+'T00:00:00Z')+DAY;
const positive=(x,fallback)=>Number.isSafeInteger(Number(x))&&Number(x)>0?Math.min(100000,Number(x)):fallback;
const creditError=(message,status=402)=>Object.assign(Error(message),{status});
export function workflowQuote(steps){
 if(!Array.isArray(steps)||steps.length<1||steps.length>10)throw creditError('A workflow needs 1–10 steps.',400);
 return {credits:2+steps.length*2+steps.filter(s=>s.write===true).length,capacity:2+steps.reduce((n,s)=>n+(s.type==='dynamic'?16:s.slug?8:4),0)};
}
export function createCreditLedger({file,legacyUsageFile,regularCredits=50,founderCredits=250,publicCapacity=300,founderCapacity=250,founderUnlimited=false,queueAdmission=false,clock=Date.now}){
 const grants={public:positive(regularCredits,50),founder:positive(founderCredits,250)};
 const limits={public:positive(publicCapacity,300),founder:positive(founderCapacity,250)};
 let data;
 function read(){
  try{const x=JSON.parse(fs.readFileSync(file,'utf8'));if(x.version!==CREDIT_VERSION||!x.accounts||!x.runs||!x.daily)throw Error('Invalid ledger');return x}
  catch(e){if(e.code!=='ENOENT')throw Error('Credit ledger is temporarily unavailable. No new execution is admitted.')}
  let previous=0;try{const x=JSON.parse(fs.readFileSync(legacyUsageFile,'utf8'));if(x.day===date(clock())){if(!Number.isSafeInteger(x.count)||x.count<0)throw Error('Invalid prior counter');previous=x.count}}catch(e){if(e.code!=='ENOENT')throw Error('Previous usage ledger is temporarily unavailable. No new execution is admitted.')}
  // Preserve prior global model usage conservatively during rollout. The
  // newly authorized founder pool is separate; never reset existing public usage.
  return {version:CREDIT_VERSION,day:date(clock()),daily:{public:previous,founder:0},accounts:{},runs:{}};
 }
 function store(){
  try{
   const tmp=file+'.tmp',fd=fs.openSync(tmp,'w',0o600);
   try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
   fs.renameSync(tmp,file);try{const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir)}finally{fs.closeSync(dir)}}catch{}
  }catch{
   // Do not authorize a model call or pretend a debit/hold is durable if
   // the filesystem write failed. Reload the last committed state next time.
   data=undefined;throw creditError('Credit storage is temporarily unavailable. No new execution has been authorized.',503);
  }
 }
 function current(){
  data??=read();
  const t=clock(),d=date(t);
  if(data.day!==d){data.day=d;data.daily={public:0,founder:0}}
  // Reservation leases span midnight and remain protected while active.
  // Dormant workflows retain their paid quote but don't hoard capacity forever.
  for(const r of Object.values(data.runs))if(r.remaining>0&&r.leaseUntil<=t)r.remaining=0;
  // Keep completed records long enough for idempotency and history. An old
  // unfinished run is never deleted: its fixed charge still needs protection.
  for(const [id,r] of Object.entries(data.runs))if(r.finishedAt&&t-r.finishedAt>90*DAY)delete data.runs[id];
  return data;
 }
 function account(owner,kind,make=false){
  current();let a=data.accounts[owner];
  if(a?.day!==data.day){a={day:data.day,spent:0,planAttempts:[],planning:0};if(make)data.accounts[owner]=a}
  return a;
 }
 function outstanding(kind){return Object.values(data.runs).reduce((n,r)=>n+(r.kind===kind&&!r.finishedAt?r.remaining:0),0)}
 const unlimited=kind=>founderUnlimited&&kind==='founder';
 function capacity(kind){return unlimited(kind)?Infinity:Math.max(0,limits[kind]-data.daily[kind]-(queueAdmission?0:outstanding(kind)))}
 function poolError(kind,admission=false){
  if(admission&&queueAdmission)return creditError('Workflow planning is temporarily busy. Your existing workflows will continue automatically.',429);
  if(admission)return creditError('Execution capacity is currently reserved for workflows already in progress. Your plan is saved and no credits have been charged. Try starting again later.',429);
  return executionError('quota',{scope:kind==='founder'?'user_model':'global_model',retryAt:data.daily[kind]>=limits[kind]?reset(clock())+1000:clock()+60000});
 }
 function snapshot(owner,kind){
  const a=account(owner,kind);
  if(unlimited(kind))return {unlimited:true,available:null,allowance:null,refillAt:null,founder:true};
  return {available:Math.max(0,grants[kind]-a.spent),allowance:grants[kind],refillAt:reset(clock()),founder:kind==='founder'};
 }
 function beginPlanning(owner,kind){
  const a=account(owner,kind,true);if(unlimited(kind))return;if(snapshot(owner,kind).available<4)throw creditError('You have fewer than 4 workflow credits left. Your pilot credits replenish at the next daily reset.');
  if(capacity(kind)<2)throw poolError(kind,true);
  a.planAttempts=a.planAttempts.filter(t=>clock()-t<3600000);
  if(a.planAttempts.length>=(kind==='founder'?20:5))throw creditError('You have reached the plan creation limit for this hour. Your saved workflows can still continue.',429);
  a.planAttempts.push(clock());store();
 }
 function reserve({owner,kind,runId,steps,grandfather=false}){
  current();const q=workflowQuote(steps),sig=fingerprint(steps.map(s=>[s.op,s.title,s.instruction,s.provider,s.connectionId]));
  const existing=data.runs[runId];
  if(existing){
   if(existing.owner!==owner||existing.kind!==kind)throw creditError('Workflow credit ownership could not be verified.',403);
   if(existing.finishedAt)throw creditError('This workflow has already finished.',409);
   if(!grandfather&&existing.signature!==sig)throw creditError('The approved plan changed. Create a new plan before starting.',409);
   return {charged:existing.credits,available:snapshot(owner,kind).available};
  }
  const a=account(owner,kind,true),charge=grandfather||unlimited(kind)?0:q.credits;
  if(!grandfather&&!unlimited(kind)&&!queueAdmission&&Object.values(data.runs).filter(x=>x.owner===owner&&!x.finishedAt&&x.remaining>0).length>=(kind==='founder'?4:2))throw creditError('Your other workflows already have reserved execution capacity. Finish one before starting another. No credits have been charged.',429);
  if(!unlimited(kind)&&a.spent+charge>grants[kind])throw creditError('This workflow requires '+charge+' credits. You have '+Math.max(0,grants[kind]-a.spent)+' available. Your plan is saved; credits replenish daily.');
  if(!queueAdmission&&!unlimited(kind)&&q.capacity>limits[kind])throw creditError('This workflow exceeds the available execution capacity. Split it into smaller workflows.',429);
  if(!queueAdmission&&!unlimited(kind)&&capacity(kind)<q.capacity)throw poolError(kind,true);
  a.spent+=charge;data.runs[runId]={owner,kind,signature:sig,credits:charge,remaining:unlimited(kind)||queueAdmission?0:q.capacity,consumed:0,chargedAt:clock(),leaseUntil:clock()+LEASE};store();
  return {charged:charge,available:snapshot(owner,kind).available};
 }
 function consume({owner,kind,runId,steps}){
  current();
  if(runId){
   let r=data.runs[runId];
   if(!r){ // Before the credit migration the user had already approved this run.
    try{reserve({owner,kind,runId,steps,grandfather:true})}catch(e){if(e.status===429)throw poolError(kind);throw e}r=data.runs[runId]
   }
   if(r.owner!==owner||r.kind!==kind||r.finishedAt)throw creditError('Workflow credit ownership could not be verified.',403);
   if(!unlimited(kind)&&data.daily[kind]>=limits[kind])throw poolError(kind);
   if(!unlimited(kind)&&!queueAdmission&&r.remaining<=0){
    // Recovery beyond the initial conservative estimate is included, not
    // charged again. Only use unreserved capacity; never steal another run's.
    if(capacity(kind)<=0)throw poolError(kind);
    r.remaining=Math.min(8,capacity(kind));
   }
   if(r.remaining>0)r.remaining--;r.consumed++;r.leaseUntil=clock()+LEASE;
  }else{
   const a=account(owner,kind,true);
   if(capacity(kind)<=0)throw poolError(kind);
   // Planning attacks cannot burn all the daily public capacity from one
   // workspace; admitted workflow requests are exempt from this planning cap.
   if(!unlimited(kind)&&a.planning>=(kind==='founder'?100:20))throw creditError('Your plan creation allowance has been reached for today. Workflows already started can continue.',429);
   a.planning++;
  }
  data.daily[kind]++;store();
 }
 function finish(owner,runId){
  current();const r=data.runs[runId];if(!r||r.owner!==owner||r.finishedAt)return;
  r.remaining=0;r.finishedAt=clock();store();
 }
 // Reconcile a crash between reservation and workspace commit, or between
 // completion and settlement. Only a verified owner/workflow record is read.
 function reconcile(lookup){
  current();let changed=false;
  for(const [id,r] of Object.entries(data.runs)){
   if(r.finishedAt)continue;const result=lookup(r.owner,id);
   if(result==='completed'||result==='missing'){r.remaining=0;r.finishedAt=clock();changed=true}
   else if(result==='plan'&&r.consumed===0){
    const a=data.accounts[r.owner];if(a?.day===date(r.chargedAt)&&a.day===data.day)a.spent=Math.max(0,a.spent-r.credits);
    delete data.runs[id];changed=true;
   }
  }
  if(changed)store();
 }
 return {snapshot,beginPlanning,reserve,consume,finish,reconcile};
}
