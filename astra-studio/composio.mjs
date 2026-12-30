import {safeLogoUrl} from './app-logos.mjs';
import {classifyFailure,assertConfirmed,failureEnvelope,executionError} from './execution-engine.mjs';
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
const oauth=x=>/^(?:oauth[12]|dcroauth|cimdoauth)$/i.test(String(x||'').replace(/[^a-z0-9]/gi,''));
export function normalizeToolkit(t){
 const slug=str(t?.slug),name=str(t?.name||t?.app);
 if(!id.test(slug)||!name||t.is_local_toolkit||t.type&&t.type!=='native'||t.no_auth===true||['composio','http','code','shell'].includes(slug))return null;
 const managed=(Array.isArray(t.composio_managed_auth_schemes)?t.composio_managed_auth_schemes:[]).filter(oauth);
 return {slug,name,logo:safeLogoUrl(t.meta?.logo),managed:managed.length>0,managedAuthSchemes:managed,auth:Array.isArray(t.auth_schemes)?t.auth_schemes.map(String):[],category:str(t.meta?.categories?.[0]?.name||'Marketplace',80),description:str(t.meta?.description,190),tools:Number(t.meta?.tools_count)||0};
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
// Only this reviewed product is eligible for Studio's custom Adobe OAuth route.
const frameSlug='frame_io_v4';
export const frameRoute=t=>t?.slug===frameSlug&&t.studioOAuth===true;
export const studioRoute=t=>!!t?.managed||frameRoute(t);
export async function frameConfig(cp){
 const query=new URLSearchParams({toolkit_slug:frameSlug,show_disabled:'false',limit:'200'});
 const d=await cp('/auth_configs?'+query);
 if(!Array.isArray(d.items)||d.next_cursor)return null;
 const matches=d.items.filter(a=>a?.toolkit?.slug===frameSlug&&a.name==='AURA Studio - Frame.io V4'&&
  a.is_composio_managed===false&&a.is_disabled!==true&&(!a.status||['ENABLED','ACTIVE'].includes(a.status))&&
  /^oauth_?2$/i.test(a.auth_scheme)&&id.test(a.id||''));
 return matches.length===1?matches[0].id:null;
}
export function reconcileComposio(baseRows,scan){
 const byKey=new Map(),managed=scan.rows.filter(t=>t.managed),matched=new Map(),represented=new Set();
 for(const t of managed)for(const k of new Set([canon(t.slug),canon(t.name)])){if(!k)continue;const list=byKey.get(k)||[];list.push(t);byKey.set(k,list)}
 for(const r of baseRows){
  // Invalid registry records must never suppress a valid managed listing.
  if(r.valid===false||Object.hasOwn(r,'app')&&!r.app)continue;
  const keys=[canon(r.slug),canon(r.name),canon(mcpBase(r.name))];
  // Explicit slug wins over name, but ambiguous names never auto-select.
  const exact=managed.find(t=>t.slug===r.slug),opts=[...new Map(keys.flatMap(k=>byKey.get(k)||[]).map(t=>[t.slug,t])).values()];
  const match=exact|| (opts.length===1?opts[0]:null);
  if(match){matched.set(r.slug,match);represented.add(match.slug)}
 }
 const extras=managed.filter(t=>!represented.has(t.slug)).map(t=>({slug:'composio_'+t.slug,name:t.name,valid:true,featuredWeight:0,hasActions:t.tools>0,app:{slug:'composio_'+t.slug,name:t.name,icon:t.name.slice(0,2),logo:t.logo,description:t.description||'Connect your account',category:t.category,pipedream:false,registry:false,nangoIntegrations:[],authType:'oauth',authClass:'oauth_client_listed'}}));
 for(const r of extras)matched.set(r.slug,managed.find(t=>'composio_'+t.slug===r.slug));
 const frame=scan.rows.find(t=>t.slug===frameSlug);
 if(frame&&!frame.managed){
  const route={...frame,slug:frameSlug,name:'Frame.io V4',managed:false,studioOAuth:true};
  const existing=baseRows.find(r=>r.valid&&r.app&&[frameSlug,'composio_'+frameSlug].includes(r.slug));
  const slug=existing?.slug||'composio_'+frameSlug;
  if(!existing)extras.push({slug,name:route.name,valid:true,featuredWeight:0,hasActions:true,app:{
   slug,name:route.name,icon:'Fr',logo:route.logo,description:'Review video projects, browse files and manage timestamped comments with Adobe Frame.io.',
   category:'Video',pipedream:false,registry:false,nangoIntegrations:[],authType:'oauth',authClass:'oauth_client_listed'}});
  matched.set(slug,route);
 }
 return {matched,extras,managedCount:managed.length};
}
export async function composioAccounts(cp,user){
 const list=[];let cursor='';
 for(let page=0;page<20;page++){
  const d=await cp('/connected_accounts?'+new URLSearchParams({user_ids:user,statuses:'ACTIVE',account_type:'PRIVATE',limit:'100',...(cursor?{cursor}:{})}));
  if(!Array.isArray(d.items))throw Error('Composio account listing returned an invalid response.');
  for(const a of d.items){
   if(a.user_id!==user||a.status!=='ACTIVE'||a.is_disabled||a.auth_config?.is_disabled||a.experimental?.account_type&&a.experimental.account_type!=='PRIVATE'||!id.test(a.id)||!id.test(a.toolkit?.slug))continue;
   list.push({provider:'composio',slug:a.toolkit.slug,providerSlug:a.toolkit.slug,configKey:a.toolkit.slug,name:a.toolkit.slug,id:a.id,...(id.test(a.auth_config?.id||'')?{authConfigId:a.auth_config.id}:{})});
  }
  if(!d.next_cursor)return list;if(d.next_cursor===cursor)throw Error('Composio connection cursor repeated.');cursor=d.next_cursor;
 }
 throw Error('Composio connection listing exceeded pagination limit.');
}
function sessionBody(user,slug,account,tool){
 if(!id.test(slug)||account&&!id.test(account.id)||tool&&!id.test(tool))throw Error('Invalid Composio session binding.');
 return {user_id:user,toolkits:{enable:[slug]},instant:false,manage_connections:{enable:!account,enable_connection_removal:false,enable_wait_for_connections:false},workbench:{enable:false,enable_proxy_execution:false},proxy_execute:{enable:false},...(account?{...(account.authConfigId?{auth_configs:{[slug]:account.authConfigId}}:{}),connected_accounts:{[slug]:[account.id]},multi_account:{enable:true,require_explicit_selection:true},tools:{[slug]:{enable:[tool]}}}:{})};
}
// Resolve a project-owned managed config before creating any link, rather
// than allowing a router to select an unrelated custom OAuth client.
const configFlights=new Map();
async function managedConfig(cp,slug){
 if(!id.test(slug))throw Error('Invalid app identifier.');
 const valid=a=>a?.toolkit?.slug===slug&&a.is_composio_managed===true&&a.is_disabled!==true&&a.status!=='DISABLED'&&oauth(a.auth_scheme)&&id.test(a.id||'');
 const name='AURA Studio - '+slug;
 let cursor='';const rows=[];
 for(let i=0;i<20;i++){
  const d=await cp('/auth_configs?'+new URLSearchParams({toolkit_slug:slug,is_composio_managed:'true',show_disabled:'false',limit:'200',...(cursor?{cursor}:{})}));
  if(!Array.isArray(d.items))throw Error('Could not verify the app authorization configuration.');
  rows.push(...d.items.filter(valid));if(!d.next_cursor)break;if(d.next_cursor===cursor||i===19)throw Error('Invalid authorization configuration pagination.');cursor=d.next_cursor;
 }
 if(rows.length)return rows.sort((a,b)=>Number(b.name===name)-Number(a.name===name)||a.id.localeCompare(b.id))[0].id;
 const d=await cp('/auth_configs',{method:'POST',body:JSON.stringify({toolkit:{slug},auth_config:{type:'use_composio_managed_auth',credentials:{},name}})});
 const a={...d.auth_config,toolkit:d.toolkit};if(!valid(a))throw Error('The app did not confirm a managed OAuth configuration.');return a.id;
}
export async function openComposio(cp,user,toolkit,callback){
 if(frameRoute(toolkit)){
  const config=await frameConfig(cp);
  if(!config)throw Error('Frame.io requires Adobe OAuth setup by the Studio administrator.');
  return openExactComposioLink(cp,user,frameSlug,config,callback);
 }
 if(!toolkit?.managed)throw Error('This app has no managed OAuth configuration.');
 const slug=toolkit.slug;if(!configFlights.has(slug))configFlights.set(slug,managedConfig(cp,slug).finally(()=>configFlights.delete(slug)));
 const authConfigId=await configFlights.get(slug);
 return openExactComposioLink(cp,user,slug,authConfigId,callback);
}
export async function openExactComposioLink(cp,user,slug,authConfigId,callback){
 if(!id.test(slug)||!id.test(authConfigId))throw Error('Invalid app setup.');
 const x=await cp('/connected_accounts/link',{method:'POST',body:JSON.stringify({auth_config_id:authConfigId,user_id:user,callback_url:callback})});
 const link=new URL(x.redirect_url);if(link.protocol!=='https:'||!(link.hostname==='composio.dev'||link.hostname.endsWith('.composio.dev'))||link.username||link.password||!id.test(x.connected_account_id||''))throw Error('Unexpected app authorization response.');
 return {url:link.href,toolkit:slug,authConfigId,accountId:x.connected_account_id};
}
export async function completeComposio(cp,user,attempt,sessionUri){
 const candidates=(Array.isArray(attempt)?attempt:[attempt]).filter(a=>id.test(a?.accountId||'')&&id.test(a?.toolkit||''));
 if(!candidates.length||typeof sessionUri!=='string'||sessionUri.length<8||sessionUri.length>4096||/[\x00-\x20\x7f]/.test(sessionUri))throw Error('Invalid or expired app authorization.');
 // The provider verifies the signed-in project's user and consumes the
 // one-time URI. The exact returned account must match a recent server-owned
 // attempt, regardless of which browser tab received the redirect.
 const d=await cp('/connected_accounts/complete_auth',{method:'POST',body:JSON.stringify({user_id:user,session_uri:sessionUri})});
 if(!candidates.some(a=>d.connected_account_id===a.accountId&&d.toolkit_slug===a.toolkit))throw Error('The returned authorization does not match a current connection attempt.');
 return {accountId:d.connected_account_id,toolkit:d.toolkit_slug};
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
 if(type==='array'){const y=shape(x.items,depth+1);return y?{type:'array',items:y,...Object.fromEntries(['minItems','maxItems'].filter(k=>Object.hasOwn(x,k)).map(k=>[k,x[k]]))}:null}
 if(!['string','number','integer','boolean','null'].includes(type))return null;
 const out={type};for(const k of ['enum','minimum','maximum','exclusiveMinimum','exclusiveMaximum','minLength','maxLength','const','format'])if(Object.hasOwn(x,k))out[k]=x[k];return out;
}
export function normalizeComposioTool(raw,account){
 const key=str(raw.slug),slug=account.providerSlug||account.slug;
 if(!id.test(key)||!id.test(slug)||raw.toolkit?.slug!==slug||raw.no_auth||raw.is_deprecated||generic.test(key)||forbidden.test(key)||key.startsWith('COMPOSIO_'))return null;
 const input=raw.input_parameters;if(!obj(input))return null;
 // Composio can return either full JSON schema or its field-map format.
 const schema=shape(input.type==='object'||input.properties?input:{type:'object',properties:input,required:Object.entries(input).filter(([,v])=>v?.required===true).map(([k])=>k)});
 if(!schema||!schema.properties||JSON.stringify(schema).length>40000)return null;
 const fields=Object.entries(schema.properties).map(([name,v])=>({name,label:v.title||name,description:v.description||'',type:['string','number','integer','object','array','boolean'].includes(v.type)?v.type:'any',required:schema.required.includes(name),...(Array.isArray(v.enum)&&v.enum.every(x=>['string','number','boolean'].includes(typeof x))?{options:v.enum.map(value=>({value,label:String(value)}))}:{})}));
 const read=raw.tags?.includes('readOnlyHint')===true&&!raw.tags?.includes('destructiveHint')&&/_(GET|LIST|SEARCH|FIND|RETRIEVE|READ|FETCH|LOOKUP|CHECK|DESCRIBE|COUNT|VIEW|DOWNLOAD)(?:_|$)/i.test(key)&&!/(?:DELETE|SEND|CREATE|UPDATE|POST|EXECUTE|WRITE|UPLOAD|PURCHASE|CHARGE|TRANSFER|GRANT|REVOKE)/i.test(key);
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
// A failed provider call must carry a safe, actionable category, not a raw
// response containing account identifiers, data, request URLs or credentials.
export const providerFailure=classifyFailure;
export async function executeComposio(cp,user,a,params,account,projectReadResult=null){
 if(account?.provider!=='composio'||account.providerSlug!==a.slug||account.configKey!==a.configKey)throw Error('Select the exact authorized Composio account.');
 const payload=composioPayload(a,params);
 const d=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,a.slug,account,a.key))});
 if(!id.test(d.session_id))throw Error('Composio did not confirm an account-scoped execution session.');
 try{
  const r=await cp('/tool_router/session/'+d.session_id+'/execute',{method:'POST',timeout:90000,body:JSON.stringify({tool_slug:a.key,arguments:payload,account:account.id})});
  if(r.result_type!=='completed'||failureEnvelope(r)){
   const failure=providerFailure(r);console.warn('Connected action failed:',a.key,failure.failureKind,failure.providerStatus||'unknown');throw failure;
  }
  assertConfirmed(r.data);return projectReadResult?projectReadResult(r.data):safeResult({result:r.data,logId:r.log_id||null});
 }finally{try{await cp('/tool_router/session/'+d.session_id,{method:'DELETE'})}catch{}}
}

