// AURA Execution Engine V2. No provider credentials or user data are logged.
// The job scheduler operates on persisted workflow states; provider adapters
// supply only scoped, schema-validated operations. Never replay a mutation.
import crypto from 'node:crypto';
export const ENGINE_VERSION=2;
export const RECOVERY_VERSION=1;
const kinds=new Set(['invalid_range','invalid_input','authorization','not_found','rate_limit','transient','unknown','schema_changed','connection_required','account_selection','quota','unconfirmed','grounding_required','interrupted','evidence_incomplete']);
const message={
 invalid_range:'The requested spreadsheet range does not match the available worksheets.',
 invalid_input:'The app rejected the action parameters. Check the required inputs.',
 authorization:'The app rejected this account’s authorization. Check its access or reconnect it.',
 not_found:'The requested resource was not found in this connected account. Check that it exists and can be accessed.',
 rate_limit:'The app is rate-limiting requests. Try again shortly.',
 transient:'The app is temporarily unavailable. Try again shortly.',
 unknown:'The app did not confirm a successful result. Check the connection or try again.',
 schema_changed:'This app action has changed since the plan was created. Rebuild the plan to review its current inputs.',
 connection_required:'Connect the required app account, then resume this step.',
 account_selection:'Choose the account that should be used for this step.',
 quota:'Workflow execution is temporarily unavailable because a usage limit was reached. Try again later.',
 unconfirmed:'The app did not return a confirmed result.',
 grounding_required:'AURA could not verify the requested resource. Select the exact resource or enter its ID.',
 evidence_incomplete:'The app returned incomplete or mismatched evidence. AURA could not verify the requested result.',
 interrupted:'The execution attempt was interrupted. Resume this step to try again safely.'
};
const obj=x=>x&&typeof x==='object';
const stable=x=>Array.isArray(x)?'['+x.map(stable).join(',')+']':obj(x)?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x);
export const fingerprint=x=>crypto.createHash('sha256').update(stable(x)||'null').digest('hex');
export function executionError(kind,{status,detail,retryAfter,retryAt,scope}={}){
 const safe=kinds.has(kind)?kind:'unknown';
 // detail is for locally generated, allowlisted UI instructions only.
 return Object.assign(Error(detail||message[safe]),{failureKind:safe,providerStatus:status||undefined,retryAfter:Math.max(0,Math.min(86400,Number(retryAfter)||0)),retryAt:Number.isFinite(retryAt)?retryAt:undefined,scope:['user_model','global_model','model_billing','model_rate','app'].includes(scope)?scope:undefined,safeDetail:!!detail});
}
function diagnostic(value){
 // Traverse only response-envelope error fields, never arbitrary business records.
 const chunks=[],codes=[];let budget=16000;
 function visit(v,depth=0){
  if(depth>7||budget<=0||v==null)return;
  if(typeof v==='number'){if(v>=400&&v<=599)codes.push(v);return}
  if(typeof v==='string'){
   const piece=v.slice(0,Math.min(3000,budget));budget-=piece.length;chunks.push(piece);
   try{const parsed=JSON.parse(piece);if(obj(parsed))visit(parsed,depth+1)}catch{}
   return;
  }
  if(Array.isArray(v)){for(const x of v.slice(0,12))visit(x,depth+1);return}
  if(obj(v))for(const k of ['message','error','errors','detail','details','reason','code','providerCode','providerStatus','status','status_code','statusCode','http_status','http_error','error_description','failure','data','result','response','content','text','err','k'])if(v[k]!==undefined)visit(v[k],depth+1);
 }
 visit(value);return {raw:chunks.join(' '),codes};
}
export function classifyFailure(error){
 if(kinds.has(error?.failureKind))return executionError(error.failureKind,{status:error.providerStatus,detail:error.safeDetail===true?error.message:undefined,retryAfter:error.retryAfter,retryAt:error.retryAt,scope:error.scope});
 const {raw,codes}=diagnostic(error);const explicit=Number(error?.providerStatus||error?.status_code||error?.statusCode||error?.status);
 const code=explicit>=400&&explicit<=599?explicit:codes[0]||Number(raw.match(/\b(400|401|403|404|408|409|422|429|5\d\d)\s*(?:Client|Server|Bad|Unauthorized|Forbidden|Not Found|Too Many|\))/i)?.[1])||0;
 let kind='unknown';
 if(/insufficient.quota|credit.balance.exhausted|daily usage limit|hourly workflow limit|billing.hard.limit|quota.exceeded|resource_capped/i.test(raw))kind='quota';
 else if(/schema or approval classification changed|schema.*changed|version.*(?:changed|obsolete)|not registered|action.*no longer available/i.test(raw))kind='schema_changed';
 else if(/multiple matching accounts|choose the account|select the specific account/i.test(raw))kind='account_selection';
 else if(/connect .{0,120}marketplace first|no matching connection|connection not found|connection.*(?:expired|inactive|revoked)|not connected/i.test(raw))kind='connection_required';
 else if(/unable to parse range|invalid (?:a1 |spreadsheet )?range|range.*(?:not found|does not exist)/i.test(raw))kind='invalid_range';
 else if(code===401||code===403||/insufficient.*(?:permission|scope)|unauthenticated|unauthorized|forbidden|permission.denied|invalid.grant|invalid.token|token.*expired|access.denied|not_authed/i.test(raw))kind='authorization';
 else if(code===404||/resource.not.found|does not exist|not_found|unknown (?:channel|board|repository|resource|file)|channel_not_found/i.test(raw))kind='not_found';
 else if(code===429||/rate.limit|too many requests|ratelimited/i.test(raw))kind='rate_limit';
 else if(code===408||code===425||code>=500||/timeout|timed? out|temporarily unavailable|ECONNRESET|ECONNREFUSED|EAI_AGAIN|fetch failed|network error|aborted/i.test(raw))kind='transient';
 else if(code===400||code===422||/invalid.argument|invalid.input|invalid.param|validation error|unknown action parameter|complete .+\.|must be |does not match an allowed schema|required field|is required|expected (?:text|a list|integer|number)|has an invalid|not valid|malformed/i.test(raw))kind='invalid_input';
 else if(/will not guess|could not verify the requested resource|choose the exact spreadsheet|requested worksheet does not exist/i.test(raw))kind='grounding_required';
 else if(/did not (?:return|confirm)|no tool result|no response|unconfirmed/i.test(raw))kind='unconfirmed';
 return executionError(kind,{status:code,retryAfter:error?.retryAfter,retryAt:error?.retryAt,scope:error?.scope});
}
export function failureEnvelope(value,depth=0){
 if(depth>5||!obj(value)||Array.isArray(value))return null;
 const status=Number(value.status_code??value.statusCode??value.http_status);
 if(value.isError===true||value.success===false||value.successful===false||value.ok===false||value.error||(Number.isFinite(status)&&status>=400&&status<=599)||['error','failed','failure'].includes(value.status)||['error','failed','failure'].includes(value.result_type))return classifyFailure(value);
 for(const k of ['data','result','response']){const child=failureEnvelope(value[k],depth+1);if(child)return child}
 return null;
}
export function assertConfirmed(value,{allowNull=false}={}){
 const failure=failureEnvelope(value);if(failure)throw failure;
 if(!allowNull&&(value===undefined||value===null))throw executionError('unconfirmed');
 return value;
}
export function safeFailureMessage(error){return classifyFailure(error).message}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sameAccount=(a,b)=>a&&b&&a.id===b.id&&a.provider===b.provider&&a.configKey===b.configKey&&a.providerSlug===b.providerSlug;
// Recovery budgets are persisted BEFORE requests, so a crash cannot turn a
// bounded retry into an infinite loop. Identical rejected inputs are not sent
// again; transient errors retry the identical validated payload.
export async function recoverRead({state,prepare,invoke,recheck,checkpoint=()=>{},onEvent=()=>{},onFailure=()=>{},sleep=wait,explicit=false,maxCalls=4}){
 state.calls=Number(state.calls)||0;state.repairs=Number(state.repairs)||0;state.transients=Number(state.transients)||0;state.authChecks=Number(state.authChecks)||0;
 if(state.phase==='confirmed'&&Object.hasOwn(state,'data'))return state.data;
 let recovery=state.recovery||null;
 while(state.calls<maxCalls){
  try{
   if(state.nextAt>Date.now()){await sleep(Math.min(60000,Math.max(0,state.nextAt-Date.now())));delete state.nextAt;checkpoint()}
   if(state.params===undefined){
    state.prepareAttempts=(state.prepareAttempts||0)+1;
    if(state.prepareAttempts>3)throw executionError('invalid_input');
    state.phase='preparing';checkpoint();
    const params=await prepare(recovery);
    const hash=fingerprint(params);
    if(state.rejectedHash&&hash===state.rejectedHash)throw executionError(state.recovery?.kind||'invalid_input');
    state.params=params;state.hash=hash;state.phase='prepared';checkpoint();
   }
   state.calls++;state.phase='dispatched';checkpoint();
   const data=await invoke(state.params);
   assertConfirmed(data);
   state.data=data;state.phase='confirmed';delete state.params;delete state.recovery;delete state.nextAt;checkpoint();
   if(state.calls>1||state.repairs||state.authChecks)onEvent('Recovered successfully. Continuing with the verified result.','success');
   return data;
  }catch(error){
   const failure=classifyFailure(error),k=failure.failureKind;onFailure(failure,state.phase);state.lastFailure=k;state.phase='failed';checkpoint();
   if(state.calls>=maxCalls)throw failure;
   if((k==='transient'||k==='rate_limit'||k==='unconfirmed'&&state.transients===0)&&state.transients<2){
    state.transients++;const delay=Math.min(60000,Math.max(800*2**(state.transients-1),1000*(failure.retryAfter||0)));
    state.nextAt=Date.now()+delay;checkpoint();onEvent('Temporary app interruption. Retrying the same verified request shortly.','recovery');continue;
   }
   if(k==='authorization'&&failure.providerStatus===401&&state.authChecks<1&&typeof recheck==='function'){
    state.authChecks++;checkpoint();onEvent('Rechecking the same connected account before retrying.','recovery');
    const account=await recheck();if(!sameAccount(account,state.account))throw executionError('connection_required');
    continue;
   }
   if(!explicit&&['invalid_input','invalid_range','not_found','grounding_required','evidence_incomplete'].includes(k)&&state.repairs<1){
    state.repairs++;state.rejectedHash=state.hash;state.recovery={kind:k,reason:failure.message,previousParameters:state.params??null};recovery=state.recovery;delete state.params;delete state.hash;checkpoint();
    onEvent('Checking the actual resource and correcting the read request.','recovery');continue;
   }
   throw failure;
  }
 }
 throw executionError(state.lastFailure||'interrupted');
}
// Conservative identifier validation on model-generated resource selectors.
// Exact named values from the approved goal, provider results and enumerated
// options can ground a selector. User-supplied parameters are validated by
// the tool schema, not guessed by the model.
export const resourceField=name=>/^(?:id|ids|[a-z][a-z0-9_-]*(?:_id|_ids|Id|Ids|ID|IDs))$/.test(name)&&!/(?:^|_)(?:limit|offset|request|trace|client|session|operation|correlation|idempotency|revision|version)(?:_)?id[s]?$/i.test(name);
function evidenceContains(value,needle,depth=0){
 if(depth>10||value==null)return false;
 if(typeof value==='string'||typeof value==='number'){
  const text=String(value);if(text===needle)return true;
  // An ID embedded in a provider URL or text must be a complete token.
  if(needle.length<3)return false;const escaped=needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?:^|[^A-Za-z0-9_-])'+escaped+'(?:$|[^A-Za-z0-9_-])').test(text);
 }
 if(obj(value))return Object.values(value).slice(0,500).some(v=>evidenceContains(v,needle,depth+1));
 return false;
}
export function ungroundedFields(a,params,evidence){
 const missing=[];
 for(const field of a.fields||[]){
  const value=params?.[field.name];if(!resourceField(field.name)||value===undefined||value===null||value==='')continue;
  const values=Array.isArray(value)?value:[value];
  if(values.some(v=>['string','number'].includes(typeof v)&&!field.options?.some(x=>x.value===v)&&!evidenceContains(evidence,String(v))))missing.push(field.name);
 }
 return missing;
}
export function lookupCandidates(a,fields,registry){
 const entities=fields.map(f=>f.replace(/(?:_ids?|Ids?|IDs?)$/,'').replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase()).filter(x=>x&&x!=='id'&&x!=='ids');
 if(!entities.length)return [];
 return Object.values(registry).filter(t=>t.op!==a.op&&t.provider===a.provider&&t.slug===a.slug&&t.configKey===a.configKey&&t.write===false&&/(?:^|[_-])(?:search|find|list|lookup)(?:[_-]|$)/i.test(t.key)&&entities.some(x=>t.key.toLowerCase().replace(/-/g,'_').includes(x))).slice(0,6);
}
// Fair, bounded queue. A workspace gets one active workflow, so two runs
// cannot concurrently consume the same workspace state. Storage is owned by
// one Railway replica; this queue is deliberately not a distributed lock.
export function createExecutionQueue({concurrency=4,onError=()=>{}}={}){
 const pending=[],active=new Set(),owners=new Set(),known=new Set();
 function drain(){
  while(active.size<concurrency){
   const index=pending.findIndex(job=>!owners.has(job.owner));if(index<0)return;
   const job=pending.splice(index,1)[0];active.add(job.id);owners.add(job.owner);
   Promise.resolve().then(job.run).catch(error=>onError(error,job)).finally(()=>{active.delete(job.id);owners.delete(job.owner);known.delete(job.id);drain()});
  }
 }
 return {enqueue(id,owner,run){if(known.has(id))return false;known.add(id);pending.push({id,owner,run});drain();return true},has:id=>known.has(id),stats:()=>({active:active.size,pending:pending.length,concurrency})};
}

