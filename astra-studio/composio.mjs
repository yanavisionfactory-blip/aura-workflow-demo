import {safeLogoUrl} from './app-logos.mjs';
// Composio adapter. Never expose project keys, connected-account credentials,
// meta tools, sandbox or raw HTTP execution to Astra or the browser.
import crypto from 'node:crypto';
import {safeResult,actionPayload} from './pipedream.mjs';
import {nangoPayload} from './nango-tools.mjs';
const id=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;
const field=/^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/;
const forbidden=/(?:password|secret|access.?token|refresh.?token|api.?key|authorization|private.?key|credential|__proto__|constructor|prototype)/i;
const generic=/(?:^|_)(?:EXECUTE_(?:CODE|SCRIPT|SQL|COMMAND)|RUN_(?:CODE|SCRIPT|SQL|COMMAND)|SHELL|BASH|RAW_(?:HTTP|REQUEST)|PROXY|HTTP_REQUEST|MANAGE_CONNECTIONS)(?:$|_)/i;
const str=(x,n=160)=>String(x??'').slice(0,n);
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const norm=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g,'');
const aliases={googlemail:'gmail',googlecalendar:'googlecalendar',googlesheets:'googlesheets',googledrive:'googledrive',googlemailoauth:'gmail',slackv2:'slack',githuboauth:'github',jiraoauth:'jira'};
const canon=x=>aliases[norm(x)]||norm(x);
const mcpBase=x=>String(x||'').replace(/\s*\(MCP(?: OAuth| EU| US)?\)\s*$/i,'').replace(/[-_ ]mcp(?:[-_ ](?:oauth|eu|us))?$/i,'');
const oauth=x=>/^oauth[12]$/i.test(String(x||'').replace(/[^a-z0-9]/gi,''));
export function normalizeToolkit(t){
 const slug=str(t?.slug),name=str(t?.name||t?.app);
 if(!id.test(slug)||!name||t.is_local_toolkit||t.type&&t.type!=='native'||t.no_auth===true||['composio','http','code','shell'].includes(slug))return null;
 const managed=(Array.isArray(t.composio_managed_auth_schemes)?t.composio_managed_auth_schemes:[]).filter(oauth);
 return {slug,name,logo:safeLogoUrl(t.meta?.logo),managed:managed.length>0,auth:Array.isArray(t.auth_schemes)?t.auth_schemes.map(String):[],category:str(t.meta?.categories?.[0]?.name||'Marketplace',80),description:str(t.meta?.description,190),tools:Number(t.meta?.tools_count)||0};
}
export async function scanComposio(cp){
 const rows=new Map(),seen=new Set();let cursor='',expected=null,rawCount=0;
 for(let i=0;i<40;i++){
  const d=await cp('/toolkits?'+new URLSearchParams({type:'native',limit:'1000',...(cursor?{cursor}:{})}));
  if(!Array.isArray(d.items))throw Error('Composio catalog response invalid.');
  if(Number.isInteger(d.total_items)){if(expected!==null&&expected!==d.total_items)throw Error('Composio catalog changed while scanning.');expected=d.total_items}
  for(const t of d.items){if(!t.slug||seen.has(t.slug))throw Error('Duplicate or invalid Composio toolkit.');seen.add(t.slug);rawCount++;const x=normalizeToolkit(t);if(x)rows.set(x.slug,x)}
  const next=d.next_cursor;if(!next){if(expected!==null&&rawCount!==expected)throw Error('Incomplete Composio catalog.');return {complete:true,generatedAt:new Date().toISOString(),total:rawCount,rows:[...rows.values()]}}
  if(next===cursor||!d.items.length)throw Error('Composio catalog cursor did not advance.');cursor=next;
 }
 throw Error('Composio catalog pagination limit exceeded.');
}
// Match only an exact normalized product name or slug; do not silently route
// similarly named variants to one another. Existing catalog aliases stay explicit.
export function reconcileComposio(baseRows,scan){
 const byKey=new Map(),managed=scan.rows.filter(t=>t.managed),matched=new Map(),represented=new Set();
 for(const t of managed)for(const k of new Set([canon(t.slug),canon(t.name)])){if(!k)continue;const list=byKey.get(k)||[];list.push(t);byKey.set(k,list)}
 for(const r of baseRows){
  const keys=[canon(r.slug),canon(r.name),canon(mcpBase(r.name))];
  // Explicit slug wins over name, but ambiguous names never auto-select.
  const exact=managed.find(t=>t.slug===r.slug),opts=[...new Map(keys.flatMap(k=>byKey.get(k)||[]).map(t=>[t.slug,t])).values()];
  const match=exact|| (opts.length===1?opts[0]:null);
  if(match){matched.set(r.slug,match);represented.add(match.slug)}
 }
 const extras=managed.filter(t=>!represented.has(t.slug)).map(t=>({slug:'composio_'+t.slug,name:t.name,valid:true,featuredWeight:0,hasActions:t.tools>0,app:{slug:'composio_'+t.slug,name:t.name,icon:t.name.slice(0,2),logo:t.logo,description:t.description||'Connect your account',category:t.category,pipedream:false,registry:false,nangoIntegrations:[],authType:'oauth',authClass:'oauth_client_listed'}}));
 for(const r of extras)matched.set(r.slug,managed.find(t=>'composio_'+t.slug===r.slug));
 return {matched,extras,managedCount:managed.length};
}
export async function composioAccounts(cp,user){
 const list=[];let cursor='';
 for(let page=0;page<20;page++){
  const d=await cp('/connected_accounts?'+new URLSearchParams({user_ids:user,statuses:'ACTIVE',account_type:'PRIVATE',limit:'100',...(cursor?{cursor}:{})}));
  if(!Array.isArray(d.items))throw Error('Composio account listing returned an invalid response.');
  for(const a of d.items){
   if(a.user_id!==user||a.status!=='ACTIVE'||a.is_disabled||a.auth_config?.is_disabled||a.experimental?.account_type&&a.experimental.account_type!=='PRIVATE'||!id.test(a.id)||!id.test(a.toolkit?.slug))continue;
   list.push({provider:'composio',slug:a.toolkit.slug,providerSlug:a.toolkit.slug,configKey:a.toolkit.slug,name:a.toolkit.slug,id:a.id});
  }
  if(!d.next_cursor)return list;if(d.next_cursor===cursor)throw Error('Composio connection cursor repeated.');cursor=d.next_cursor;
 }
 throw Error('Composio connection listing exceeded pagination limit.');
}
function sessionBody(user,slug,account,tool){
 if(!id.test(slug)||account&&!id.test(account.id)||tool&&!id.test(tool))throw Error('Invalid Composio session binding.');
 return {user_id:user,toolkits:{enable:[slug]},instant:false,manage_connections:{enable:!account,enable_connection_removal:false,enable_wait_for_connections:false},workbench:{enable:false,enable_proxy_execution:false},proxy_execute:{enable:false},...(account?{connected_accounts:{[slug]:[account.id]},multi_account:{enable:true,require_explicit_selection:true},tools:{[slug]:{enable:[tool]}}}:{})};
}
export async function openComposio(cp,user,toolkit,callback){
 if(!toolkit?.managed)throw Error('This toolkit has no verified Composio-managed OAuth.');
 const d=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,toolkit.slug))});
 if(!id.test(d.session_id))throw Error('Composio did not confirm a scoped session.');
 const x=await cp('/tool_router/session/'+d.session_id+'/link',{method:'POST',body:JSON.stringify({toolkit:toolkit.slug,callback_url:callback})});
 const link=new URL(x.redirect_url);if(link.protocol!=='https:'||!(link.hostname==='composio.dev'||link.hostname.endsWith('.composio.dev'))||link.username||link.password)throw Error('Unexpected Composio authorization URL.');
 return {url:link.href,toolkit:toolkit.slug,accountId:id.test(x.connected_account_id)?x.connected_account_id:null};
}
// Normalize the actual provider schema. Freeform or complex/unknown schemas
// are excluded rather than silently dropping required parameters.
function shape(x,depth=0){
 if(!obj(x)||depth>6||x.$ref||x.allOf||x.not||x.if||x.then||x.else)return null;
 if(Array.isArray(x.anyOf)||Array.isArray(x.oneOf)){
  const key=x.anyOf?'anyOf':'oneOf',v=x[key].map(y=>shape(y,depth+1));return v.length<=8&&v.every(Boolean)?{[key]:v}:null;
 }
 let type=x.type;if(Array.isArray(type)){const v=type.map(t=>shape({...x,type:t},depth+1));return v.every(Boolean)?{anyOf:v}:null}
 if(type==='object'||x.properties){
  if(!obj(x.properties||{})||x.additionalProperties&&x.additionalProperties!==false||Object.keys(x.properties||{}).length>35)return null;
  const props={},required=Array.isArray(x.required)?x.required:[];
  for(const [k,v] of Object.entries(x.properties||{})){if(!field.test(k)||forbidden.test(k))return null;const y=shape(v,depth+1);if(!y)return null;props[k]={...y,title:str(v.title||k,120),description:str(v.description,400)}}
  if(required.some(k=>!Object.hasOwn(props,k)))return null;return {type:'object',properties:props,required,additionalProperties:false};
 }
 if(type==='array'){const y=shape(x.items,depth+1);return y?{type:'array',items:y}:null}
 if(!['string','number','integer','boolean','null'].includes(type))return null;
 const out={type};for(const k of ['enum','minimum','maximum','minLength','maxLength','const'])if(Object.hasOwn(x,k))out[k]=x[k];return out;
}
export function normalizeComposioTool(raw,account){
 const key=str(raw.slug),slug=account.providerSlug||account.slug;
 if(!id.test(key)||!id.test(slug)||raw.toolkit?.slug!==slug||raw.no_auth||raw.is_deprecated||generic.test(key)||forbidden.test(key)||key.startsWith('COMPOSIO_'))return null;
 const input=raw.input_parameters;if(!obj(input))return null;
 // Composio can return either full JSON schema or its field-map format.
 const schema=shape(input.type==='object'||input.properties?input:{type:'object',properties:input,required:Object.entries(input).filter(([,v])=>v?.required===true).map(([k])=>k)});
 if(!schema||!schema.properties||JSON.stringify(schema).length>40000)return null;
 const fields=Object.entries(schema.properties).map(([name,v])=>({name,label:v.title||name,description:v.description||'',type:['string','number','integer','object','array','boolean'].includes(v.type)?v.type:'any',required:schema.required.includes(name),...(Array.isArray(v.enum)&&v.enum.every(x=>['string','number','boolean'].includes(typeof x))?{options:v.enum.map(value=>({value,label:String(value)}))}:{})}));
 const read=raw.tags?.includes('readOnlyHint')===true&&!raw.tags?.includes('destructiveHint')&&/_(GET|LIST|SEARCH|FIND|RETRIEVE|READ|FETCH|LOOKUP|CHECK|DESCRIBE|COUNT|VIEW|DOWNLOAD)_/i.test(key)&&!/(?:DELETE|SEND|CREATE|UPDATE|POST|EXECUTE|WRITE|UPLOAD|PURCHASE|CHARGE|TRANSFER|GRANT|REVOKE)/i.test(key);
 return {op:'cp:'+crypto.createHash('sha256').update(slug+'\0'+key).digest('hex').slice(0,32),key,slug,configKey:slug,tool:account.name,title:str(raw.human_name||key.replace(/_/g,' '),120),description:str(raw.human_description||raw.description,650),schema,fields,write:!read,type:'dynamic',provider:'composio'};
}
export async function discoverComposio(cp,account,queries=[]){
 if(account.provider!=='composio'||!id.test(account.providerSlug))throw Error('Select a verified Composio account.');
 const out=new Map();
 for(const q of ['',...queries.slice(0,3)]){
  const d=await cp('/tools?'+new URLSearchParams({toolkit_slug:account.providerSlug,toolkit_versions:'latest',limit:'100',...(q?{search:q}:{})}));
  for(const raw of d.items||[]){const t=normalizeComposioTool(raw,account);if(t)out.set(t.op,t)}
 }
 return [...out.values()];
}
export const composioPayload=(a,p)=>nangoPayload(a,p);
export async function executeComposio(cp,user,a,params,account){
 if(account?.provider!=='composio'||account.providerSlug!==a.slug||account.configKey!==a.configKey)throw Error('Select the exact authorized Composio account.');
 const payload=composioPayload(a,params);
 const d=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,a.slug,account,a.key))});
 if(!id.test(d.session_id))throw Error('Composio did not confirm an account-scoped execution session.');
 try{
  const r=await cp('/tool_router/session/'+d.session_id+'/execute',{method:'POST',timeout:90000,body:JSON.stringify({tool_slug:a.key,arguments:payload,account:account.id})});
  if(r.result_type!=='completed'||r.error||r.data?.success===false||r.data?.successful===false||r.data?.ok===false||r.data?.error)throw Error('Composio did not confirm successful execution.');
  return safeResult({result:r.data,logId:r.log_id||null});
 }finally{try{await cp('/tool_router/session/'+d.session_id,{method:'DELETE'})}catch{}}
}