// Fixed Canva MCP tools only: a distinct DCR credential, never a generic proxy.
export async function fixedCanvaMcpTool(cp,user,account,key,args){
 const allowed=new Set(['CANVA_MCP_READ_DESIGN','CANVA_MCP_EDIT_DESIGN']);
 if(account?.provider!=='composio'||account.providerSlug!=='canva_mcp'||!id.test(account.authConfigId||'')||!allowed.has(key))throw executionError('connection_required');
 const raw=(await cp('/tools?'+new URLSearchParams({toolkit_slug:'canva_mcp',toolkit_versions:'latest',limit:'100',search:key}))).items?.find(t=>t.slug===key&&t.toolkit?.slug==='canva_mcp'&&!t.no_auth&&!t.is_deprecated);
 const schema=raw?.input_parameters,props=schema?.properties||schema;
 if(!obj(props)||!obj(args)||Object.keys(args).some(k=>!Object.hasOwn(props,k))||(schema.required||[]).some(k=>!Object.hasOwn(args,k))){
  console.info(JSON.stringify({event:'canva_editor_contract_mismatch',tool:key,fields:Object.keys(props||{}),required:schema?.required||[],provided:Object.keys(args||{})}));
  throw executionError('schema_changed');
 }
 if(JSON.stringify(args).length>80000)throw executionError('invalid_input');
 const session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,'canva_mcp',account,key))});
 if(!id.test(session.session_id))throw executionError('unconfirmed');
 try{
  const r=await cp('/tool_router/session/'+session.session_id+'/execute',{method:'POST',timeout:90000,body:JSON.stringify({tool_slug:key,arguments:args,account:account.id})});
  if(r.result_type!=='completed'||failureEnvelope(r)){
   const f=classifyFailure(r);console.info(JSON.stringify({event:'canva_editor_provider_failure',tool:key,category:f.failureKind,status:f.providerStatus||null,operationFields:Object.keys(props?.operations?.items?.properties||{}),operationRequired:props?.operations?.items?.required||[],operationTypeChoices:props?.operations?.items?.properties?.type?.enum||[]}));throw f;
  }
  return assertConfirmed(r.data);
 }finally{try{await cp('/tool_router/session/'+session.session_id,{method:'DELETE'})}catch{}}
}

