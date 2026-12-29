// Only show provider-delivered image bytes for a verified design. No synthetic preview.
const MAX=4*1024*1024;
const domains=new Set(['document-export.canva.com','design-manipulation-download.canva.com','export-download.canva.com','media-public.canva.com']);
const imageTypes=new Set(['image/png','image/jpeg','image/webp']);
async function downloadImage(url,download){
 const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||u.port||!domains.has(u.hostname))throw Error('Invalid preview URL');
 const res=await download(u.href,{redirect:'error',signal:AbortSignal.timeout(15000)});
 const type=res.headers.get('content-type')?.split(';')[0]?.trim();
 if(!res.ok||!imageTypes.has(type)||Number(res.headers.get('content-length'))>MAX)throw Error('Invalid preview image');
 const reader=res.body?.getReader();if(!reader)throw Error('Missing preview bytes');
 const chunks=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>MAX)throw Error('Preview exceeds size limit');chunks.push(Buffer.from(value))}}finally{await reader.cancel().catch(()=>{})}
 const bytes=Buffer.concat(chunks);
 if(!(type==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||type==='image/jpeg'&&bytes[0]===255&&bytes[1]===216||type==='image/webp'&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'))throw Error('Invalid image format');
 return {bytes,type};
}
function jobFrom(data){
 for(const j of [data?.job,data?.data?.job,data?.data?.data?.job,data?.result?.job,data])if(/^[\w-]{1,160}$/.test(j?.id||'')&&['in_progress','success','failed'].includes(j.status))return j;
 throw Error('Canva did not confirm export');
}
export async function canvaPreview({designId,thumbnail,page=1,fresh=false,call,download=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms))}){
 if(!/^[\w-]{1,160}$/.test(designId))throw Error('Invalid design');
 if(!Number.isInteger(page)||page<1||page>200)throw Error('Invalid page');
 if(!fresh&&page===1&&thumbnail)try{return {...await downloadImage(thumbnail,download),source:'thumbnail'}}catch{}
 // The original design is unchanged. Export the requested actual page.
 try{let job=jobFrom(await call('POST','/rest/v1/exports',{design_id:designId,format:{type:'png',pages:[page]}}));const id=job.id;
 for(let i=0;job.status==='in_progress'&&i<15;i++){
  await wait(1500);job=jobFrom(await call('GET','/rest/v1/exports/'+encodeURIComponent(id)));
  if(job.id!==id)throw Error('Export job mismatch');
 }
 if(job.status!=='success'||!Array.isArray(job.urls)||job.urls.length!==1||new URL(job.urls[0]).origin!=='https://export-download.canva.com')throw Error('Canva did not return the requested export');
 return {...await downloadImage(job.urls[0],download),source:'png_export'};
 }catch(e){if(page===1&&thumbnail)return {...await downloadImage(thumbnail,download),source:'thumbnail'};throw e}
}
