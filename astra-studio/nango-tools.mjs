// Scoped Nango Agent Session MCP tools. All URLs, credentials, and account
// bindings originate on the server. Discovery never calls an external app tool.
import crypto from 'node:crypto';
import {actionPayload,safeResult,safeValue} from './pipedream.mjs';
import {classifyFailure,assertConfirmed,executionError} from './execution-engine.mjs';
const safeName=/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,180}$/;
const fieldName=/^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/;
const forbidden=/(?:password|secret|access.?token|refresh.?token|api.?key|authorization|private.?key|credential|__proto__|constructor|prototype)/i;
const generic=/(?:^|[-_:])(?:execute[-_]?(?:code|sql|command|script)|run[-_]?(?:code|sql|command|script)|shell|bash|raw[-_]?(?:http|request)|proxy|http[-_]request|manage[-_]credentials|nango_execute)(?:$|[-_:])/i;
const meta={nango_tool_search:false,nango_execute:false,nango_proxy:false,nango_create_connection:false,nango_query_result:false};
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const str=(x,n)=>String(x??'').slice(0,n);
function unwrap(result){
 if(result?.isError)throw classifyFailure(result);
 if(result?.structuredContent!==undefined)return result.structuredContent;
 const parts=(result?.content||[]).filter(x=>x.type==='text').map(x=>{try{return JSON.parse(x.text)}catch{return x.text}});
 return parts.length===1?parts[0]:parts;
}
function assertSuccess(x){return assertConfirmed(x)}
async function receive(res,id){
 if(!res.ok)throw classifyFailure({providerStatus:res.status,retryAfter:res.headers.get('retry-after')});
 if(res.status===202||res.status===204)return null;
 if((res.headers.get('content-type')||'').includes('text/event-stream')){
  const reader=res.body.getReader(),dec=new TextDecoder();let buf='',total=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>1500000)throw Error('Nango MCP response too large.');buf+=dec.decode(value,{stream:true});let i;while((i=buf.search(/\r?\n\r?\n/))!==-1){const chunk=buf.slice(0,i);buf=buf.slice(i+(buf[i]==='\r'?4:2));const raw=chunk.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!raw)continue;let msg;try{msg=JSON.parse(raw)}catch{continue}if(msg.id===id)return msg}}}finally{void reader.cancel().catch(()=>{})}
  throw Error('Nango MCP did not return a response.');
 }
 const raw=await res.text();if(raw.length>1500000)throw Error('Nango MCP response too large.');return JSON.parse(raw);
}
async function scoped(ng,account,tool,fn,fetcher=fetch){
 if(account.provider!=='nango'||!safeName.test(account.configKey)||!account.id)throw Error('Select a verified Nango connection.');
 const key=account.configKey,selected=Array.isArray(tool)?tool:tool?[tool]:null;
 const request={tenant:{connections:{pinned:[{integration_id:key,connection_id:account.id}]}},toolset:{[key]:selected?{allow:{tools:selected}}:'*'},meta_tools:{...meta,nango_tool_search:!selected},expires_in:'5m',...(selected?{pinned_tools:{[key]:selected}}:{})};
 const response=await ng('/sessions',{method:'POST',body:JSON.stringify(request)}),session=response.data||response;
 const sid=session.session_id,token=session.session_token,url=new URL(session.mcp_url);
 if(!sid||!token||url.origin!=='https://api.nango.dev'||url.username||url.password)throw Error('Nango did not return a trusted Agent Session.');
 let rpcId=0,transportId=null,protocol=null;
 async function rpc(method,params,notify=false){
  const id=++rpcId;
  const res=await fetcher(url.href,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream',...(transportId?{'Mcp-Session-Id':transportId}:{}),...(protocol?{'MCP-Protocol-Version':protocol}:{})},body:JSON.stringify({jsonrpc:'2.0',method,params,...(notify?{}:{id})}),redirect:'error',signal:AbortSignal.timeout(80000)});
  transportId=res.headers.get('mcp-session-id')||transportId;
  if(notify){if(!res.ok)throw Error('Nango MCP initialization failed.');return null}
  const msg=await receive(res,id);if(msg?.error)throw classifyFailure(msg.error);if(!msg||msg.id!==id||!Object.hasOwn(msg,'result'))throw executionError('unconfirmed');return msg.result;
 }
 try{const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'AURA Astra',version:'1.0.0'}});protocol=init.protocolVersion||'2025-03-26';await rpc('notifications/initialized',{},true);return await fn(rpc)}finally{try{await ng('/sessions/'+encodeURIComponent(sid),{method:'DELETE'})}catch{}}
}
function validateSchema(schema,depth=0){
 if(!object(schema)||depth>6||schema.$ref||schema.allOf||schema.not||schema.if||schema.then||schema.else)return false;
 if(schema.anyOf||schema.oneOf){const variants=schema.anyOf||schema.oneOf;return Array.isArray(variants)&&variants.length<=8&&variants.every(v=>validateSchema(v,depth+1))}
 if(Array.isArray(schema.type))return schema.type.length<=5&&schema.type.every(t=>validateSchema({...schema,type:t},depth+1));
 if(schema.type==='object'||schema.properties){if(!object(schema.properties||{})||Object.keys(schema.properties||{}).length>35||schema.additionalProperties&&schema.additionalProperties!==true&&!(object(schema.additionalProperties)&&Object.keys(schema.additionalProperties).length===0))return false;return Object.entries(schema.properties||{}).every(([k,v])=>fieldName.test(k)&&!forbidden.test(k)&&validateSchema(v,depth+1))&&(!schema.required||Array.isArray(schema.required)&&schema.required.every(k=>Object.hasOwn(schema.properties||{},k)))}
 if(schema.type==='array')return validateSchema(schema.items,depth+1);
 return ['string','number','integer','boolean','null'].includes(schema.type)||(!schema.type&&(Array.isArray(schema.enum)||Object.hasOwn(schema,'const')));
}
function fieldsFor(schema){return Object.entries(schema.properties||{}).map(([name,p])=>({name,label:str(p.title||name,120),description:str(p.description,400),type:typeof p.type==='string'?(p.type==='null'?'any':p.type):p.properties?'object':'any',required:(schema.required||[]).includes(name),...(Array.isArray(p.enum)&&p.enum.every(v=>['string','number','boolean'].includes(typeof v))?{options:p.enum.slice(0,80).map(value=>({value,label:String(value)}))}:{})}))}
function validateValue(s,v,path){
 if(s.anyOf||s.oneOf){const variants=s.anyOf||s.oneOf;let n=0;for(const variant of variants){try{validateValue(variant,v,path);n++}catch{}}if(!n||s.oneOf&&n!==1)throw Error(path+' does not match an allowed schema.');return}
 if(Array.isArray(s.type)){for(const type of s.type)try{validateValue({...s,type},v,path);return}catch{}throw Error(path+' has an invalid type.')}
 if(s.enum&&!s.enum.some(x=>JSON.stringify(x)===JSON.stringify(v)))throw Error(path+' must use a listed value.');
 if(Object.hasOwn(s,'const')&&JSON.stringify(s.const)!==JSON.stringify(v))throw Error(path+' must match the required value.');
 if(s.type==='object'||s.properties){if(!object(v))throw Error(path+' must be an object.');for(const k of Object.keys(v))if(!Object.hasOwn(s.properties||{},k))throw Error(path+'.'+k+' is not supported by this app.');for(const k of s.required||[])if(!Object.hasOwn(v,k))throw Error(path+'.'+k+' is required.');for(const [k,x] of Object.entries(v))validateValue(s.properties[k],x,path+'.'+k);return}
 if(s.type==='array'){if(!Array.isArray(v)||v.length<(s.minItems||0)||v.length>(s.maxItems??200))throw Error(path+' has an invalid list.');v.forEach(x=>validateValue(s.items,x,path+' item'));return}
 if(!s.type)return;
 if(s.type==='integer'?!Number.isSafeInteger(v):s.type==='null'?v!==null:typeof v!==s.type)throw Error(path+' has an invalid type.');
 if(typeof v==='string'){
  if(v.length<(s.minLength||0)||v.length>(s.maxLength??16000))throw Error(path+' has an invalid length.');
  if(s.format==='email'&&!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v))throw Error(path+' needs a valid email address.');
  if(s.format==='date-time'&&(!/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(v)||!Number.isFinite(Date.parse(v))))throw Error(path+' needs a valid date and time with a time zone.');
  if(s.format==='date'&&(!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))))throw Error(path+' needs a valid date.');
 }
 if(typeof v==='number'&&(v<(s.minimum??-Infinity)||v>(s.maximum??Infinity)||v<=(s.exclusiveMinimum??-Infinity)||v>=(s.exclusiveMaximum??Infinity)))throw Error(path+' is outside its allowed range.');
}
export function nangoPayload(a,params){
 // The reviewed JSON values are exact, including explicit null and empty
 // optional strings. Do not parse strings into another type or drop null.
 if(!object(params))throw Error('Enter the action details.');
 const allowed=new Set(a.fields.map(f=>f.name)),payload=Object.create(null);
 for(const [k,v] of Object.entries(params)){
  if(!allowed.has(k))throw Error('Unknown action parameter: '+str(k,80));
  const f=a.fields.find(x=>x.name===k);
  // Old drafts used blank placeholders for optional non-text fields.
  // They represent an unset field rather than a provider value.
  if(v===''&&!f.required&&f.type!=='string')continue;
  if(v===''&&f.required)throw Error('Complete '+f.label+'.');
  payload[k]=safeValue(v);
 }
 if(JSON.stringify(payload).length>40000)throw Error('Action parameters exceed the size limit.');
 validateValue(a.schema,payload,'Parameters');return payload;
}
function digest(x){return crypto.createHash('sha256').update(x).digest('hex').slice(0,32)}
function stable(x){return Array.isArray(x)?'['+x.map(stable).join(',')+']':object(x)?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x)}
// Nango catalog schema uses local JSON Pointer refs. Resolve only local
// definitions, with bounded depth/cycle protection. Never fetch external refs.
function inlineSchema(root){
 function visit(x,depth=0,stack=[]){
  if(depth>12)throw Error('Schema too complex');
  if(Array.isArray(x))return x.map(y=>visit(y,depth+1,stack));
  if(!object(x))return x;
  if(x.$ref){
   if(typeof x.$ref!=='string'||!/^#\/(?:definitions|\$defs)\/[a-zA-Z0-9_.-]+$/.test(x.$ref)||stack.includes(x.$ref))throw Error('Unsupported schema reference');
   const [,section,key]=x.$ref.split('/');if(!Object.hasOwn(root[section]||{},key))throw Error('Missing local schema reference');
   return visit(root[section][key],depth+1,[...stack,x.$ref]);
  }
  return Object.fromEntries(Object.entries(x).filter(([k])=>!['definitions','$defs','$schema'].includes(k)).map(([k,v])=>[k,visit(v,depth+1,stack)]));
 }
 return visit(root);
}
function normalize(raw,account){
 let schema=raw.inputSchema||raw.input_schema||raw.schema||raw.parameters||raw.input;
 if(typeof schema==='string'){try{schema=JSON.parse(schema)}catch{return null}}
 try{schema=inlineSchema(schema)}catch{return null}
 const full=raw.name||raw.tool_name||raw.toolName||raw.id||(typeof raw.tool==='string'?raw.tool:null);const prefix=account.configKey+'__';
 if(typeof full!=='string'||!full.startsWith(prefix)||!safeName.test(full)||!validateSchema(schema)||!(schema.type==='object'||schema.properties)||JSON.stringify(schema).length>40000)return null;
 const key=full.slice(prefix.length);if(!safeName.test(key)||forbidden.test(key)||generic.test(key))return null;
 const annotations=raw.annotations||{},title=str(raw.title||annotations.title||key.replace(/[-_]/g,' '),120);
 // Unknown annotations are approval-gated, including seemingly read-like tools.
 const read=(annotations.readOnlyHint===true||annotations.read_only_hint===true)&&annotations.destructiveHint!==true&&/^(?:get|list|search|find|retrieve|read|fetch|lookup|check|describe|count|view|download)[-_.]/i.test(key)&&!/(?:delete|send|create|update|post|execute|write|upload|purchase|charge|transfer|grant|revoke)/i.test(key);
 return {op:'ng:'+digest(account.configKey+'\0'+full),key,sessionName:full,configKey:account.configKey,slug:account.providerSlug||account.slug,tool:account.name,title,description:str(raw.description,650),schema,fields:fieldsFor(schema),write:!read,type:'dynamic',provider:'nango'};
}
function collect(value,out,account,depth=0){
 if(depth>9||out.size>=60||!value)return;
 if(typeof value==='string'){try{collect(JSON.parse(value),out,account,depth+1)}catch{}return}
 if(Array.isArray(value)){for(const item of value)collect(item,out,account,depth+1);return}
 if(object(value)){const a=normalize(value,account);if(a)out.set(a.op,a);for(const k of ['matches','tools','results','integrations','data','content','structuredContent','tool','text','queries','output','result','query_results','search_results','items','functions'])if(value[k]){const v=value[k];if(k==='integrations'&&object(v)&&!Array.isArray(v)){for(const entry of Object.values(v))collect(entry,out,account,depth+1)}else collect(v,out,account,depth+1)}}
}
async function catalogAction(ng,account,entry){
 const provider=account.providerSlug||account.configKey;
 if(!safeName.test(provider)||!safeName.test(entry.name)||entry.enabled===false||!['tools-catalog','catalog'].includes(entry.source))return null;
 const data=(await ng('/catalog/'+encodeURIComponent(provider)+'/functions/'+encodeURIComponent(entry.name)+'?type=tool')).data;
 if(data?.type!=='tool'||data.name!==entry.name||!data.input_json_schema)return null;
 const tags=data.meta?.tags||{};
 const a=normalize({name:account.configKey+'__'+entry.name,description:data.description,inputSchema:data.input_json_schema,annotations:{readOnlyHint:tags.read_only_hint==='true'||tags.read_only_hint===true,destructiveHint:tags.destructive_hint==='true'||tags.destructive_hint===true}},account);
 return a?{...a,transport:'catalog'}:null;
}
// Retrieve a named catalog operation with its real enabled schema. No tool
// call or credential export is performed.
export async function getNangoCatalogAction(ng,account,key){
 if(account.provider!=='nango'||!safeName.test(account.configKey)||!safeName.test(key))throw Error('Choose the connected app.');
 const list=await ng('/integrations/'+encodeURIComponent(account.configKey)+'/functions?type=tool&search='+encodeURIComponent(key)+'&limit=100');
 const entry=(list.data||[]).find(x=>x.name===key&&x.enabled!==false);
 const action=entry&&await catalogAction(ng,account,entry);
 if(!action)throw executionError('schema_changed');
 return action;
}
export async function discoverNango(ng,account,goal,queries=[],fetcher=fetch){
 let found=[],candidateNames=[];
 try{found=await scoped(ng,account,null,async rpc=>{
  const list=await rpc('tools/list',{}),out=new Map();collect(list,out,account);
  if((list.tools||[]).some(t=>t.name==='nango_tool_search')){
   const result=await rpc('tools/call',{name:'nango_tool_search',arguments:{queries:[...new Set([...(queries||[]),goal].map(q=>str(q,240)).filter(Boolean))].slice(0,5),goal:str(goal,1000)}});
   const raw=unwrap(result);collect(raw,out,account);
   for(const row of raw?.results||[])for(const match of row.matches||[]){const full=match.tool||match.name,key=account.configKey+'__';if(typeof full==='string'){const name=full.startsWith(key)?full.slice(key.length):match.integration===account.configKey?full:null;if(name&&safeName.test(name)&&!generic.test(name)&&!forbidden.test(name))candidateNames.push(name);}}
   if(!out.size)console.info('Nango search metadata shape: '+JSON.stringify({root:Array.isArray(raw)?'array':Object.keys(raw||{}).slice(0,10),results:Array.isArray(raw?.results)?raw.results.slice(0,2).map(x=>({keys:Object.keys(x||{}).slice(0,10),matches:Array.isArray(x?.matches)?x.matches.slice(0,2).map(t=>({keys:Object.keys(t||{}).slice(0,12),schemaType:t?.inputSchema?.type||t?.input_schema?.type||t?.schema?.type||null})):null})):null}));
  }
  return [...out.values()];
 },fetcher)}catch(e){if(e.message.includes('401')||e.message.includes('403'))throw e;}
 // Catalog-backed integrations also expose available functions over the
 // environment API. Use their names only, then obtain the authoritative
 // schemas from a scoped MCP list of pinned tools (never execute a discovery call).
 if(!found.length&&candidateNames.length){
  const names=[...new Set(candidateNames)].slice(0,18);
  found=await scoped(ng,account,names,async rpc=>{const list=await rpc('tools/list',{}),out=new Map();collect(list,out,account);if(!out.size)console.info('Nango pinned search shapes: '+JSON.stringify((list.tools||[]).slice(0,3).map(t=>({name:t.name,keys:Object.keys(t),inputType:t.inputSchema?.type,propertyKinds:Object.values(t.inputSchema?.properties||{}).slice(0,5).map(p=>({type:p.type,keys:Object.keys(p).slice(0,8)}))}))));return [...out.values()]},fetcher).catch(()=>[]);
 }
 if(!found.length&&!/mcp/i.test(account.providerSlug||account.configKey)){
  const terms=[...new Set((goal+' '+queries.join(' ')).toLowerCase().split(/[^a-z0-9]+/).filter(x=>x.length>2))];
  const d=await ng('/integrations/'+encodeURIComponent(account.configKey)+'/functions?type=tool&limit=100');
  const catalog=(d.data||[]).filter(x=>x.enabled!==false&&safeName.test(x.name)&&!generic.test(x.name)&&!forbidden.test(x.name));
  const score=x=>terms.reduce((n,t)=>n+(x.name.toLowerCase().includes(t)?5:0)+(String(x.description||'').toLowerCase().includes(t)?1:0),0);
  const names=catalog.sort((a,b)=>score(b)-score(a)).slice(0,18).map(x=>x.name);
  console.info('Nango available catalog tools for '+account.configKey+': '+catalog.length+'; pinning '+names.length);
  if(names.length)found=await scoped(ng,account,names,async rpc=>{const list=await rpc('tools/list',{}),out=new Map();collect(list,out,account);if(!out.size)console.info('Nango pinned catalog shapes: '+JSON.stringify((list.tools||[]).slice(0,3).map(t=>({name:t.name,keys:Object.keys(t),inputType:t.inputSchema?.type,propertyKinds:Object.values(t.inputSchema?.properties||{}).slice(0,5).map(p=>({type:p.type,keys:Object.keys(p).slice(0,8)}))}))));return [...out.values()]},fetcher).catch(()=>[]);
  if(!found.length){const candidates=catalog.filter(x=>names.includes(x.name)).slice(0,12);found=(await Promise.all(candidates.map(x=>catalogAction(ng,account,x).catch(()=>null)))).filter(Boolean)}
 }
 if(!found.length)console.warn('Nango tool metadata returned no compatible schemas for '+account.configKey);
 return found;
}
export async function executeNango(ng,a,params,account,fetcher=fetch,projectResult=null){
 if(a.configKey!==account.configKey||a.provider!=='nango')throw Error('The authorized account does not match the action.');
 const payload=nangoPayload(a,params);
 if(a.transport==='catalog'){
  // Confirm tool still exists on the exact authorized integration and schema
  // hasn't changed. The catalog call endpoint accepts only this named tool.
  const list=await ng('/integrations/'+encodeURIComponent(account.configKey)+'/functions?type=tool&search='+encodeURIComponent(a.key)+'&limit=100');
  const entry=(list.data||[]).find(x=>x.name===a.key&&x.enabled!==false);
  const confirmed=entry&&await catalogAction(ng,account,entry);
  if(!confirmed||stable(confirmed.schema)!==stable(a.schema)||(!a.write&&confirmed.write))throw Error('Nango tool schema or approval classification changed. Rebuild the workflow.');
  const result=await ng('/connections/'+encodeURIComponent(account.id)+'/tools/'+encodeURIComponent(a.key)+'/calls',{method:'POST',timeout:90000,headers:{'Provider-Config-Key':account.configKey,'Nango-Dedup-Key':crypto.randomUUID()},body:JSON.stringify({input:payload})});
  assertSuccess(result);if(result===undefined||result===null)throw Error('Nango returned no tool result.');return projectResult?projectResult(result):safeResult(result);
 }
 return scoped(ng,account,a.key,async rpc=>{
  const list=await rpc('tools/list',{}),raw=(list.tools||[]).find(x=>x.name===a.sessionName),confirmed=normalize(raw||{},account);
  if(!confirmed||stable(confirmed.schema)!==stable(a.schema)||(!a.write&&confirmed.write))throw Error('Nango tool schema or approval classification changed. Rebuild the workflow.');
  const result=unwrap(await rpc('tools/call',{name:a.sessionName,arguments:payload}));assertSuccess(result);
  if(result===undefined||result===null)throw executionError('unconfirmed');
  return projectResult?projectResult(result):safeResult(result);
 },fetcher);
}