// Dedicated, account-scoped registered Docs operations. The proxy capability
// is not required; the model cannot choose the tool slug or supply raw requests.
const fixedDocsKeys=new Set(['GOOGLEDOCS_CREATE_DOCUMENT','GOOGLEDOCS_GET_DOCUMENT_BY_ID','GOOGLEDOCS_SEARCH_DOCUMENTS','GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT']);
export async function fixedDocsTool(cp,user,account,key,makeArgs){
 if(account?.provider!=='composio'||account.providerSlug!=='googledocs'||!fixedDocsKeys.has(key))throw executionError('connection_required');
 const catalog=await cp('/tools?'+new URLSearchParams({toolkit_slug:'googledocs',toolkit_versions:'latest',limit:'100',search:key}));
 const raw=catalog.items?.find(t=>t.slug===key&&t.toolkit?.slug==='googledocs'&&!t.no_auth&&!t.is_deprecated);
 const schema=raw?.input_parameters,props=schema?.properties||schema;
 if(!obj(props))throw executionError('schema_changed');
 const args=makeArgs(props);
 if(!obj(args)||Object.keys(args).some(k=>!Object.hasOwn(props,k))||(schema.required||[]).some(k=>!Object.hasOwn(args,k)))throw executionError('schema_changed');
 if(JSON.stringify(args).length>80000)throw executionError('invalid_input');
 const session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,'googledocs',account,key))});
 if(!id.test(session.session_id))throw executionError('unconfirmed');
 try{
  const r=await cp('/tool_router/session/'+session.session_id+'/execute',{method:'POST',timeout:90000,body:JSON.stringify({tool_slug:key,arguments:args,account:account.id})});
  if(r.result_type!=='completed'||failureEnvelope(r)){
   const f=classifyFailure(r);console.info(JSON.stringify({event:'canva_editor_provider_failure',tool:key,category:f.failureKind,status:f.providerStatus||null,operationFields:Object.keys(props?.operations?.items?.properties||{}),operationRequired:props?.operations?.items?.required||[],operationTypeChoices:props?.operations?.items?.properties?.type?.enum||[]}));throw f;
  }
  return assertConfirmed(r.data);
 }finally{try{await cp('/tool_router/session/'+session.session_id,{method:'DELETE'})}catch{}}
}

// A native Drive search uses an allowlisted registered read, not a privileged proxy.
export async function fixedDriveSearch(cp,user,account,query,title,{mimeType="application/vnd.google-apps.document",pageToken=null,strictQuery=false,preferFind=false}={}){
 if(account?.provider!=='composio'||account.providerSlug!=='googledrive')throw executionError('connection_required');
 const tools=await discoverComposio(cp,account,['GOOGLEDRIVE_FIND_FILE','GOOGLEDRIVE_LIST_FILES']);
 const ordered=strictQuery&&!preferFind?['GOOGLEDRIVE_LIST_FILES','GOOGLEDRIVE_FIND_FILE']:['GOOGLEDRIVE_FIND_FILE','GOOGLEDRIVE_LIST_FILES'];
 const a=ordered.map(key=>tools.find(x=>x.key===key&&!x.write&&(!strictQuery||['q','query','search_query'].some(k=>x.schema.properties[k]?.type==='string'))&&(!pageToken||['page_token','pageToken','next_page_token'].some(k=>x.schema.properties[k]?.type==='string')))).find(Boolean);
 if(!a)throw executionError('schema_changed');
 const props=a.schema.properties,args={};
 const k=['q','query','search_query'].find(k=>props[k]?.type==='string');
 if(k)args[k]=query;
 else{if(strictQuery)throw executionError('schema_changed');const name=['name','file_name','fileName','filename'].find(k=>props[k]?.type==='string');if(!name)throw executionError('schema_changed');args[name]=title}
 for(const k of ['page_size','pageSize','max_results','limit'])if(['integer','number'].includes(props[k]?.type))args[k]=25;
 if(props.fields?.type==='string')args.fields=strictQuery?'nextPageToken,incompleteSearch,files(id,name,mimeType,parents,trashed,webViewLink)':'nextPageToken,files(id,name,mimeType,webViewLink)';
 if(mimeType&&props.mime_type?.type==='string')args.mime_type=mimeType;
 if(pageToken){const k=['page_token','pageToken','next_page_token'].find(k=>props[k]?.type==='string');if(!k)throw executionError('schema_changed');args[k]=pageToken}
 for(const k of ['supports_all_drives','supportsAllDrives','include_items_from_all_drives','includeItemsFromAllDrives'])if(props[k]?.type==='boolean')args[k]=true;
 return executeComposio(cp,user,a,args,account,x=>x);
}
// Try a specifically folder-scoped catalog action when the provider exposes it.
export async function fixedDriveFolderList(cp,user,account,folderId,pageToken=null){
 if(account?.provider!=='composio'||account.providerSlug!=='googledrive'||!id.test(folderId))throw executionError('connection_required');
 const keys=['GOOGLEDRIVE_LIST_FILES_IN_FOLDER','GOOGLEDRIVE_LIST_FOLDER_CONTENTS','GOOGLEDRIVE_LIST_FOLDER'];
 const tools=await discoverComposio(cp,account,keys);
 const a=keys.map(k=>tools.find(x=>x.key===k&&!x.write)).find(Boolean);if(!a)throw executionError('schema_changed');
 const p=a.schema.properties,k=['folder_id','folderId','parent_id','parentId','id'].find(k=>p[k]?.type==='string');
 if(!k)throw executionError('schema_changed');const args={[k]:folderId};
 if(p.fields?.type==='string')args.fields='nextPageToken,incompleteSearch,files(id,name,mimeType,parents,trashed,webViewLink)';
 for(const n of ['page_size','pageSize','limit','max_results'])if(['integer','number'].includes(p[n]?.type))args[n]=25;
 if(pageToken){const k=['page_token','pageToken','next_page_token'].find(k=>p[k]?.type==='string');if(!k)throw executionError('schema_changed');args[k]=pageToken}
 return executeComposio(cp,user,a,args,account,x=>x);
}
// Ground cell reads in provider-returned spreadsheet metadata, never in
// predicted worksheet names. No account switch or extra write is permitted.
const spreadsheetActions=new Set(['GOOGLEDRIVE_BATCH_GET_SPREADSHEET_VALUES','GOOGLEDRIVE_GET_SPREADSHEET_VALUES','GOOGLEDRIVE_READ_SPREADSHEET_VALUES','GOOGLESHEETS_VALUES_GET','GOOGLESHEETS_GET_BATCH_VALUES']);
export const isSpreadsheetRead=a=>a?.provider==='composio'&&a.write===false&&spreadsheetActions.has(a.key);
const safeSpreadsheetId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{15,150}$/.test(v);
// Metadata cannot satisfy a cell-content read. Restrict substitutions to
// registered read-only value operations on the exact original connector.
export function spreadsheetContentIntent(a,step={}){
 if(a?.provider!=='composio'||a.write!==false||!['GOOGLESHEETS_GET_SPREADSHEET_INFO','GOOGLEDRIVE_GET_SPREADSHEET'].includes(a.key))return false;
 const title=String(step.title||''),instruction=String(step.instruction||'');
 if(!/^(?:read|retrieve|fetch|get|inspect|review|analy[sz]e|summari[sz]e|extract|load|calculate|compare)\b/i.test(title)||/\b(?:and|then|or)\s+(?:write|send|create|update|delete|edit|share|publish|modify|add|remove)\b/i.test(title))return false;
 if(/\b(?:metadata|properties|dimensions|worksheet names|tab names|sheet names|worksheet structure|list of (?:sheets|tabs))\b/i.test(title))return false;
 return /\b(?:read|analy[sz]e|summari[sz]e|extract|load|calculate|compare)\b/i.test(title)||/\b(?:values|contents?|data|figures|projections|subscription model|financial model|cells?)\b/i.test(title+' '+instruction);
}
export function matchingSpreadsheetValueAction(a,step,registry){
 if(!spreadsheetContentIntent(a,step))return null;
 const candidates=Object.values(registry).filter(x=>{
  const props=x.schema?.properties||{};
  return isSpreadsheetRead(x)&&x.provider===a.provider&&x.slug===a.slug&&x.configKey===a.configKey&&props.spreadsheet_id?.type==='string'&&(props.range?.type==='string'||props.ranges?.type==='array')&&(x.schema.required||[]).every(k=>['spreadsheet_id','range','ranges'].includes(k));
 });
 return candidates.sort((x,y)=>Number(y.schema.properties.ranges?.type==='array')-Number(x.schema.properties.ranges?.type==='array'))[0]||null;
}
// Only typed IDs from successful prior results are eligible. A verified
// folder inventory may be handed to Sheets, which confirms access to that
// exact workbook using the user's chosen Sheets account.
export function spreadsheetHandoff(steps,current){
 const earlier=steps.slice(0,steps.indexOf(current)),ids=new Map();
 const add=(id,name='')=>{if(safeSpreadsheetId(id))ids.set(id,String(name||ids.get(id)||''))};
 function walk(v,d=0){if(!v||typeof v!=='object'||d>9)return;
  const typed=v.mimeType==='application/vnd.google-apps.spreadsheet'||v.mime_type==='application/vnd.google-apps.spreadsheet';
  add(v.spreadsheetId||v.spreadsheet_id||(typed?(v.id||v.file_id||v.fileId):null),v.name||v.title||v.properties?.title);
  for(const x of Object.values(v))walk(x,d+1);
 }
 for(const s of earlier){
  if(s.status!=='completed'||s.output?.verified!==true||s.output.verificationLevel==='receipt_only')continue;
  if(s.slug===current.slug&&s.provider===current.provider&&s.connectionId===current.connectionId&&current.connectionId)walk(s.output.data);
  const manifest=s.output.data?.folderManifest;
  if(manifest?.complete===true&&manifest.membershipVerified===true&&Array.isArray(manifest.files))for(const f of manifest.files)if(f.mimeType==='application/vnd.google-apps.spreadsheet')add(f.id,f.name);
 }
 if(ids.size===1)return {spreadsheet_id:[...ids.keys()][0]};
 const text=(current.title+' '+current.instruction).toLowerCase();
 const named=[...ids].filter(([,name])=>name&&name.length>=4&&text.includes(name.toLowerCase()));
 return named.length===1?{spreadsheet_id:named[0][0]}:null;
}

