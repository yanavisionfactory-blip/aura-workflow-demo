// Shared evidence and recovery policy for registered app adapters.
// Provider data is untrusted. The model proposes, checks and summarizes;
// deterministic checks enforce account binding, read-only recovery and proof.
import {executionError,fingerprint,resourceField} from './execution-engine.mjs';
export const ADAPTIVE_VERSION=1;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const secret=/(?:^(__proto__|prototype|constructor|cookie|set-cookie|id[_-]?token|session[_-]?token)$|password|secret|access.?token|refresh.?token|api.?key|authorization|auth.?provision.?id|private.?key|credential)/i;
const sensitiveQuery=/[?&](?:token|key|signature|sig|access_token|X-Amz-[^=]+|se|sp|sv)=/i;
const status=/^(?:ok|success|successful|status|statuscode|status_code|result_type|logid|log_id|requestid|request_id|traceid|trace_id|message|error|errors|metadata|headers)$/i;
const containers=/^(?:result|data|response|exports|output|content|structuredContent|items|results|records|body|text)$/i;
const trunc=/^\[(?:nested result )?truncated\]$|…$/;
const page=/^(?:next[_-]?(?:page[_-]?)?(?:token|cursor|link|url)|continuation(?:[_-]?token)?|has[_-]?more|has[_-]?next[_-]?page|is[_-]?truncated)$/i;
const idKey=k=>/^(?:id|uuid|gid|ts|[a-z][a-z0-9_-]*(?:_id|Id|ID|_uuid))$/.test(k)&&!/(?:request|trace|log|session|client|account|user|owner|parent|workspace|organization|org|team|project|channel|folder|correlation|operation|version|revision)[_-]?(?:id|uuid)$/i.test(k);
const valueKey=k=>/^(?:name|title|subject|summary|description|text|body|content|message|privacy|visibility|status|label|display[_-]?name|friendly[_-]?name|value|url|link|start|end|date|amount|currency)$/i.test(k);
const normalize=k=>String(k).toLowerCase().replace(/[^a-z0-9]/g,'');
const scalar=v=>typeof v==='string'||typeof v==='number'||typeof v==='boolean';
const scalarEqual=(a,b)=>typeof a===typeof b&&(typeof a==='string'?a.trim()===b.trim():a===b);
function exactEffect(a,b){if(scalar(a))return scalarEqual(a,b);if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>exactEffect(v,b[i]));if(object(a))return object(b)&&Object.entries(a).every(([k,v])=>Object.hasOwn(b,k)&&exactEffect(v,b[k]));return a===b}
const safeText=s=>s.replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{16,})\b/g,'[redacted]').replace(/https?:\/\/[^\s<>"']+/g,u=>sensitiveQuery.test(u)?u.split('?')[0]+'?[redacted]':u);
export function captureEvidence(raw,{max=100000}={}){
 let remaining=max,complete=true,redacted=false,paginated=false;
 function visit(v,depth=0){
  if(remaining<=0||depth>18){complete=false;return '[truncated]'}
  remaining-=8;
  if(v===null||typeof v==='boolean'||typeof v==='number')return v;
  if(typeof v==='string'){
   const text=safeText(v);if(text!==v)redacted=true;
   if(text.length>remaining||trunc.test(text)){complete=false}
   const out=text.slice(0,Math.max(0,remaining));remaining-=out.length;return out;
  }
  if(Array.isArray(v)){
   const out=[];for(const x of v){if(remaining<=0){complete=false;break}out.push(visit(x,depth+1))}return out;
  }
  if(!object(v))return null;
  const out=Object.create(null);
  for(const [k,x] of Object.entries(v)){
   if(secret.test(k)){redacted=true;continue}
   if(page.test(k)&&!!x&&x!=='false'&&x!=='0')paginated=true;
   remaining-=k.length+8;if(remaining<=0){complete=false;break}out[k]=visit(x,depth+1);
  }
  return out;
 }
 const data=visit(raw);
 return {data,coverage:{complete,paginated,redacted},version:ADAPTIVE_VERSION};
}
function walk(v,fn,path=[],depth=0){if(depth>18)return;if(Array.isArray(v)){v.forEach((x,i)=>walk(x,fn,[...path,String(i)],depth+1));return}if(object(v)){fn(v,path);for(const [k,x] of Object.entries(v))walk(x,fn,[...path,k],depth+1)}}
function meaningful(v,key='',depth=0){
 if(depth>18||v===null||v===undefined)return false;
 if(Array.isArray(v))return v.length===0||v.some(x=>meaningful(x,'',depth+1));
 if(object(v))return Object.entries(v).some(([k,x])=>!status.test(k)&&!page.test(k)&&meaningful(x,k,depth+1));
 if(typeof v==='string')return !!v.trim()&&!/^(?:ok|success|completed|true|\[redacted\]|\[truncated\])$/i.test(v.trim());
 return scalar(v)&&(!containers.test(key)||typeof v!=='boolean');
}
// Do not interpret a later negated instruction (e.g. "omit content
// counts") or readiness/profile metadata check as requesting file bytes.
const contentDemand=x=>String(x).split(/[.!?;\n]+/).some(line=>{
 if(/\b(?:omit|exclude|without|do not|don't|no|never)\b[^,;]*\b(?:content|documents?|pages?|body|text|pdf|slides?)\b/i.test(line)&&!/\b(?:extract|read|retrieve)\s+(?:the\s+)?(?:actual|full|complete)\b/i.test(line))return false;
 if(/\b(?:metadata|profile|account access|connection (?:check|status)|readiness|site[- ]list)\b/i.test(line)&&!/\b(?:full text|actual content|file contents?|document body|read actual)\b/i.test(line))return false;
 return /\b(?:read|extract|transcribe|summari[sz]e|analy[sz]e|inspect|review)\b[^.!?;]{0,95}\b(?:contents?|body|full text|actual text|pages?|pdf|document|article|slides?|transcript|file contents?)\b/i.test(line);
});
function hasContent(v){
 let found=false;
 walk(v,o=>{for(const [k,x] of Object.entries(o)){if(/^(?:body|text|content|plaintext|plain_text|markdown|html|document|pages|slides|sections|paragraphs|values|rows|transcript|extracted[_-]?text)$/i.test(k)){
   if(typeof x==='string'&&x.trim().length>0&&!/^https?:\/\//.test(x)&&!trunc.test(x))found=true;
   if(Array.isArray(x)&&x.length>0&&x.some(y=>meaningful(y)))found=true;
   if(object(x)&&hasNonMetadata(x))found=true;
 }}});return found;
}
function hasNonMetadata(v){return Object.entries(v).some(([k,x])=>!status.test(k)&&!page.test(k)&&!/^(?:id|name|title|url|link|mimeType|size|type|filename|downloadUrl|download_url)$/i.test(k)&&meaningful(x,k))}
export function inspectRead(e,step){
 const intent=String(step.title||'')+' '+String(step.instruction||'');
 if(!e||!e.coverage||!meaningful(e.data))return {ok:false,code:'no_data'};
 if(contentDemand(intent)&&!hasContent(e.data))return {ok:false,code:'metadata_only'};
 if(!e.coverage.complete)return {ok:false,code:'truncated'};
 if(e.coverage.paginated&&/\b(?:all|every|complete|entire|full|exhaustive)\b/i.test(intent))return {ok:false,code:'pagination'};
 return {ok:true,code:'evidence_available'};
}
export function evidencePaths(v,max=70){
 const paths=[];function visit(x,path=[],depth=0){
  if(paths.length>=max||depth>12)return;
  if(Array.isArray(x)){if(!x.length)paths.push(path.join('/')||'$');else x.forEach((y,i)=>visit(y,[...path,String(i)],depth+1));return}
  if(object(x)){Object.entries(x).forEach(([k,y])=>{if(!status.test(k)&&!secret.test(k))visit(y,[...path,k],depth+1)});return}
  if(x!==null&&x!==undefined&&meaningful(x))paths.push(path.join('/'));
 }visit(v);return paths;
}
export const verdictSchema={type:'object',additionalProperties:false,required:['verdict','evidencePaths','reason'],properties:{verdict:{type:'string',enum:['satisfied','incomplete','uncertain']},evidencePaths:{type:'array',items:{type:'string'}},reason:{type:'string',enum:['matches_request','wrong_resource','missing_content','incomplete_coverage','unsupported_claim','uncertain']}}};
export function acceptVerdict(v,paths){return v?.verdict==='satisfied'&&v.reason==='matches_request'&&Array.isArray(v.evidencePaths)&&v.evidencePaths.length>0&&v.evidencePaths.every(p=>typeof p==='string'&&paths.includes(p))}
const readWords=/\b(?:get|list|search|find|retrieve|read|fetch|lookup|check|describe|count|query|view|download|select|inspect)\b/i;
const risky=/\b(?:create|update|delete|send|publish|post|write|upload|modify|remove|insert|execute|run|purchase|charge|transfer|grant|revoke|invite|approve|set|save|append|mutate|archive|unarchive|merge)\b/i;
const tokens=v=>String(v||'').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().split(/ +/);
const stop=new Set(['get','list','search','find','retrieve','read','fetch','lookup','check','describe','count','query','view','download','create','update','delete','send','post','write','upload','modify','remove','insert','run','set','save','append','all','by','id','ids','a','an','the','of','for','from','to','with','in','v1','v2','v3','api','current','my','me','exact','new','existing','details','info','information','data','status','result','action']);
export function safeRead(a){const key=tokens(a?.key).join(' '),title=tokens(a?.title).join(' ');return a?.write===false&&!!a.op&&!!a.key&&readWords.test(key+' '+title)&&!risky.test(key)&&!risky.test(title)}
export function sameRoute(a,b){return !!a&&!!b&&a.provider===b.provider&&a.slug===b.slug&&a.configKey===b.configKey}
const entity=(a,step={})=>new Set(tokens([a.key,a.title,step.title].join(' ')).filter(x=>x.length>2&&!stop.has(x)&&!tokens(a.slug).includes(x)).map(x=>x.replace(/(?:ies|s)$/,'').replace(/ie$/,'y')));
export function alternatives(a,step,registry,attempted=[]){
 const wanted=entity(a,step);return [...new Map(Object.values(registry).filter(b=>b.op!==a.op&&!attempted.includes(b.op)&&safeRead(b)&&sameRoute(a,b)).map(b=>[b.op,b])).values()].map(b=>({b,score:[...entity(b)].filter(x=>wanted.has(x)).length})).filter(x=>x.score).sort((x,y)=>y.score-x.score).slice(0,8).map(x=>x.b);
}
export function receiptIdentity(data,payload,action={}){
 const candidates=[];
 walk(data,(o,path)=>{for(const [k,v] of Object.entries(o)){if(idKey(k)&&scalar(v)&&typeof v!=='boolean'&&String(v).length>0&&String(v).length<=512)candidates.push({key:k,value:v,path,score:(k==='id'||k==='uuid'||k==='gid'?4:2)+(path.length<=3?3:0)+Object.keys(o).filter(valueKey).length})}});
 candidates.sort((a,b)=>b.score-a.score);
 if(candidates.length&&candidates.filter(x=>x.score===candidates[0].score&&String(x.value)!==String(candidates[0].value)).length)return null;
 if(candidates.length)return candidates[0];
 if(/\b(?:create|post|send|insert|add|publish|upload)\b/i.test(tokens(action.key).join(' ')))return null;
 const ids=Object.entries(payload||{}).filter(([k,v])=>resourceField(k)&&scalar(v)&&String(v).length>0&&!Array.isArray(v));
 return ids.length===1?{key:ids[0][0],value:ids[0][1],path:[],fromPayload:true}:null;
}
export function verificationParams(action,receipt,payload){
 if(!receipt||!safeRead(action))return null;
 const fields=action.fields||[];
 const out={};const idFields=fields.filter(f=>resourceField(f.name));for(const f of fields){
  const n=normalize(f.name),key=normalize(receipt.key);
  if(resourceField(f.name)&&(n===key||n==='id'||key==='id'&&n.endsWith('id')&&idFields.length===1)){if(!['string','integer','number'].includes(f.type))return null;out[f.name]=f.type==='string'?String(receipt.value):Number(receipt.value);continue}
  const p=Object.entries(payload||{}).find(([k,v])=>normalize(k)===n&&scalar(v));
  if(p&&resourceField(f.name)){out[f.name]=p[1];continue}
  if(f.required&&f.default===undefined)return null;
 }
 return out;
}
export function checkWriteEvidence(data,receipt,payload,action){
 if(!receipt||/\b(?:delete|remove|archive|revoke)\b/i.test(tokens(action.key).join(' ')))return {ok:false,code:'unsupported_effect'};
 const matches=[];
 walk(data,(o,path)=>{if(Object.entries(o).some(([k,v])=>idKey(k)&&scalar(v)&&String(v)===String(receipt.value)))matches.push({o,path})});
 const unique=[...new Map(matches.map(x=>[fingerprint(x.o),x])).values()];
 if(unique.length!==1)return {ok:false,code:'identity_missing_or_ambiguous'};
 const approved=Object.entries(payload||{}).filter(([k,v])=>v!==undefined&&v!==null&&v!==''&&!resourceField(k)&&!['goal','intent'].includes(k));
 if(!approved.length)return {ok:false,code:'no_comparable_fields'};
 const {o:record,path}=unique[0];const observed=[];
 for(const [k,v] of approved){let hit=null;walk(record,(child,sub)=>{for(const [n,x] of Object.entries(child))if(normalize(n)===normalize(k)&&exactEffect(v,x))hit=[...path,...sub,n].join('/')});if(hit===null)return {ok:false,code:'approved_content_mismatch'};observed.push(hit)}
 return {ok:true,code:'matched',paths:observed};
}
export function recoveryEligible(kind){return ['invalid_input','invalid_range','schema_changed','not_found','grounding_required','unconfirmed','evidence_incomplete'].includes(kind)}
export const approvedFingerprint=(a,p,account)=>fingerprint([a.op,p,account]);
// A continuation is accepted only as a scalar token returned by this app,
// in a matching registered parameter. Never fetch a provider-supplied URL.
export function continuationParams(e,action,previous){
 const candidates=[];
 walk(e.data,o=>{for(const [k,v] of Object.entries(o)){
  if(!scalar(v)||typeof v==='boolean'||!String(v).trim()||String(v).length>4096||/^https?:\/\//i.test(String(v)))continue;
  const n=normalize(k);
  if(/^(?:nextpagetoken|nexttoken|nextcursor|nextpagecursor|continuationtoken|continuation|endcursor|nextpage)$/.test(n))candidates.push({n,v});
 }});
 const options=[];
 for(const {n,v} of candidates){
  const names=n==='nextpage'?['page','pagenumber']:n.includes('cursor')?['cursor','after','pagecursor','startingafter']:n.includes('continuation')?['continuation','continuationtoken','pagetoken','cursor']:['pagetoken','nextpagetoken','cursor','token'];
  const field=(action.fields||[]).find(f=>names.includes(normalize(f.name))&&((typeof v==='string'&&f.type==='string')||(typeof v==='number'&&['integer','number'].includes(f.type))));
  if(field&&previous[field.name]!==v)options.push({...previous,[field.name]:v});
 }
 const unique=[...new Map(options.map(x=>[fingerprint(x),x])).values()];
 return unique.length===1?unique[0]:null;
}

// A redundant standalone approval marker is navigation, not evidence of
// consent. The following write still requires a hash-bound user approval.
export function approvalMarker(step,next){return !step.slug&&!step.write&&next?.write===true&&/^(?:pause|wait|stop|ask|request|review|confirm)\s+(?:(?:for|the|user's|your|explicit)\s+)*(?:approval|confirmation|consent)(?:\s|$)/i.test(String(step.title||''))&&/\b(?:approval|approve|consent|confirm)\b/i.test(step.instruction||'')}
// Bind a subsequent direct read to a previously verified resource from the
// exact same account. No model-generated ID or receipt is accepted as proof.
export function readHandoffProof(action,params,data,previous,step){
 const requested=Object.entries(params||{}).filter(([k,v])=>resourceField(k)&&scalar(v)&&typeof v!=='boolean');
 if(requested.length!==1)return null;
 const [field,value]=requested[0];
 const matches=[];
 for(const p of previous||[]){
  if(p.status!=='completed'||p.output?.verified!==true||p.output?.verificationLevel==='receipt_only'||p.slug!==step.slug||p.provider!==step.provider||p.connectionId!==step.connectionId)continue;
  let found=false;walk(p.output.data,o=>{if(Object.entries(o).some(([k,v])=>idKey(k)&&scalar(v)&&String(v)===String(value)))found=true});
  if(found)matches.push(p.title);
 }
 const identity=receiptIdentity(data,{},action);
 if(!identity)return {field,requested:String(value),returned:null,matched:false,priorVerified:matches.length>0};
 return {field,requested:String(value),returned:String(identity.value),matched:String(value)===String(identity.value),priorVerified:matches.length>0};
}
