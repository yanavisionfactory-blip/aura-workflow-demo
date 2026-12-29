// Native Canva edit transactions. The user and workspace select an authorized
// connection; neither the client nor the model can choose an arbitrary tool.
import crypto from 'node:crypto';
const allowed=['start-editing-transaction','perform-editing-operations','commit-editing-transaction','cancel-editing-transaction'];
const normalize=s=>String(s||'').replaceAll('_','-');
const fail=()=>Error('Canva did not confirm an editable version of this design. Open the original in Canva or reconnect editing.');
const digest=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
function contentOf(result){
 if(result?.isError)throw fail();
 if(result?.structuredContent&&typeof result.structuredContent==='object')return result.structuredContent;
 for(const c of result?.content||[])if(c.type==='text'){try{const d=JSON.parse(c.text);if(d&&typeof d==='object')return d}catch{}}
 throw fail();
}
async function parseRpc(response,id){
 if(!response.ok)throw Error('Canva editing authorization or service is unavailable. Reconnect your Canva account.');
 if(id===null)return null;
 if(response.headers.get('content-type')?.includes('text/event-stream')){
  const reader=response.body?.getReader();if(!reader)throw fail();
  const decoder=new TextDecoder();let buffer='',size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>4*1024*1024)throw fail();buffer+=decoder.decode(value,{stream:true});let end;
   while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end).trim();buffer=buffer.slice(end+1);if(line.startsWith('data:')){try{const x=JSON.parse(line.slice(5));if(x.id===id){if(x.error)throw fail();return x.result}}catch(e){if(e.message===fail().message)throw e}}}
  }}finally{await reader.cancel().catch(()=>{})}
  throw fail();
 }
 const x=await response.json();if(x?.id!==id||x.error||!x.result)throw fail();return x.result;
}
export async function createCanvaEditorClient({account,apiKey,fetcher=fetch}){
 const provider=account.providerSlug;
 if(account.provider!=='nango'||!['canva-mcp','canva-connect-mcp'].includes(provider)||!account.id||!account.configKey)throw fail();
 const endpoint='https://api.nango.dev/proxy'+(provider==='canva-connect-mcp'?'/connect/v1/mcp':'/mcp');
 let next=0,session=null,version='2024-11-05';
 async function rpc(method,params,notify=false){
  const id=notify?null:++next;
  const res=await fetcher(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),headers:{Authorization:'Bearer '+apiKey,'Provider-Config-Key':account.configKey,'Connection-Id':account.id,'Content-Type':'application/json',Accept:'application/json, text/event-stream',...(session?{'Mcp-Session-Id':session,'MCP-Protocol-Version':version}:{})},body:JSON.stringify({jsonrpc:'2.0',...(notify?{}:{id}),method,params})});
  if(method==='initialize')session=res.headers.get('mcp-session-id');
  return parseRpc(res,id);
 }
 const init=await rpc('initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'AURA Studio',version:'2.0'}});
 if(!init?.protocolVersion)throw fail();version=init.protocolVersion;await rpc('notifications/initialized',{},true);
 const list=await rpc('tools/list',{}),tools=new Map();
 for(const tool of list.tools||[])if(allowed.includes(normalize(tool.name)))tools.set(normalize(tool.name),tool);
 if(allowed.some(n=>!tools.has(n)))throw Error('This Canva authorization does not offer native editing transactions. Open the design in Canva.');
 return async(name,args)=>{
  const tool=tools.get(name);if(!tool)throw fail();
  const props=tool.inputSchema?.properties||{},input={...args};
  if(name==='start-editing-transaction'&&'design_id' in input&&!Object.hasOwn(props,'design_id')&&Object.hasOwn(props,'id')){input.id=input.design_id;delete input.design_id}
  if(Object.keys(input).some(k=>!Object.hasOwn(props,k))||(tool.inputSchema?.required||[]).some(k=>!Object.hasOwn(input,k)))throw fail();
  return contentOf(await rpc('tools/call',{name:tool.name,arguments:input}));
 };
}
function fieldsFor(d){
 const pages=new Map((d.pages||[]).map(p=>[p.page_number,p]));
 return (d.richtexts||[]).filter(x=>Number.isInteger(x.page_index)&&pages.get(x.page_index)?.is_editable===true&&pages.get(x.page_index)?.is_responsive===false&&typeof x.element_id==='string'&&x.element_id.length<=200&&Array.isArray(x.regions)&&x.regions.every(r=>typeof r.text==='string')).slice(0,80).map(x=>({id:x.element_id,page:x.page_index,text:x.regions.map(r=>r.text).join('')})).filter(x=>x.text.length<=10000);
}
async function open(call,id){
 const x=await call('start-editing-transaction',{design_id:id});
 const tx=x.transaction?.transaction_id;if(x.transaction?.status!=='open'||typeof tx!=='string'||!tx)throw fail();
 return {tx,fields:fieldsFor(x)};
}
async function cancel(call,tx){await call('cancel-editing-transaction',{transaction_id:tx})}
export async function readCanvaEditable(call,id){
 const {tx,fields}=await open(call,id);
 try{if(!fields.length)throw Error('No editable text elements were returned for this design. For layout, image or responsive-page edits, open Canva.');return {fields,revision:digest(fields)}}finally{await cancel(call,tx)}
}
export function validatedTextEdits(fields,edits){
 if(!Array.isArray(edits)||edits.length!==fields.length)throw Error('Review the current design before saving.');
 const next=fields.map((f,i)=>{const x=edits[i];if(!x||x.id!==f.id||x.page!==f.page||typeof x.text!=='string'||x.text.length>10000)throw Error('The edit does not match the original Canva text elements.');return {...f,text:x.text}});
 return next;
}
export async function saveCanvaEditable(call,id,revision,edits,checkpoint=()=>{}){
 const {tx,fields}=await open(call,id);let committed=false,dispatch=false,next;
 try{
  if(revision!==digest(fields))throw Error('The original design changed since you opened it. Refresh and review again.');
  next=validatedTextEdits(fields,edits);
  const changed=next.filter((f,i)=>f.text!==fields[i].text);
  if(!changed.length){await cancel(call,tx);return {fields:next,revision:digest(next),changed:false}}
  for(const page of new Set(changed.map(f=>f.page))){
   const items=changed.filter(f=>f.page===page),d=await call('perform-editing-operations',{transaction_id:tx,page_index:page,operations:items.map(f=>({type:'replace_text',element_id:f.id,text:f.text}))});
   if(d.edit_operation_results?.length!==items.length||items.some(f=>!d.edit_operation_results.some(x=>x.status==='success'&&x.operation_info?.element_id===f.id)))throw fail();
  }
  checkpoint('dispatching');dispatch=true;
  const result=await call('commit-editing-transaction',{transaction_id:tx});
  if((result.transaction?.status??result.status)!=='committed')throw fail();
  committed=true;
 }catch(e){
  if(!dispatch){await cancel(call,tx).catch(()=>{});throw e}
  // A commit with a lost or newly shaped response may already have succeeded.
  // Reopen the same original ID for an independent readback before reporting
  // uncertainty; never send a second commit or create a copy.
  try{
   const actual=await readCanvaEditable(call,id);
   if(next.every(f=>actual.fields.some(x=>x.id===f.id&&x.page===f.page&&x.text===f.text))){checkpoint('confirmed');return {...actual,changed:true}}
  }catch{}
  checkpoint('uncertain');throw Error('Canva did not confirm the save. Open the original design to check the result before editing again.');
 }
 if(!committed)throw fail();
 try{
  const readback=await readCanvaEditable(call,id);
  if(next.some(f=>!readback.fields.some(x=>x.id===f.id&&x.page===f.page&&x.text===f.text)))throw fail();
  checkpoint('confirmed');return {...readback,changed:true};
 }catch{checkpoint('uncertain');throw Error('Canva confirmed the save but the edited text could not be read back. Check the original design before editing again.')}
}