function containsId(value,id,depth=0){
 if(depth>9||value==null)return false;
 if(typeof value==='string')return value===id||value.includes('/spreadsheets/d/'+id+'/')||value.endsWith('/spreadsheets/d/'+id);
 if(typeof value==='object')return Object.values(value).some(v=>containsId(v,id,depth+1));
 return false;
}
function locate(value,predicate,depth=0){
 if(!value||typeof value!=='object'||depth>8)return null;
 if(predicate(value))return value;
 for(const v of Object.values(value)){const hit=locate(v,predicate,depth+1);if(hit)return hit}
 return null;
}
const quoteTab=title=>"'"+title.replace(/'/g,"''")+"'";
const colName=n=>{let s='';for(;n>0;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s};
const metadataKey=slug=>slug==='googlesheets'?'GOOGLESHEETS_GET_SPREADSHEET_INFO':'GOOGLEDRIVE_GET_SPREADSHEET';
const hasExplicitRange=goal=>/\b(?:worksheet|tab|range|cells?|column[s]?|row[s]?)\b|(?<!Google )\bsheet\s+(?:named|called|titled)\b|\b[A-Z]{1,3}\d+:[A-Z]{1,3}\d+\b/i.test(goal);
export const spreadsheetBroadRead=goal=>!hasExplicitRange(goal)&&/\b(?:analy[sz]\w*|summari[sz]\w*|review|report|read|financial projections|inspect|extract)\b/i.test(goal);
function boundedCells(raw){
 const rows=[];
 function visit(v,depth=0){
  if(!v||typeof v!=='object'||depth>8)return;
  if(typeof v.range==='string'&&('values' in v||'majorDimension' in v||'major_dimension' in v)){rows.push({range:v.range,values:Array.isArray(v.values)?v.values:[],more:!!(v.next_page_token||v.nextPageToken||v.truncated||v.has_more)});return}
  for(const x of Object.values(v))visit(x,depth+1);
 }
 visit(raw);
 if(!rows.length)throw Error('The app did not return confirmed spreadsheet values.');
 return rows;
}
function compactCells(groups,coverage){
 let remaining=70000;const results=[];let truncated=false;
 for(const g of groups){
  const values=[];let clipped=false;
  for(const row of g.values){
   if(!Array.isArray(row)){clipped=true;continue}
   const clean=row.map(v=>typeof v==='string'?v.slice(0,2000):typeof v==='number'||typeof v==='boolean'||v===null?v:null);
   if(row.some(v=>typeof v==='string'&&v.length>2000))clipped=true;
   const len=JSON.stringify(clean).length;if(len>remaining){clipped=true;break}remaining-=len;values.push(clean);
  }
  truncated ||= clipped||g.more;
  results.push({range:g.range,values,...(clipped||g.more?{incomplete:true}:{})});
 }
 return {spreadsheetResults:results,coverage:{...coverage,partial:coverage.partial||truncated,notice:coverage.partial||truncated?'Read is bounded; additional rows, columns, tabs or values may exist. Do not treat this as the entire workbook or invent missing figures.':'The requested verified ranges were read.'}};
}
export async function readGroundedSpreadsheet({a,account,params,goal,previous=[],explicitInput=false,discover,execute,onProgress=()=>{}}){
 if(!isSpreadsheetRead(a)||account.provider!=='composio'||account.providerSlug!==a.slug)throw Error('Spreadsheet read is not registered for this account.');
 const id=params.spreadsheet_id;
 if(!safeSpreadsheetId(id)||!explicitInput&&!containsId(previous,id)&&!goal.includes(id))throw Error('Choose the exact spreadsheet from the search results or enter its spreadsheet ID. AURA will not guess it.');
 const registry=await discover(account,['spreadsheet info','get spreadsheet']);
 const meta=registry.find(x=>x.key===metadataKey(a.slug)&&x.write===false&&x.slug===a.slug);
 if(!meta)throw Error('The spreadsheet metadata action is not available. AURA cannot safely guess worksheet names.');
 onProgress('Checking actual spreadsheet tabs and grid dimensions.');
 const fields='spreadsheetId,properties(title),sheets(properties(sheetId,title,hidden,gridProperties(rowCount,columnCount)))';
 const metadata=await execute(meta,{spreadsheet_id:id,...(meta.fields.some(f=>f.name==='fields')?{fields}:{}),...(meta.fields.some(f=>f.name==='include_grid_data')?{include_grid_data:false}:{})},account);
 const root=locate(metadata,o=>Array.isArray(o.sheets)&&o.sheets.some(x=>typeof x?.properties?.title==='string'));
 if(!root)throw Error('The app did not return verified worksheet names. AURA will not guess ranges.');
 if(root.spreadsheetId&&root.spreadsheetId!==id)throw Error('The returned workbook did not match the requested spreadsheet.');
 const tabs=root.sheets.map(x=>x.properties).filter(x=>typeof x?.title==='string'&&x.title.length&&x.title.length<=200);
 if(!tabs.length)throw Error('The workbook contains no accessible worksheets.');
 const batch=a.fields.some(f=>f.name==='ranges');
 const requested=batch?params.ranges:[params.range].filter(Boolean);
 const broad=!explicitInput&&spreadsheetBroadRead(goal);
 const visible=tabs.filter(x=>!x.hidden);let ranges=[],partial=false;
 if(broad){
  // Scan bounded real tabs, not the model’s speculative range list.
  const selected=visible.slice(0,12);partial=visible.length!==tabs.length||visible.length>selected.length;
  for(const tab of selected){
   const rows=Number(tab.gridProperties?.rowCount)||200,cols=Number(tab.gridProperties?.columnCount)||40;
   const r=Math.max(1,Math.min(200,rows)),c=Math.max(1,Math.min(40,cols));
   partial ||= r<rows||c<cols||!tab.gridProperties;
   ranges.push(quoteTab(tab.title)+'!A1:'+colName(c)+r);
  }
 }else{
  // Only normalize the exact requested scope; never broaden an explicit tab
  // or cell range when it is invalid or ambiguous.
  for(const input of Array.isArray(requested)?requested:[]){
   if(typeof input!=='string'||input.length>350)throw Error('Enter a valid spreadsheet range.');
   const pos=input.lastIndexOf('!');const name=pos<0?input:input.slice(0,pos);
   const bare=name.startsWith("'")&&name.endsWith("'")?name.slice(1,-1).replace(/''/g,"'"):name;
   const tab=tabs.find(x=>x.title===bare);
   if(!tab)throw Object.assign(Error('The requested worksheet does not exist. Choose an actual worksheet and range.'),{failureKind:'invalid_range'});
   const suffix=pos<0?'':input.slice(pos+1);
   if(suffix&&!/^[A-Za-z]+[0-9]*(?::[A-Za-z]+[0-9]*)?$/.test(suffix))throw Error('Enter a valid A1 cell range.');
   ranges.push(quoteTab(tab.title)+(suffix?'!'+suffix:''));
  }
 }
 ranges=[...new Set(ranges)];if(!ranges.length)throw Error('No accessible worksheet range was selected.');
 if(ranges.length>12)throw Error('Select at most 12 worksheet ranges in one read.');
 onProgress('Reading '+ranges.length+' verified worksheet range'+(ranges.length===1?'':'s')+'.');
 const base={...params,spreadsheet_id:id};delete base.ranges;delete base.range;delete base.start_row;delete base.end_row;delete base.next_page_token;
 const groups=[];
 if(batch){for(let i=0;i<ranges.length;i+=6)groups.push(...await execute(a,{...base,ranges:ranges.slice(i,i+6)},account,boundedCells))}
 else for(const range of ranges)groups.push(...await execute(a,{...base,range},account,boundedCells));
 return compactCells(groups,{partial,rangeCount:ranges.length,worksheetCount:tabs.length,limits:broad?'Up to 12 visible worksheets, first 200 rows and 40 columns per worksheet.':'User-selected ranges only.'});
}

// A dedicated, short-lived Drive session. Native proxy permission is enabled
// only within this server-owned session bound to the caller's exact account;
// no arbitrary endpoint or model/HTTP client can access this adapter.
export async function fixedDrivePdfSession(cp,user,account){
 if(account?.provider!=='composio'||account.providerSlug!=='googledrive')throw executionError('connection_required');
 // Composio refuses proxy use on a tool-filtered toolkit. This isolated session
 // is never exposed to the agent; only the fixed functions below can call it.
 const {tools:unusedToolFilter,...scope}=sessionBody(user,'googledrive',account,'GOOGLEDRIVE_CREATE_FILE');
 const config={...scope,proxy_execute:{enable:true}};
 const session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(config)});
 if(!id.test(session.session_id))throw executionError('unconfirmed');
 const route='/tool_router/session/'+session.session_id;
 const proxy=async(request)=>{
  const response=await cp(route+'/proxy_execute',{method:'POST',timeout:90000,body:JSON.stringify({toolkit_slug:'googledrive',...request})});
  assertConfirmed(response);
  const status=Number(response.status??response.status_code??response.data?.status??response.data?.status_code);
  if(status>=400)throw classifyFailure({providerStatus:status,error:response.data});
  return response.data??response;
 };
 const validId=x=>typeof x==='string'&&/^[\w-]{10,200}$/.test(x);
 const endpoint='https://www.googleapis.com/drive/v3/files/';
 return {
  reserve:async()=>{const d=await proxy({method:'GET',endpoint:'https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files'});const result=d?.ids?.[0]||d?.data?.ids?.[0];if(!validId(result))throw executionError('unconfirmed');return result;},
  create:async(file,dest,resource)=>{
   if(!validId(resource)||!Buffer.isBuffer(file.bytes)||file.bytes.length>5*1024*1024||!/^[-a-zA-Z0-9 ._]{1,100}\.pdf$/i.test(dest.name)||dest.folderId!=='root'&&!validId(dest.folderId))throw executionError('invalid_input');
   const boundary='aura_'+crypto.randomBytes(24).toString('hex');
   const metadata=JSON.stringify({id:resource,name:dest.name,mimeType:'application/pdf',parents:[dest.folderId]});
   const multipart=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+metadata+'\r\n--'+boundary+'\r\nContent-Type: application/pdf\r\n\r\n'),file.bytes,Buffer.from('\r\n--'+boundary+'--\r\n')]);
   const out=await proxy({method:'POST',endpoint:'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,parents,webViewLink',binary_body:{base64:multipart.toString('base64'),content_type:'multipart/related; boundary='+boundary}});
   const resourceId=out?.id??out?.data?.id;if(resourceId!==resource)throw executionError('unconfirmed');return {id:resource};
  },
  metadata:async(resource)=>{if(resource!=='root'&&!validId(resource))throw executionError('invalid_input');return proxy({method:'GET',endpoint:endpoint+encodeURIComponent(resource)+'?fields=id,name,mimeType,size,parents,trashed,sha256Checksum&supportsAllDrives=true'})},
  close:async()=>{try{await cp(route,{method:'DELETE'})}catch{}}
 };
}

