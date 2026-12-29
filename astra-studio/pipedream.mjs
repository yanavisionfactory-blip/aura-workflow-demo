import {safeLogoUrl} from './app-logos.mjs';
// Public registry metadata and typed action payloads. Account auth is injected by
// the server; neither the model nor the browser supplies a credential.
const trim=(x,n=300)=>String(x??'').slice(0,n);
const id=/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,159}$/;
const fieldId=/^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/;
const blockedKey=/^(?:__proto__|constructor|prototype)$/i;
const secretKey=/(?:password|secret|access.?token|refresh.?token|api.?key|authorization|auth.?provision.?id|private.?key|credential)/i;
const specialApps=/^(?:http|http_request|webhook|code|nodejs|python|shell|bash|pipedream|upload_to_url|universal_api)$/i;
const types=new Set(['string','integer','number','boolean','string[]','integer[]','number[]','boolean[]','object','object[]','array','any']);
export function appEntry(a){
 const slug=trim(a?.name_slug??a?.nameSlug,160),name=trim(a?.name,120);
 if(!id.test(slug)||!/[a-z0-9]/i.test(slug)||blockedKey.test(slug)||!name)return null;
 const auth=trim(a.auth_type??a.authType,40).toLowerCase();
 const noAuth=/^(?:none|no[_ -]?auth|no[_ -]?authentication|public)$/.test(auth);
 return {slug,name,icon:name.slice(0,2),logo:safeLogoUrl(a.img_src??a.imgSrc),description:trim(a.description||'Connect your account',190),category:trim(a.categories?.[0]||'Marketplace',80),authType:auth,pipedream:!noAuth,noAuth,registry:true,execution:null,nangoIntegrations:[]};
}
export function normalizeAction(a,app){
 const key=trim(a?.key,160),name=trim(a?.name,120),version=trim(a?.version,40),slug=app.slug;
 if(!id.test(key)||!name||!id.test(slug)||specialApps.test(slug)||!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version))return null;
 const raw=a.configurable_props??a.configurableProps;
 if(!Array.isArray(raw)||raw.length>30)return null;
 const auth=raw.filter(p=>p.type==='app');
 // No arbitrary/private code or multi-account component; only actions attached
 // to this registered app. Require exactly one, explicitly own account.
 if(auth.length!==1||auth[0].app!==slug||!fieldId.test(auth[0].name)||blockedKey.test(auth[0].name))return null;
 const fields=[];
 for(const p of raw){
  if(p.type==='app'||p.type==='alert')continue;
  // Dynamic schemas that require a reload need a separate configuration UI.
  // Do not advertise them as runnable with incomplete field definitions.
  if(p.reloadProps===true||p.reload_props===true||p.hidden===true||p.disabled===true||p.readOnly===true){if(p.optional===true&&!p.reloadProps&&!p.reload_props)continue;return null}
  const type=trim(p.type,32),k=trim(p.name,80);
  if(!fieldId.test(k)||blockedKey.test(k)||secretKey.test(k)||!types.has(type)){if(p.optional===true)continue;return null}
  const opts=Array.isArray(p.options)?p.options.slice(0,80).map(x=>typeof x==='object'&&x!==null?{label:trim(x.label??x.value,120),value:x.value}:({label:trim(x,120),value:x})).filter(x=>['string','number','boolean'].includes(typeof x.value)):null;
  fields.push({name:k,label:trim(p.label||k,120),type,required:p.optional!==true&&p.default===undefined,description:trim(p.description,400),remoteOptions:p.remoteOptions===true||p.remote_options===true,...(opts?.length?{options:opts}:{}),...(p.default!==undefined&&['string','number','boolean'].includes(typeof p.default)?{default:p.default}:{})});
 }
 const annotations=a.annotations||{};
 const readOnly=annotations.readOnlyHint===true||annotations.read_only_hint===true;
 // Never trust a model-supplied "read only" flag. Require an affirmative
 // registry hint and a read-like name, and reject conflicting descriptions.
 const readName=/^(?:get|list|search|find|retrieve|read|fetch|lookup|check|describe|count|query|view|download)\b/i.test(name)&&!/\b(?:delete|send|create|update|post|execute|write|upload|purchase|charge|transfer|grant|revoke)\b/i.test(name);
 const write=!(readOnly&&readName&&annotations.destructiveHint!==true);
 return {op:'pd:'+key,key,version,slug,tool:app.name,title:name,description:trim(a.description,650),authField:auth[0].name,fields,write,type:'dynamic',provider:'pipedream'};
}
function object(v){return v&&typeof v==='object'&&!Array.isArray(v)}
export function safeValue(v,depth=0){
 if(depth>7)throw Error('Nested values are too deep.');
 if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
 if(typeof v==='string'){if(v.length>16000)throw Error('A field is too long.');return v}
 if(Array.isArray(v)){if(v.length>200)throw Error('A field contains too many values.');return v.map(x=>safeValue(x,depth+1))}
 if(object(v)){const out=Object.create(null);if(Object.keys(v).length>100)throw Error('A field contains too many properties.');for(const [k,x] of Object.entries(v)){if(blockedKey.test(k)||secretKey.test(k))throw Error('Credential and reserved properties are not allowed.');out[k]=safeValue(x,depth+1)}return out}
 throw Error('Unsupported field value.');
}
function typed(p,v){
 const t=p.type;
 if(t==='string'){if(typeof v!=='string')throw Error('Expected text');return safeValue(v)}
 if(typeof v==='string'&&t!=='any'){try{v=JSON.parse(v)}catch{throw Error('Enter a valid '+t+' value')}}
 if(t==='integer'&&!Number.isSafeInteger(v)||t==='number'&&(typeof v!=='number'||!Number.isFinite(v))||t==='boolean'&&typeof v!=='boolean'||t==='object'&&!object(v)||t==='array'&&!Array.isArray(v))throw Error('Expected '+t);
 if(t.endsWith('[]')){
  if(!Array.isArray(v))throw Error('Expected a list');
  const subtype=t.slice(0,-2);v=v.map(x=>typed({type:subtype},x));
 }
 return safeValue(v);
}
export function actionPayload(a,source,{strict=true}={}){
 if(!object(source))throw Error('Action parameters must be an object.');
 const allowed=new Set(a.fields.map(p=>p.name));
 for(const k of Object.keys(source))if(!allowed.has(k))throw Error('Unknown action parameter: '+trim(k,80));
 const out=Object.create(null);
 for(const p of a.fields){
  let v=source[p.name];
  if(v===undefined||v===null||v===''){if(p.required&&strict)throw Error('Complete '+p.label+'.');if(!strict)out[p.name]=p.default??'';continue}
  try{v=typed(p,v);if(p.options&&p.options.length&&!p.options.some(o=>o.value===v))throw Error('Choose a listed option');out[p.name]=v}catch(e){if(strict)throw Error(p.label+': '+e.message);out[p.name]=''}
 }
 if(JSON.stringify(out).length>40000)throw Error('Action parameters exceed the size limit.');
 return out;
}
export function configuredProps(a,source,account){
 const p=actionPayload(a,source);if(!account||account.provider!=='pipedream'||!id.test(account.id))throw Error('Select an authorized Pipedream account.');
 return {...p,[a.authField]:{authProvisionId:account.id}};
}
export function safeResult(value,max=16000){
 let budget=max;
 function visit(x,depth=0){
  if(budget<=0)return '[truncated]';budget-=12;
  if(x===null||typeof x==='boolean'||typeof x==='number')return x;
  if(typeof x==='string'){const v=x.slice(0,Math.min(4000,budget));budget-=v.length;return v+(v.length<x.length?'…':'')}
  if(depth>6)return '[nested result truncated]';
  if(Array.isArray(x))return x.slice(0,50).map(y=>visit(y,depth+1));
  if(object(x)){const o=Object.create(null);for(const [k,y] of Object.entries(x).slice(0,80)){if(blockedKey.test(k)||secretKey.test(k))continue;budget-=k.length+8;if(budget<=0)break;o[k]=visit(y,depth+1)}return o}
  return null;
 }
 return visit(value);
}
