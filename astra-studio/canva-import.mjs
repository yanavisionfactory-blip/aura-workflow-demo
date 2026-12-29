import {PPTX_MIME,importJob,canvaResult,makePresentation,validatePresentation} from './presentation-draft.mjs';
import {executionError} from './execution-engine.mjs';
export const CANVA_IMPORT_VERSION=5;
const validId=id=>typeof id==='string'&&/^[\w-]{1,160}$/.test(id);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
// Always use the officially documented binary body. No connector schema has to
// translate base64 strings, and no model can choose the endpoint or headers.
export function nativeCanvaTransport(ng,c){
 if(c?.provider!=='nango'||c.providerSlug!=='canva'||!c.id||!c.configKey)throw executionError('connection_required');
 const headers={'Connection-Id':c.id,'Provider-Config-Key':c.configKey,'Base-Url-Override':'https://api.canva.com','Retries':'0'};
 return {
  create:async (draft,bytes)=>importJob(await ng('/proxy/rest/v1/imports',{method:'POST',timeout:90000,headers:{...headers,'Content-Type':'application/octet-stream','Nango-Proxy-Content-Type':'application/octet-stream','nango-proxy-Import-Metadata':JSON.stringify({title_base64:Buffer.from(draft.title).toString('base64'),mime_type:PPTX_MIME})},body:bytes})),
  poll:async id=>{if(!validId(id))throw executionError('unconfirmed');const job=importJob(await ng('/proxy/rest/v1/imports/'+encodeURIComponent(id),{method:'GET',timeout:30000,headers}));if(job.id!==id)throw executionError('unconfirmed');return job}
 };
}
export async function waitForCanvaImport(transport,job,checkpoint=()=>{},wait=pause,{polls=20}={}){
 if(!validId(job?.id))throw executionError('unconfirmed');
 const id=job.id;
 for(let i=0;;i++){
  // A failed terminal job is distinct from an unknown outcome. Persist it so
  // later verification may safely prepare a fresh approval, never replay.
  await checkpoint(job);
  if(job.status==='success'||job.status==='failed')return job;
  if(job.status!=='in_progress'||i>=polls)throw executionError('transient',{detail:'Canva is still importing your slide. AURA will check the same import job.'});
  await wait(2500);job=await transport.poll(id);
  if(job.id!==id)throw executionError('unconfirmed');
 }
}
export async function importApprovedCanva({transport,action,draft,checkpoint,wait=pause}){
 const p=validatePresentation(action,draft),bytes=makePresentation(action,p);
 const job=await waitForCanvaImport(transport,await transport.create(p,bytes),checkpoint,wait);
 if(job.status==='failed')throw executionError('invalid_input',{detail:'Canva explicitly rejected the import. AURA is checking that no design was created.'});
 return {job,imported:canvaResult(job,p)};
}