// Deterministic post-write proof for a workbook, not a worksheet/tab.
// Search fallback is strictly read-only and tied to the original dispatch window.
const workbookCreateKeys=new Set(['GOOGLESHEETS_CREATE_GOOGLE_SHEET1','GOOGLESHEETS_CREATE_SPREADSHEET','GOOGLESHEETS_CREATE_GOOGLE_SHEET']);
export const isWorkbookCreate=a=>a?.provider==='composio'&&a.slug==='googlesheets'&&a.write===true&&workbookCreateKeys.has(a.key);
export function workbookReceipt(raw){
 const ids=new Set();
 function visit(v,d=0){if(!v||typeof v!=='object'||d>10)return;for(const [k,x] of Object.entries(v)){if(['spreadsheetId','spreadsheet_id'].includes(k)&&safeSpreadsheetId(x))ids.add(x);else if(['spreadsheetUrl','spreadsheet_url'].includes(k)&&typeof x==='string'){const m=x.match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{15,150})(?:\/|$)/);if(m)ids.add(m[1])}else if(typeof x==='object')visit(x,d+1)}}
 visit(raw);return ids.size===1?[...ids][0]:null;
}
export function workbookSpec(p){
 const roots=[p,p?.properties,p?.spreadsheet,p?.spreadsheet?.properties,p?.body,p?.body?.properties,p?.input,p?.input?.properties].filter(obj);
 const titles=[...new Set(roots.flatMap(x=>[x.title,x.name,x.spreadsheet_title,x.spreadsheetTitle].filter(v=>typeof v==='string'&&v.trim())))];
 if(titles.length!==1)return null;
 const tabNames=[];
 for(const x of roots){for(const list of [x.sheets,x.sheet_names,x.sheetNames])if(Array.isArray(list))for(const tab of list){
  const name=typeof tab==='string'?tab:tab?.properties?.title||tab?.title;
  if(typeof name!=='string'||!name.trim())return null;tabNames.push(name);
 }}
 // Do not claim initial cell content or other settings from a metadata check.
 const allowed=new Set(['title','name','spreadsheet_title','spreadsheetTitle','properties','spreadsheet','body','input','sheets','sheet_names','sheetNames','goal','intent']);
 if(roots.some(x=>Object.keys(x).some(k=>!allowed.has(k)&&x[k]!=null&&x[k]!=='')))return null;
 for(const x of roots)if(Array.isArray(x.sheets)&&x.sheets.some(t=>obj(t)&&(Object.keys(t).some(k=>!['properties','title'].includes(k))||obj(t.properties)&&Object.keys(t.properties).some(k=>k!=='title'))))return null;
 return {title:titles[0],tabs:[...new Set(tabNames)]};
}
export async function confirmWorkbookCreate({action,account,payload,receiptId,dispatchedAt,discover,execute}){
 if(!isWorkbookCreate(action)||account?.provider!=='composio'||account.providerSlug!==action.slug||account.configKey!==action.configKey)throw executionError('connection_required');
 const spec=workbookSpec(payload);if(!spec)throw executionError('unconfirmed');
 const catalog=await discover(account,['GOOGLESHEETS_GET_SPREADSHEET_INFO','GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_GET_DRIVE_FILE_METADATA']);
 const tool=key=>catalog.find(a=>a.key===key&&a.write===false&&a.provider===action.provider&&a.slug===action.slug&&a.configKey===action.configKey);
 const meta=tool('GOOGLESHEETS_GET_SPREADSHEET_INFO');
 if(!meta)throw executionError('schema_changed');
 const read=async id=>{
  const props=meta.schema.properties,k=['spreadsheet_id','spreadsheetId'].find(k=>props[k]?.type==='string');if(!k)throw executionError('schema_changed');
  const raw=await execute(meta,{[k]:id,...(props.fields?.type==='string'?{fields:'spreadsheetId,properties(title),sheets(properties(sheetId,title))'}:{}),...(props.include_grid_data?.type==='boolean'?{include_grid_data:false}:{})},account);
  const root=locate(raw,o=>(o.spreadsheetId||o.spreadsheet_id)===id&&o.properties?.title===spec.title&&Array.isArray(o.sheets));
  if(!root||!root.sheets.length||!spec.tabs.every(t=>root.sheets.some(x=>x?.properties?.title===t)))throw executionError('unconfirmed');
  return {spreadsheetId:id,properties:{title:spec.title},sheets:root.sheets.map(x=>({properties:{sheetId:x?.properties?.sheetId,title:x?.properties?.title}})),spreadsheetUrl:'https://docs.google.com/spreadsheets/d/'+id+'/edit'};
 };
 if(safeSpreadsheetId(receiptId))return read(receiptId);
 if(!Number.isFinite(dispatchedAt)||dispatchedAt<=0)throw executionError('unconfirmed');
 const search=tool('GOOGLESHEETS_SEARCH_SPREADSHEETS');if(!search)throw executionError('schema_changed');
 const p=search.schema.properties,args={};
 const q=['q','query','search_query','search_term','search','title','name','spreadsheet_name'].find(k=>p[k]?.type==='string');
 if(!q)throw executionError('schema_changed');
 const escaped=spec.title.replace(/\\/g,'\\\\').replace(/'/g,"\\'");
 if(p.created_after?.type==='string')args.created_after=new Date(dispatchedAt-3000).toISOString();
 if(p.search_type?.type==='string')args.search_type='name';
 if(p.include_shared_drives?.type==='boolean')args.include_shared_drives=false;
 if(p.include_trashed?.type==='boolean')args.include_trashed=false;
 args[q]=q==='q'?"name = '"+escaped+"' and trashed = false":spec.title;
 if(p.fields?.type==='string')args.fields='nextPageToken,incompleteSearch,files(id,name,mimeType,createdTime,trashed)';
 for(const k of ['page_size','pageSize','limit','max_results'])if(['integer','number'].includes(p[k]?.type))args[k]=100;
 const result=await execute(search,args,account);
 const candidates=new Map();let incomplete=false;
 function scan(v,d=0){if(!v||typeof v!=='object'||d>10)return;
  if(v.nextPageToken||v.next_page_token||v.has_more||v.incompleteSearch||v.truncated)incomplete=true;
  const id=v.spreadsheetId||v.spreadsheet_id||v.fileId||v.file_id||v.id;
  const title=v.name||v.title||v.properties?.title;
  if(safeSpreadsheetId(id)&&title===spec.title&&v.trashed!==true)candidates.set(id,v);
  for(const x of Object.values(v))if(typeof x==='object')scan(x,d+1);
 }
 scan(result);if(incomplete||!candidates.size||candidates.size>20)throw executionError('unconfirmed');
 const matches=[];const driveMeta=tool('GOOGLESHEETS_GET_DRIVE_FILE_METADATA');
 for(const [id,v] of candidates){
  let created=v.createdTime||v.created_time;
  if(!created&&driveMeta){
   const props=driveMeta.schema.properties,k=['file_id','fileId','spreadsheet_id','spreadsheetId'].find(k=>props[k]?.type==='string');
   if(k){const raw=await execute(driveMeta,{[k]:id,...(props.fields?.type==='string'?{fields:'id,name,createdTime,mimeType,trashed'}:{})},account);const m=locate(raw,o=>(o.id||o.file_id||o.fileId)===id&&(o.name||o.title)===spec.title);created=m?.createdTime||m?.created_time;if(m?.trashed===true)continue}
  }
  const time=Date.parse(created);if(!Number.isFinite(time))throw executionError('unconfirmed');
  if(time>=dispatchedAt-2000&&time<=dispatchedAt+120000)matches.push(id);
 }
 if(matches.length!==1)throw executionError('unconfirmed',{detail:'The original account did not identify exactly one new workbook in the approved dispatch window.'});
 return read(matches[0]);
}

// Metadata and cell-value proofs are different contracts: a worksheet's
// numeric ID (including zero) is not the spreadsheet resource ID.
export function workbookMetadataIntent(a,step={}){
 if(a?.provider!=='composio'||a.slug!=='googlesheets'||a.write!==false)return false;
 const title=String(step.title||'');
 return /^(?:identify|find|list|get|read|retrieve|inspect|confirm|locate)\b/i.test(title)&&/\b(?:worksheets?|tabs?|sheet names?|spreadsheet metadata)\b/i.test(title)&&! /\b(?:values|contents?|cells?|data|figures|rows?|columns?|write|update|populate|template|delete|create|edit)\b/i.test(title);
}
export async function confirmWorkbookMetadata({action,account,spreadsheetId,discover,execute}){
 if(action?.provider!=='composio'||action.slug!=='googlesheets'||account?.provider!=='composio'||account.providerSlug!==action.slug||account.configKey!==action.configKey||!safeSpreadsheetId(spreadsheetId))throw executionError('connection_required');
 const tools=await discover(account,['GOOGLESHEETS_GET_SPREADSHEET_INFO']);
 const meta=tools.find(a=>a.key==='GOOGLESHEETS_GET_SPREADSHEET_INFO'&&a.write===false&&a.slug===action.slug&&a.provider===action.provider&&a.configKey===action.configKey);
 if(!meta)throw executionError('schema_changed');
 const p=meta.schema.properties,k=['spreadsheet_id','spreadsheetId'].find(k=>p[k]?.type==='string');
 if(!k)throw executionError('schema_changed');
 const raw=await execute(meta,{[k]:spreadsheetId,...(p.fields?.type==='string'?{fields:'spreadsheetId,properties(title),sheets(properties(sheetId,title,hidden,gridProperties(rowCount,columnCount)))'}:{}),...(p.include_grid_data?.type==='boolean'?{include_grid_data:false}:{})},account);
 const root=locate(raw,o=>(o.spreadsheetId||o.spreadsheet_id)===spreadsheetId&&typeof o.properties?.title==='string'&&Array.isArray(o.sheets));
 if(!root||!root.sheets.length||root.sheets.some(x=>typeof x?.properties?.title!=='string'||!Number.isInteger(x.properties.sheetId)))throw executionError('evidence_incomplete');
 return {spreadsheetId,properties:{title:root.properties.title},sheets:root.sheets.map(x=>({properties:x.properties})),spreadsheetUrl:'https://docs.google.com/spreadsheets/d/'+spreadsheetId+'/edit'};
}
const workbookValuesKeys=new Set(['GOOGLESHEETS_VALUES_UPDATE','GOOGLESHEETS_UPDATE_VALUES_BATCH']);
export const isWorkbookValuesWrite=a=>a?.provider==='composio'&&a.slug==='googlesheets'&&a.write===true&&workbookValuesKeys.has(a.key);
const a1Col=s=>[...s.toUpperCase()].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
function splitValueRange(value){
 if(typeof value!=='string'||value.length>350)return null;
 const i=value.lastIndexOf('!');if(i<=0)return null;
 const tab=value.slice(0,i),name=tab.startsWith("'")&&tab.endsWith("'")?tab.slice(1,-1).replace(/''/g,"'"):tab;
 const m=value.slice(i+1).match(/^([A-Za-z]{1,3})([1-9][0-9]*)(?::([A-Za-z]{1,3})([1-9][0-9]*))?$/);
 if(!name||!m)return null;
 return {name,col:a1Col(m[1]),row:Number(m[2]),endCol:m[3]?a1Col(m[3]):null,endRow:m[4]?Number(m[4]):null};
}
export function workbookValueSpec(a,p){
 if(!isWorkbookValuesWrite(a)||!obj(p))return null;
 const id=p.spreadsheet_id??p.spreadsheetId;if(!safeSpreadsheetId(id))return null;
 const body=obj(p.body)?p.body:p;
 const allowedTop=new Set(['spreadsheet_id','spreadsheetId','range','values','data','body','major_dimension','majorDimension','value_input_option','valueInputOption','include_values_in_response','includeValuesInResponse','response_value_render_option','responseValueRenderOption','response_date_time_render_option','responseDateTimeRenderOption','goal','intent']);
 if(Object.keys(p).some(k=>!allowedTop.has(k))||Object.keys(body).some(k=>!allowedTop.has(k))||!Array.isArray(body.data)&&Array.isArray(p.data)&&body!==p)return null;
 const input=body.value_input_option??body.valueInputOption??p.value_input_option??p.valueInputOption??'RAW';
 if(!['RAW','USER_ENTERED'].includes(input))return null;
 const list=Array.isArray(body.data)?body.data:Array.isArray(body.values)&&typeof (p.range??body.range)==='string'?[{range:p.range??body.range,values:body.values,major_dimension:body.major_dimension??body.majorDimension}]:null;
 if(!list?.length||list.length>12)return null;
 const ranges=[];let count=0;
 for(const t of list){
  const allowed=['range','values','major_dimension','majorDimension'];if(!obj(t)||Object.keys(t).some(k=>!allowed.includes(k)))return null;
  if(!['ROWS',undefined].includes(t.major_dimension??t.majorDimension)||!Array.isArray(t.values)||!t.values.length||t.values.length>250)return null;
  const range=splitValueRange(t.range);if(!range)return null;
  let width=0;
  for(const row of t.values){if(!Array.isArray(row)||row.length>50||row.some(v=>v!==null&&!['string','number','boolean'].includes(typeof v)||typeof v==='number'&&!Number.isFinite(v)))return null;width=Math.max(width,row.length);count+=row.length}
  if(!width||!t.values.some(row=>row.some(v=>v!==null&&v!==''))||count>10000||range.endCol!==null&&range.col+width-1>range.endCol||range.endRow!==null&&range.row+t.values.length-1>range.endRow)return null;
  const exact=quoteTab(range.name)+'!'+colName(range.col)+range.row+':'+colName(range.col+width-1)+(range.row+t.values.length-1);
  ranges.push({range:exact,values:t.values,start:range});
 }
 // Overlap changes the final expectation. Refuse ambiguous overlapping writes.
 for(let i=0;i<ranges.length;i++)for(let j=0;j<i;j++){const x=splitValueRange(ranges[i].range),y=splitValueRange(ranges[j].range);if(x.name===y.name&&x.col<=y.endCol&&y.col<=x.endCol&&x.row<=y.endRow&&y.row<=x.endRow)return null}
 return {spreadsheetId:id,input,ranges};
}
export async function confirmWorkbookValues({action,account,payload,discover,execute}){
 const spec=workbookValueSpec(action,payload);if(!spec)throw executionError('unconfirmed');
 const metadata=await confirmWorkbookMetadata({action,account,spreadsheetId:spec.spreadsheetId,discover,execute});
 if(spec.ranges.some(r=>!metadata.sheets.some(s=>s.properties.title===r.start.name)))throw executionError('unconfirmed');
 const tools=await discover(account,['GOOGLESHEETS_VALUES_GET']);
 const get=tools.find(x=>x.key==='GOOGLESHEETS_VALUES_GET'&&x.write===false&&x.provider===action.provider&&x.slug===action.slug&&x.configKey===action.configKey);
 const p=get?.schema?.properties,k=p&&['spreadsheet_id','spreadsheetId'].find(k=>p[k]?.type==='string'),render=p&&['value_render_option','valueRenderOption'].find(k=>p[k]?.type==='string');
 if(!get||!k||p.range?.type!=='string'||!render)throw executionError('schema_changed');
 const verified=[];
 for(const r of spec.ranges){
  const raw=await execute(get,{[k]:spec.spreadsheetId,range:r.range,[render]:spec.input==='USER_ENTERED'?'FORMULA':'UNFORMATTED_VALUE'},account);
  const found=locate(raw,o=>typeof o.range==='string'&&Array.isArray(o.values));
  const actual=found&&splitValueRange(found.range),expected=splitValueRange(r.range);
  if(!actual||actual.name!==expected.name||actual.col!==expected.col||actual.row!==expected.row||found.majorDimension&&found.majorDimension!=='ROWS'||found.major_dimension&&found.major_dimension!=='ROWS')throw executionError('unconfirmed');
  for(let i=0;i<r.values.length;i++)for(let j=0;j<r.values[i].length;j++){
   const want=r.values[i][j],have=found.values[i]?.[j];
   // null is a skip in Google's values API. Explicit empty string is a clear.
   if(want===null)continue;
   if(want===''&&(have===undefined||have===''))continue;
   if(want===have)continue;
   if(spec.input==='USER_ENTERED'&&typeof want==='string'&&typeof have==='number'&&/^-?\d+(?:\.\d+)?$/.test(want)&&Number(want)===have)continue;
   throw executionError('unconfirmed');
  }
  verified.push({range:r.range,values:found.values});
 }
 return {...metadata,spreadsheetResults:verified};
}

// A fixed create and exact readback. Neither the browser nor MCP supplies URLs,
// methods, formulas, account credentials or a resource to overwrite.
export async function fixedSheetCreate(cp,user,account,payload,authorized,receipt){
 if(account.provider!=='composio'||account.providerSlug!=='googlesheets')throw Error('preflight');
 const scope=sessionBody(user,'googlesheets',account,'GOOGLESHEETS_CREATE_GOOGLE_SHEET1');
 const allowed=scope.tools.googlesheets.enable;
 allowed.push('GOOGLESHEETS_UPDATE_SHEET_PROPERTIES','GOOGLESHEETS_VALUES_UPDATE','GOOGLESHEETS_VALUES_GET','GOOGLESHEETS_FORMAT_CELL','GOOGLESHEETS_UPDATE_DIMENSION_PROPERTIES');
 let session;
 try{
  session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(scope)});
  if(!session?.session_id||!id.test(session.session_id)||!authorized())throw Error();
 }catch{throw Error('preflight')}
 const route='/tool_router/session/'+session.session_id;
 async function run(key,args){
  const tool_slug='GOOGLESHEETS_'+key;
  if(!allowed.includes(tool_slug)||!authorized())throw Error('authorization');
  const r=await cp(route+'/execute',{method:'POST',timeout:60000,body:JSON.stringify({tool_slug,arguments:args,account:account.id})});
  assertConfirmed(r);
  if(r.result_type!=='completed')throw Error('receipt');
  return assertConfirmed(r.data);
 }
 try{
  const title=payload.properties.title;
  const raw=await run('CREATE_GOOGLE_SHEET1',{title});
  const sid=workbookReceipt(raw);
  if(!sid)throw Error('receipt');
  receipt(sid);
  // Never populate a search hit. Require the exact fresh, single-tab create response.
  const created=locate(raw,o=>o.spreadsheetId===sid&&o.properties?.title===title&&o.sheets?.length===1);
  const sheetId=created?.sheets[0]?.properties?.sheetId;
  if(!Number.isSafeInteger(sheetId)||sheetId<0)throw Error('receipt');
  const tab=payload.sheets[0];
  const properties={sheetId,title:'Dashboard',gridProperties:{frozenRowCount:4,hideGridlines:true}};
  await run('UPDATE_SHEET_PROPERTIES',{spreadsheetId:sid,updateSheetProperties:{properties,fields:'title,gridProperties.frozenRowCount,gridProperties.hideGridlines'}});
  const values=tab.data[0].rowData.map(r=>r.values.map(c=>c.userEnteredValue?.stringValue??c.userEnteredValue?.formulaValue??''));
  while(values.length<23)values.push(['']);
  values.push(...inputs);
  const target={spreadsheet_id:sid,range:'Dashboard!A1:H30'};
  await run('VALUES_UPDATE',{...target,values,value_input_option:'USER_ENTERED'});
  const read=await run('VALUES_GET',{...target,value_render_option:'FORMULA'});
  const actual=locate(read,o=>Array.isArray(o.values))?.values;
  if(!actual||values.some((row,i)=>row.some((v,j)=>(actual[i]?.[j]??'')!==v)))throw Error('verification');
  const format=(range,background_color,text_color,bold=false)=>run('FORMAT_CELL',{spreadsheet_id:sid,sheet_name:'Dashboard',range,background_color,text_color,bold});
  try{
   await run('UPDATE_DIMENSION_PROPERTIES',{spreadsheet_id:sid,sheet_id:sheetId,dimension:'COLUMNS',start_index:0,end_index:8,pixel_size:200});
   await format('A1:H4','#195653','#FFFFFF',true);
   await format('D5:E11','#E7F4FC','#145B89');
   await format('G5:H11','#E7F4FC','#145B89');
  }catch{throw Error('formatting')}
  return sid;
 }finally{try{await cp(route,{method:'DELETE'})}catch{}}
}