// The upstream model account is shared across workspaces. Do not let each
// request repeat a known billing failure or reserve a user model call while
// the provider is unable to accept it. Probe again after a short cooldown.
export function createModelBillingGuard({cooldown=60000,clock=Date.now}={}){
 let until=0;
 return {
  check(){if(clock()<until)throw executionError('quota',{status:429,scope:'model_billing',retryAt:until})},
  failure(error){const f=classifyFailure(error);if(f.scope==='model_billing')until=Math.max(until,clock()+cooldown)},
  success(){until=0}
 };
}
// Automatic retries are deliberately finite; no provider calls are replayed
// if an external mutation might have been sent. Persist this schedule before
// returning the worker slot, so sleeping jobs never occupy the work queue.
export function recoverySchedule(error,previous,now=Date.now()){
 const f=classifyFailure(error);
 if(!['quota','rate_limit','transient','unconfirmed'].includes(f.failureKind))return null;
 const attempts=(previous?.attempts||0)+1,startedAt=previous?.startedAt||now;
 const daily=['user_model','global_model'].includes(f.scope);
 const billing=f.scope==='model_billing'&&f.failureKind==='quota';
 const delay=billing?[60000,120000,300000,900000,3600000,21600000][attempts-1]:f.failureKind==='quota'?[900000,1800000,3600000,7200000,14400000,21600000][attempts-1]:[15000,60000,180000,600000,1800000,3600000][attempts-1];
 if(!delay||now-startedAt>48*3600000)return null;
 const retryAt=Math.max(now+delay,now+1000*(f.retryAfter||0),f.retryAt||0);
 if(retryAt-startedAt>48*3600000)return null;
 return {attempts,startedAt,retryAt,kind:f.failureKind,scope:f.scope||'app',...(billing?{billingScheduleVersion:2,manualRetryAt:Math.max(now+60000,now+1000*(f.retryAfter||0),f.retryAt||0)}:{}),reason:daily?'The daily execution allowance will reset. AURA will resume this step automatically.':f.scope==='model_billing'?'AURA’s AI service has reached its billing limit. This is not a limit on your account. Your work is saved and AURA will check again automatically.':'The app or execution service is temporarily unavailable. AURA will retry automatically.'};
}
// Migrate the original 15-minute first wait to the short billing schedule.
 // Respect longer upstream retry instructions, and never replay a dispatched
 // or even previously approved action via a manual billing retry.
