// Descriptor-bound adapter for Canva's provider MCP read/edit transaction tools.
// Interpret only explicitly returned locator IDs and text; never invent elements.
const isObj=x=>x&&typeof x==='object'&&!Array.isArray(x);
function unpack(value){
 let x=value;
 for(let i=0;i<7;i++){
  if(typeof x==='string'){try{x=JSON.parse(x);continue}catch{break}}
  if(!isObj(x))break;
  if(x.isError||x.successful===false||x.success===false||x.error)throw Error('Canva did not confirm the editing request.');
  if(x.transaction_id||x.transaction||x.design_content||x.designContent||x.status||x.edit_operation_results)return x;
  if(x.structuredContent){x=x.structuredContent;continue}
  if(Array.isArray(x.content)){const c=x.content.find(y=>y.type==='text');if(c){x=c.text;continue}}
  if(x.data!==undefined){x=x.data;continue}
  if(x.result!==undefined){x=x.result;continue}
  break;
 }
 return x;
}
const fail=()=>Error('Canva did not return a verified editable page. Open the original design in Canva.');
function structure(value,depth=0){
 if(depth>9)return typeof value;
 if(Array.isArray(value))return [...new Map(value.slice(0,12).map(y=>{const shape=structure(y,depth+1);return [JSON.stringify(shape),shape]})).values()].slice(0,4);
 if(isObj(value))return Object.fromEntries(Object.keys(value).filter(k=>/^[a-zA-Z_][a-zA-Z0-9_]{0,60}$/.test(k)).slice(0,30).map(k=>[k,structure(value[k],depth+1)]));
 return typeof value;
}
function textFor(x){
 // Live Canva MCP response uses textContents[].textRegions[].characters.
 // Only expose a single editable text content per native element, not locked
 // shapes or concatenated independent text targets.
 if(x.isLocked===true||x.is_locked===true)return null;
 if(Array.isArray(x.textContents)&&x.textContents.length===1){
  const regions=x.textContents[0]?.textRegions;
  if(Array.isArray(regions)&&regions.length&&regions.every(r=>typeof r.characters==='string'))return regions.map(r=>r.characters).join('');
 }
 if(typeof x.text==='string')return x.text;
 for(const value of [x.text?.text,x.text?.content,x.richtext?.text,x.richText?.text,x.content?.text,x.plainText,x.plain_text])if(typeof value==='string')return value;
 for(const a of [x.regions,x.text?.regions,x.richtext?.regions,x.richText?.regions,x.textRegions,x.text?.runs,x.content?.regions,x.content?.runs,x.runs])if(Array.isArray(a)&&a.length&&a.every(y=>typeof y.text==='string'))return a.map(y=>y.text).join('');
 return null;
}
function nativeRead(x){
 const tx=x.transaction?.transaction_id??x.transaction_id??x.transactionId;
 if(typeof tx!=='string'||!tx)throw fail();
 const raw=x.design_content??x.designContent;
 const pages=Array.isArray(raw)?raw:raw?.pages??raw?.document?.pages??x.pages;
 if(!Array.isArray(pages))throw fail();
 const out={transaction:{transaction_id:tx,status:'open'},pages:[],richtexts:[]};
 for(const [index,p] of pages.entries()){
  // Composio returns the complete ordered pages array without numeric fields.
  // Use that actual array position, not an invented locator.
  const page=p.page_index??p.pageIndex??p.page_number??p.pageNumber??p.index??index+1;
  const editable=p.isEditable??p.is_editable;
  if(!Number.isInteger(page)||page<1||editable!==true||p.type==='responsive'||p.is_responsive===true)continue;
  out.pages.push({page_number:page,is_editable:true,is_responsive:false});
  function walk(v,d=0){
   if(d>8||!isObj(v)&&!Array.isArray(v))return;
   if(Array.isArray(v)){for(const c of v)walk(c,d+1);return}
   const id=v.locator_id??v.locatorId;const text=textFor(v);
   if(typeof id==='string'&&id&&text!==null){if(!out.richtexts.some(z=>z.element_id===id&&z.page_index===page))out.richtexts.push({element_id:id,page_index:page,regions:[{text}]});return}
   for(const [k,c] of Object.entries(v))if(['elements','children','richtexts','richTexts','content','document','items','layers','textElements','groups','group'].includes(k))walk(c,d+1);
  }
  walk(p);
 }
 return out;
}
export function composioCanvaEditorClient(invoke){
 return async(name,args)=>{
  if(name==='start-editing-transaction'){
   const raw=unpack(await invoke('CANVA_MCP_READ_DESIGN',{design_id:args.design_id,open_transaction:true,user_intent:'Read the existing design for an editable preview.'}));
   try{const d=nativeRead(raw);if(!d.richtexts.length)throw fail();return d}catch(e){
    // Log fields/types only for diagnosing a version change, not content or IDs.
    console.info('canva_composio_read_shape',JSON.stringify(structure(raw)));
    const tx=raw?.transaction?.transaction_id??raw?.transaction_id??raw?.transactionId;if(typeof tx==='string'&&tx)await invoke('CANVA_MCP_EDIT_DESIGN',{transaction_id:tx,finalize:'cancel',user_intent:'Discard unused editing session.'}).catch(()=>{});
    throw e;
   }
  }
  if(name==='cancel-editing-transaction'){await invoke('CANVA_MCP_EDIT_DESIGN',{transaction_id:args.transaction_id,finalize:'cancel',user_intent:'Discard the editing draft.'});return {}}
  if(name==='perform-editing-operations'){
   const ops=args.operations.map(o=>{if(o.type!=='replace_text')throw fail();return {type:'replace_text',locator_id:o.element_id,text:o.text}});
   const x=unpack(await invoke('CANVA_MCP_EDIT_DESIGN',{transaction_id:args.transaction_id,page_index:args.page_index,finalize:'keep_open',operations:ops,user_intent:'Apply the reviewed text revisions to the original design.'}));
   // Do not infer successful application from HTTP alone. Require explicit
   // per-operation confirmation, or compare exact draft text on the returned page.
   const confirmations=x.edit_operation_results??x.editOperationResults??x.operation_results??x.operationResults;
   const explicit=Array.isArray(confirmations)&&confirmations.length===ops.length&&confirmations.every(v=>String(v.status).toLowerCase()==='success'||v.success===true);
   let exact=false;
   // The live wrapper returns the updated transaction page as document.page,
   // not the native MCP operation status vocabulary. Compare the actual
   // returned text at each original locator; don't assume a success status.
   const doc=x.document,page=doc?.page,pageIndex=doc?.page_index??x.page_index;
   if(page&&pageIndex===args.page_index){
    try{const check=nativeRead({transaction_id:args.transaction_id,design_content:{pages:[{...page,page_index:pageIndex}]}});exact=ops.every(o=>check.richtexts.some(t=>t.element_id===o.locator_id&&t.page_index===pageIndex&&t.regions.map(r=>r.text).join('')===o.text))}catch{}
   }
   if(explicit||exact)return {edit_operation_results:args.operations.map(o=>({status:'success',operation_info:{element_id:o.element_id}}))};
   console.info('canva_composio_edit_shape',JSON.stringify(structure(x)));throw fail();
  }
  if(name==='commit-editing-transaction'){
   const x=unpack(await invoke('CANVA_MCP_EDIT_DESIGN',{transaction_id:args.transaction_id,finalize:'commit',user_intent:'Save the exact reviewed changes to the original Canva design.'}));
   const status=x.transaction?.status??x.status??x.transaction_status;
   if(!['committed','saved'].includes(status)){console.info('canva_composio_commit_shape',JSON.stringify(structure(x)));throw fail()}
   return {transaction:{status:'committed'}};
  }
  throw fail();
 }
}