async function sheetRead(cp,user,account,key,args){
 if(account.provider!=='composio'||account.providerSlug!=='googlesheets'||!['GOOGLESHEETS_SEARCH_SPREADSHEETS','GOOGLESHEETS_VALUES_GET'].includes(key))throw Error('account');
 const session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,'googlesheets',account,key))});
 if(!session?.session_id||!id.test(session.session_id))throw Error('session');
 const route='/tool_router/session/'+session.session_id;
 try{
  const r=await cp(route+'/execute',{method:'POST',body:JSON.stringify({tool_slug:key,arguments:args,account:account.id})});
  assertConfirmed(r);
  if(r.result_type!=='completed')throw Error('search');
  return assertConfirmed(r.data);
 }finally{try{await cp(route,{method:'DELETE'})}catch{}}
}
export const kpiKey=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
export function sheetIssue(e){
 const code=String(e.providerCode||'');
 return [Number(e.providerStatus)||'',/^[A-Z0-9_]{3,65}$/.test(code)?code:'',/^[a-z_]{3,30}$/.test(e.failureKind||'')?e.failureKind:''].filter(Boolean).join(' ')||'unexpected response';
}
export async function findDashboard(cp,user,account,info){
 const raw=await sheetRead(cp,user,account,'GOOGLESHEETS_SEARCH_SPREADSHEETS',{query:info.business.trim().split(/\s+/)[0],search_type:'name',max_results:100,include_trashed:false,include_shared_drives:false,order_by:'createdTime desc'});
 const list=locate(raw,o=>Array.isArray(o.spreadsheets));
 if(!list||list.next_page_token||list.total_found!==list.spreadsheets.length||list.spreadsheets.length>=100)throw Error('incomplete');
 const matches=list.spreadsheets.filter(f=>{
  if(!safeSpreadsheetId(f.id)||typeof f.name!=='string')throw Error('metadata');
  const name=kpiKey(f.name);
  return !f.trashed&&[info.business,info.product,'KPI',...info.month.split(' ')].every(x=>name.includes(kpiKey(x)));
 });
 if(!matches.length)return null;
 matches.sort((a,b)=>Number(b.name===info.title)-Number(a.name===info.title)||String(b.createdTime).localeCompare(String(a.createdTime)));
 const f=matches[0];
 const {rows,result}=await scenarioState(cp,user,account,f.id);
 const top=kpiKey(rows?.slice(0,3).flat().join(' ')||'');
 const header=(rows?.[3]||[]).map(v=>kpiKey(String(v)));
 if(![info.business,info.product,...info.month.split(' ')].every(x=>top.includes(kpiKey(x)))||
 !header[3]?.includes('target')||!header[4]?.includes('actual')||!rows?.[4]?.[1]||
 !info.competitors.every(d=>header.slice(6,8).some(v=>v.includes(kpiKey(d.replace(/^www\./i,'').split('.')[0])))))throw Error('mismatch');
 const status=result.verified?'Scenario verified.':result.verified===false?'Scenario needs review.':'Existing template found.';
 return {title:f.name,link:'https://docs.google.com/spreadsheets/d/'+f.id+'/edit',status:status+' '+result.actuals+' measured business KPIs. No new file created.',plan:result.ready?{sid:f.id,rows,inputs:result.inputs,labels:result.labels}:null};
}