export function migrateBillingRecovery(step,now=Date.now()){
 const state=step?.recoveryState;
 if(step?.status!=='waiting'||step.writeIntent||state?.scope!=='model_billing'||state.billingScheduleVersion===2)return false;
 const oldDelay=state.retryAt-state.startedAt;
 state.billingScheduleVersion=2;
 if(state.attempts===1&&oldDelay>=900000&&oldDelay<=901000){
  state.manualRetryAt=state.startedAt+60000;state.retryAt=Math.min(state.retryAt,Math.max(now,state.manualRetryAt));
 }else state.manualRetryAt=state.retryAt;
 return true;
}
export function canRetryBilling(step,now=Date.now()){
 return step?.status==='waiting'&&!step.writeIntent&&step.recoveryState?.scope==='model_billing'&&step.recoveryState.billingScheduleVersion===2&&Number.isFinite(step.recoveryState.manualRetryAt)&&now>=step.recoveryState.manualRetryAt;
}
// Reset the short retry window only, preserving validated payload, resource
// lookup and confirmed data. Called exclusively for non-dispatched work.
export function resumeCheckpoint(state){
 if(!state||state.phase==='confirmed')return;
 state.calls=0;state.transients=0;state.prepareAttempts=0;delete state.nextAt;
}
// Model-free handoffs use one unambiguous resource ID from prior verified
// results for the same account. Never guess from arbitrary strings or infer a
// resource type from a naked id. Only exact, explicitly requested formats.
export function groundedHandoff(action,steps,current,instruction){
 const key=String(action.key||'').toLowerCase();
 if(!/(?:^|[-_])(?:get|retrieve|fetch|export|download)(?:[-_]|$)/.test(key)||action.write&&(!/(?:^|[-_])export(?:[-_]|$)/.test(key)||/(?:send|publish|delete|update|share|upload)/.test(key)))return null;
 const same=steps.filter(s=>s.status==='completed'&&s.output?.verified===true&&s.slug===current.slug&&s.provider===current.provider&&s.connectionId&&s.connectionId===current.connectionId);
 const normalize=k=>String(k).replace(/[^a-z0-9]/gi,'').toLowerCase();
 const vals=new Map();function add(k,v){if(!['string','number'].includes(typeof v)||!String(v).trim())return;const n=normalize(k);if(!vals.has(n))vals.set(n,new Set());vals.get(n).add(v)}
 function walk(v,parent='',depth=0){if(!v||typeof v!=='object'||depth>6)return;if(Array.isArray(v)){for(const item of v.slice(0,50))walk(item,parent.replace(/s$/,''),depth+1);return}for(const [k,x] of Object.entries(v).slice(0,100)){if(normalize(k)==='id'&&parent)add(parent+'Id',x);else if(resourceField(k)&&normalize(k)!=='id')add(k,x);if(typeof x==='object')walk(x,k,depth+1)}}
 for(const s of same)walk(s.output.data);
 const props=action.schema?.properties||{},p={};let bound=0;
 // A number of connectors wrap public inputs in a typed input object.
 // Traverse only named schema fields. Missing required or unknown meaningful
 // fields fall back to normal planning, rather than guessing their values.
 function bind(name,schema,required,options=[],depth=0){
  if(depth>4)return {ok:false};
  const n=normalize(name),found=vals.get(n);
  if(resourceField(name)&&n!=='id'&&found?.size===1){bound++;return {ok:true,value:[...found][0]}}
  if(['format','fileformat','exportformat','filetype','mimetype'].includes(n)&&/\bPDF\b/i.test(instruction)){
   const opts=schema?.enum||options?.map(x=>x.value)||[],pdf=opts.find(x=>typeof x==='string'&&x.toLowerCase()==='pdf');
   if(pdf!==undefined)return {ok:true,value:pdf};
   const variants=schema?.oneOf||schema?.anyOf||[schema];
   const typed=variants.filter(v=>v?.properties?.type&&(v.properties.type.const==='pdf'||v.properties.type.enum?.includes('pdf'))&&(v.required||[]).every(x=>x==='type'));
   if(typed.length===1)return {ok:true,value:{type:'pdf'}};
   // Explicit PDF must never be silently dropped in favor of a default.
   return {ok:false};
  }
  if(n==='input'&&schema?.properties){
   const nested={};for(const [k,v] of Object.entries(schema.properties)){const r=bind(k,v,(schema.required||[]).includes(k),[],depth+1);if(!r.ok)return r;if(Object.hasOwn(r,'value'))nested[k]=r.value}
   return {ok:true,value:nested};
  }
  if((n==='goal'||n==='intent')&&action.provider==='nango'&&action.fields?.some(f=>f.name==='input'&&f.type==='object'))return {ok:true}; // server supplies internal metadata
  if(required)return {ok:false};
  return {ok:true};
 }
 for(const f of action.fields||[]){const r=bind(f.name,props[f.name],f.required,f.options);if(!r.ok)return null;if(Object.hasOwn(r,'value'))p[f.name]=r.value}

 return bound?p:null;
}

export function makeWriteIntent({runId,step,action,account,payload,now=Date.now()}){
 return {version:2,runId,stepId:step.id,op:action.op||step.op,account:account?{provider:account.provider,id:account.id,configKey:account.configKey,providerSlug:account.providerSlug}:null,hash:fingerprint(payload),...(step.attachmentFiles?.length?{fileHash:fingerprint(step.attachmentFiles)}:{}),approvedAt:now,state:'queued',id:crypto.randomUUID()};
}
export function approvalMatches(intent,{runId,step,action,account,payload}){
 return intent?.version===2&&intent.runId===runId&&intent.stepId===step.id&&intent.op===(action.op||step.op)&&intent.hash===fingerprint(payload)&&(!step.attachmentFiles?.length&&!intent.fileHash||intent.fileHash===fingerprint(step.attachmentFiles))&&(intent.account?sameAccount(intent.account,account):!account);
}
export function restartDecision(step){
 if(step.status==='executing')return step.writeIntent?.state==='queued'?'dispatch':'uncertain';
 if(step.status==='working')return 'resume_read';
 return 'none';
}
