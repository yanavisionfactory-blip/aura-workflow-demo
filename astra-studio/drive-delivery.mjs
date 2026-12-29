import crypto from 'node:crypto';
import {executionError,assertConfirmed} from './execution-engine.mjs';
const fail=detail=>executionError('unconfirmed',{detail});
export function drivePdfRequested(prompt=''){
 const p=String(prompt);
 if(/\bpdf\b/i.test(p)&&/\b(?:save|upload|store|put|place)\b[^.!?\n]{0,180}\b(?:google\s+drive|my\s+drive|drive\s+folder)\b/i.test(p))return true;
 return /\b(?:save|upload|store|put|deliver|place|deposit)\b[^.!?\n]{0,260}\b(?:pdf|presentation)\b[^.!?\n]{0,220}\b(?:google\s+drive|my\s+drive|drive\s+folder)\b/i.test(p)||/\b(?:save|upload|store|put)\b[^.!?\n]{0,160}\b(?:google\s+drive|my\s+drive)\b[^.!?\n]{0,160}\b(?:pdf)\b/i.test(p);
}
export function completeDeliveryPlan(steps,registry,prompt){
 if(!drivePdfRequested(prompt))return steps;
 const entries=Object.values(registry),save=entries.find(a=>a.nativeKind==='drive_pdf_save');
 if(!save)return steps;
 // No source document is a substitute for a requested PDF delivery.
 const result=steps.filter(s=>{const a=registry[s.op];if(a?.nativeKind==='docs_create'&&!/\b(?:create|write|draft|generate|prepare)\b[^.!?\n]{0,70}\b(?:Google Docs|Google Doc|doc(?:ument)?)\b/i.test(prompt))return false;return !(a?.nativeKind==='drive_pdf_save'||a?.write&&/googledrive|google_drive/.test(a.slug||'')&&/upload|save|create.file/i.test([a.key,a.title,s.title].join(' '))&&/pdf/i.test(s.title+' '+s.instruction))});
 const creates=result.filter(s=>registry[s.op]?.reviewKind==='presentation');
 const created=creates.length===1?registry[creates[0].op]:null;
 const dedicated=created&&entries.find(a=>a.nativeKind==='canva_pdf_export'&&a.provider===created.provider&&a.configKey===created.configKey);
 if(dedicated){
  // The creation route already verifies the exact saved design and enters artifact review.
  // It must export that very same account-bound design, without duplicate MCP action steps.
  for(let i=result.length-1;i>result.indexOf(creates[0]);i--){
   const x=result[i],a=registry[x.op],label=x.title+' '+x.instruction;
   if(/^canva(?:_mcp)?$/.test(a?.slug||'')&&(/export/i.test([a.key,a.title,x.title].join(' '))||/^(?:show|preview|verify|confirm|check|retrieve|get|find)\b/i.test(x.title||'')&&/\b(?:saved|editable|design|slide|presentation|PDF)\b/i.test(label)))result.splice(i,1);
  }
  result.push({op:dedicated.op,title:'Export the reviewed presentation as PDF',instruction:'Download the complete PDF from the original verified Canva design.'});
 }else{
  const exportIndex=result.findLastIndex(s=>{const a=registry[s.op];return a?.slug==='canva'&&/export/i.test([a.key,a.title,s.title].join(' '))&&/pdf/i.test(s.title+' '+s.instruction+' '+prompt)});
  if(exportIndex<0){const a=entries.find(a=>a.slug==='canva'&&/export/i.test(a.key+' '+a.title));if(a&&creates.length===1)result.push({op:a.op,title:'Export the reviewed presentation as PDF',instruction:'Download the complete PDF from the original verified Canva design.'});}
 }
 result.push({op:save.op,title:'Save the verified PDF to Google Drive',instruction:'Upload the actual PDF bytes to the requested Drive folder. Verify the saved file independently.'});
 return result;
}
export function validDelivery(p){
 if(!p||typeof p.name!=='string'||!/^[-a-zA-Z0-9 ._]{1,100}\.pdf$/i.test(p.name)||!/^root$|^[\w-]{10,200}$/.test(p.folderId||''))throw executionError('invalid_input',{detail:'Choose a valid PDF file name and Google Drive destination.'});
 return {name:p.name,folderId:p.folderId};
}
export async function saveDrivePdf({file,destination,stage,create,read,findExisting,checkpoint,state={}}){
 const p=validDelivery(destination),digest=crypto.createHash('sha256').update(file.bytes).digest('hex');
 if(digest!==file.id||file.bytes.length!==file.size)throw fail('The original PDF bytes could not be verified.');
 if(state.fileId||state.dispatched&&state.reservedId){
  if(!state.fileId)state.fileId=state.reservedId;
  if(state.digest!==digest||state.name!==p.name||state.folderId!==p.folderId)throw fail('The previous delivery must be verified before changing it.');
 }else{
  if(findExisting){
   const existing=await findExisting(p);
   if(existing?.length===1&&/^[\w-]{10,200}$/.test(existing[0])){
    const candidate=await read(existing[0]);
    if(Buffer.isBuffer(candidate)&&crypto.createHash('sha256').update(candidate).digest('hex')===digest){Object.assign(state,{fileId:existing[0],digest,name:p.name,folderId:p.folderId,verified:true});checkpoint(state);return {kind:'drive_pdf',name:p.name,size:file.size,link:'https://drive.google.com/file/d/'+state.fileId+'/view',verifiedAt:new Date().toISOString(),folderId:p.folderId}}
   }
   if(existing?.length>0)throw fail('A PDF with that name already exists in this destination. Choose a different filename if it is not the same file.');
  }
  if(state.dispatched)throw fail('The previous upload may have completed. No duplicate will be created.');
  const staged=await stage(file,p);
  Object.assign(state,{digest,name:p.name,folderId:p.folderId,dispatched:true});checkpoint(state);
  const raw=assertConfirmed(await create(staged,p));const id=raw?.id||raw?.data?.id||raw?.file?.id||raw?.response_data?.id||raw?.data?.file?.id;
  if(!/^[\w-]{10,200}$/.test(id||''))throw fail('Drive did not return a saved file identifier.');
  state.fileId=id;checkpoint(state);
 }
 const stored=await read(state.fileId);
 if(!Buffer.isBuffer(stored)||crypto.createHash('sha256').update(stored).digest('hex')!==digest)throw fail('Drive did not return the same PDF bytes.');
 state.verified=true;checkpoint(state);
 return {kind:'drive_pdf',name:p.name,size:file.size,link:'https://drive.google.com/file/d/'+state.fileId+'/view',verifiedAt:new Date().toISOString(),folderId:p.folderId};
}