import {inspect,scenario,inputs} from './scenario.mjs';
async function scenarioState(cp,user,account,sid){
 const get=async value_render_option=>{
  const raw=await sheetRead(cp,user,account,'GOOGLESHEETS_VALUES_GET',{spreadsheet_id:sid,range:'Dashboard!A1:H30',value_render_option});
  const rows=locate(raw,o=>Array.isArray(o.values))?.values;
  if(!rows?.length)throw Error('read');
  return rows;
 };
 const rows=await get('FORMULA');
 let result=inspect(rows);
 if(result.verified===false)result=inspect(rows,await get('UNFORMATTED_VALUE'));
 return {rows,result};
}
export async function writeScenario(cp,user,account,sid,expected,authorized){
 if(!safeSpreadsheetId(sid)||account.providerSlug!=='googlesheets'||account.provider!=='composio')throw Error('account');
 const key='GOOGLESHEETS_VALUES_UPDATE';
 const session=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(sessionBody(user,'googlesheets',account,key))});
 if(!session?.session_id||!id.test(session.session_id))throw Error('session');
 const route='/tool_router/session/'+session.session_id;
 try{
  const check=await scenarioState(cp,user,account,sid);
  if(!check.result.ready||JSON.stringify(check.rows)!==JSON.stringify(expected)||!authorized())throw Error('changed');
  const args={spreadsheet_id:sid,range:'Dashboard!A15:H19',value_input_option:'USER_ENTERED',values:scenario()};
  const r=await cp(route+'/execute',{method:'POST',body:JSON.stringify({tool_slug:key,arguments:args,account:account.id})});
  assertConfirmed(r);
  if(r.result_type!=='completed')throw Error('receipt');
  if(!(await scenarioState(cp,user,account,sid)).result.verified)throw Error('verification');
 }finally{try{await cp(route,{method:'DELETE'})}catch{}}
}

// The test accepts a Studio connection ID only. Never accept a project, Adobe
// account, tool name or provider arguments from the browser.
export async function testFrameConnection(cp,user,connection){
 const account=(await composioAccounts(cp,user)).find(a=>a.id===connection&&a.providerSlug===frameSlug);
 if(!account?.authConfigId||account.authConfigId!==await frameConfig(cp))throw Error('connection');
 const keys=['FRAME_IO_V4_LIST_ACCOUNTS','FRAME_IO_V4_LIST_PROJECTS'];
 const binding=sessionBody(user,frameSlug,account,keys[0]);
 binding.tools[frameSlug].enable=keys;
 const s=await cp('/tool_router/session',{method:'POST',body:JSON.stringify(binding)});
 if(!s?.session_id||!id.test(s.session_id))throw Error('session');
 const route='/tool_router/session/'+s.session_id;
 async function list(tool_slug,args){
  const r=await cp(route+'/execute',{method:'POST',body:JSON.stringify({tool_slug,account:account.id,arguments:{page_size:5,include_total_count:true,...args}})});
  assertConfirmed(r);
  if(r.result_type!=='completed')throw Error('incomplete');
  const page=locate(assertConfirmed(r.data),o=>Array.isArray(o.items)||o.total_count===0);
  if(!page)throw Error('response');
  return page;
 }
 try{
  const accounts=await list(keys[0],{});
  const first=accounts.items?.[0];
  if(!first&&accounts.total_count===0)return {accounts:0};
  if(!first||!id.test(first.id||''))throw Error('account');
  const projects=await list(keys[1],{account_id:first.id});
  const items=projects.items||[];
  if(items.some(p=>typeof p?.name!=='string'||!p.id))throw Error('projects');
  return {account:String(first.display_name||'Frame.io').slice(0,100),projects:items.slice(0,5).map(p=>p.name.slice(0,120)),total:Number.isSafeInteger(projects.total_count)?projects.total_count:null};
 }finally{try{await cp(route,{method:'DELETE'})}catch{}}
}
