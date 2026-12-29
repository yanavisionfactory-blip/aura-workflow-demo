// The source data path is separate from generic result cards. Only a real
// retrieved file and verified structured text may satisfy a document read.
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {executionError,assertConfirmed} from './execution-engine.mjs';
const MAX_BYTES=24*1024*1024, MAX_TEXT=250000, MAX_PAGES=180;
const bad=detail=>executionError('invalid_input',{detail});
const missing=detail=>executionError('unconfirmed',{detail});
export function signedStorageUrl(value,{providerDescriptor=false}={}){
 try{const u=new URL(value);const host=u.hostname.toLowerCase();
  // Only a provider-issued, HTTPS, presigned S3/R2 object URL is fetched.
  // Never follow redirects, accept arbitrary web links or attach credentials.
  const aws=/(?:^|\.)s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/.test(host);
  // Composio's fixed Drive download result contains a signed R2 descriptor.
  // Its regional bucket/object naming can change; only accept an official
  // HTTPS R2 endpoint from that exact provider response wrapper, never from
  // ordinary file metadata or model inputs. Validate bytes after retrieval.
  const r2=providerDescriptor&&/^(?:[a-z0-9][a-z0-9-]{0,62}\.){1,3}r2\.cloudflarestorage\.com$/.test(host)&&u.pathname.length>1;
  if(u.protocol!=='https:'||u.port||u.username||u.password||!(aws||r2))return null;
  if(!u.searchParams.get('X-Amz-Signature')&&!u.searchParams.get('Signature'))return null;
  return u.href;
 }catch{return null}
}
export async function boundedResponse(response,{max=MAX_BYTES}={}){
 if(!response.ok)throw executionError(response.status===401||response.status===403?'authorization':response.status===404?'not_found':response.status===429?'rate_limit':'transient',{status:response.status});
 if(Number(response.headers.get('content-length'))>max)throw bad('The source file is too large for this workflow. Split it into smaller files.');
 const reader=response.body?.getReader();if(!reader)throw missing('The app did not return file bytes.');const chunks=[];let size=0;
 try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>max)throw bad('The source file is too large for this workflow. Split it into smaller files.');chunks.push(Buffer.from(value))}}finally{await reader.cancel().catch(()=>{})}
 return Buffer.concat(chunks);
}
function isPdf(bytes){return Buffer.isBuffer(bytes)&&bytes.length>15&&bytes.subarray(0,5).toString()==='%PDF-'&&bytes.subarray(-2048).includes(Buffer.from('%%EOF'))}
function decodePdf(value){if(typeof value!=='string'||value.length>MAX_BYTES*1.4)return null;const v=value.replace(/^data:application\/pdf;base64,/i,'').replace(/\s/g,'');if(!/^[A-Za-z0-9+/_=-]+$/.test(v))return null;const b=Buffer.from(v,'base64');return isPdf(b)?b:null}
// Inspect only the immediate returned tool payload and recognized wrappers.
// Metadata/Drive links are deliberately not accepted as content.
function locatePdf(v,depth=0,downloadDescriptor=false){
 if(depth>9||!v)return null;if(Buffer.isBuffer(v))return isPdf(v)?{bytes:v}:null;
 if(typeof v==='string'){const b=decodePdf(v);if(b)return {bytes:b};if(v.length<=MAX_BYTES*1.4&&/^\s*[\[{]/.test(v)){try{return locatePdf(JSON.parse(v),depth+1)}catch{}}return null}
 if(typeof v!=='object')return null;
 const mime=v.mimetype||v.mime_type||v.mimeType||v.content_type, name=v.name||v.file_name||v.filename;
 if(mime==='application/pdf'||(!mime||mime==='application/octet-stream')&&(downloadDescriptor||typeof name==='string'&&/\.pdf$/i.test(name))){
  const url=signedStorageUrl(v.s3url||v.s3_url||v.download_url||v.downloadUrl,{providerDescriptor:downloadDescriptor});if(url)return {url,name:typeof name==='string'?name:null};
 }
 for(const key of ['base64','b64_string','content_base64','file_content','data','result','response','file','downloaded_file','downloaded_file_content','downloadedFile','output','content','body','structuredContent','text','files','returnValue'])if(v[key]){const x=locatePdf(v[key],depth+1,key==='downloaded_file_content');if(x)return {...x,name:x.name||(typeof name==='string'?name:null)}}
 if(Array.isArray(v))for(const x of v.slice(0,30)){const found=locatePdf(x,depth+1);if(found)return found}
 return null;
}
export async function materializeSourcePdf(result,download=fetch){
 assertConfirmed(result);const ref=locatePdf(result);if(!ref)throw missing('The app returned metadata, not the actual PDF bytes. AURA will try another authorized download route.');
 const bytes=ref.bytes||await boundedResponse(await download(ref.url,{redirect:'error',signal:AbortSignal.timeout(60000)}));
 if(bytes.length>MAX_BYTES||!isPdf(bytes))throw bad('The returned file is not a complete, readable PDF.');
 return {bytes,name:ref.name};
}
// Metadata-only diagnostics: no data values, file names, signed URL or raw
// provider errors are ever written into operational logs.
export function sourceDescriptorShape(value){
 const found=[];const allowed=new Set(['data','result','response','file','downloaded_file','downloaded_file_content','downloadedFile','output','content','body','structuredContent','text','files','returnValue','s3url','s3_url','download_url','downloadUrl','name','filename','file_name','mimetype','mime_type','mimeType','content_type','base64','b64_string','content_base64','file_content','type','url','file_id','id','size','successful','error','status','message']);
 function walk(v,p='',depth=0){if(depth>7||found.length>45||v===null||v===undefined)return;
  if(Array.isArray(v)){found.push(p+':array:'+v.length);if(v.length)walk(v[0],p+'.item',depth+1);return}
  if(typeof v==='object'){const keys=Object.keys(v);found.push(p+':object:'+keys.length+':'+keys.filter(k=>allowed.has(k)).join(','));for(const k of keys.filter(k=>allowed.has(k)))walk(v[k],p+'.'+k,depth+1);return}
  if(typeof v==='string'){if(/^(?:https?):\/\//.test(v)){try{const u=new URL(v);const host=u.hostname;const zone=host.endsWith('.r2.cloudflarestorage.com')?'r2':host.endsWith('.amazonaws.com')?'s3':host.endsWith('.googleapis.com')?'google':host.endsWith('.composio.dev')?'composio':'other';found.push(p+':url:'+zone+':signed='+!!(u.searchParams.get('X-Amz-Signature')||u.searchParams.get('Signature'))+':allowed='+!!signedStorageUrl(v,{providerDescriptor:p.includes('.downloaded_file_content.')}))}catch{};return}found.push(p+':string:'+v.length);if(/^[\s]*[\[{]/.test(v)&&v.length<500000){try{walk(JSON.parse(v),p+'.json',depth+1)}catch{}}}
 }
 walk(value,'root');return found;
}
// OCR a rendered page locally without exposing the file to another provider.
// If the binary is unavailable or produces no text, the caller can invoke
// AURA's existing model on this one page; no arbitrary commands or paths.
export async function localPageOcr(image){
 return new Promise(resolve=>{let settled=false,stdout='',child,timer;const finish=value=>{if(settled)return;settled=true;if(timer)clearTimeout(timer);resolve(value)};
  try{child=spawn('tesseract',['stdin','stdout','-l','eng','--psm','3'],{stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH||'/usr/bin:/bin',LANG:'C.UTF-8'}})}catch{return finish(null)}
  child.on('error',()=>finish(null));child.stdin.on('error',()=>{});child.stdout.on('data',b=>{stdout+=b.toString();if(stdout.length>50000){child.kill();finish(null)}});child.on('close',code=>finish(code===0&&stdout.trim()?{text:stdout.trim()}:null));timer=setTimeout(()=>{child.kill('SIGKILL');finish(null)},30000);timer.unref?.();child.stdin.end(Buffer.from(image,'base64'));
 });
}
export async function extractSourcePdf(bytes,{ocr,library,canvas}={}){
 if(!isPdf(bytes)||bytes.length>MAX_BYTES)throw bad('The returned file is not a complete, readable PDF.');
 const pdfjs=library||await import('pdfjs-dist/legacy/build/pdf.mjs');let doc;
 try{doc=await pdfjs.getDocument({data:new Uint8Array(bytes),isEvalSupported:false,useSystemFonts:true,disableFontFace:true,stopAtErrors:true}).promise}catch{throw bad('This PDF is encrypted, damaged or unreadable. Upload an unlocked readable copy.')}
 try{
  if(doc.numPages>MAX_PAGES)throw bad('The PDF exceeds the current 180-page source limit. Split it into smaller files.');
  let size=0;const pages=[];for(let n=1;n<=doc.numPages;n++){
   const p=await doc.getPage(n);let text='',method='text';
   try{const content=await p.getTextContent();text=content.items.map(i=>typeof i.str==='string'?i.str+(i.hasEOL?'\n':' '):'').join('').trim();
    if(text.replace(/\s/g,'').length<20){
     if(!ocr)throw bad('A PDF page has no searchable text. Enable OCR or use a searchable copy.');
     const make=canvas|| (await import('@napi-rs/canvas')).createCanvas;
     const original=p.getViewport({scale:1});const vp=p.getViewport({scale:Math.min(2,1600/Math.max(original.width,original.height))});
     const image=make(Math.max(1,Math.ceil(vp.width)),Math.max(1,Math.ceil(vp.height)));
     await p.render({canvasContext:image.getContext('2d'),viewport:vp,canvas:image}).promise;
     const recognized=await ocr({page:n,image:image.toBuffer('image/png').toString('base64')});
     if(typeof recognized?.text!=='string'||(!recognized.text.trim()&&recognized.blank!==true))throw missing('A scanned PDF page could not be read. AURA will retry the source extraction.');
     const recognizedText=recognized.text.trim();const originalText=text.trim();text=recognizedText?(originalText&&!recognizedText.toLowerCase().includes(originalText.toLowerCase())?originalText+'\n'+recognizedText:recognizedText):originalText;method='ocr';
    }
    size+=text.length;if(size>MAX_TEXT)throw bad('The PDF exceeds the source text limit. Split it into smaller files so no pages are silently omitted.');
    pages.push({page:n,text,method});
   }finally{p.cleanup?.()}
  }
  if(!pages.some(p=>p.text.trim()))throw bad('No readable text was found in this PDF.');
  return {pageCount:doc.numPages,characters:size,pages,coverage:{complete:true,readPages:pages.length,totalPages:doc.numPages},sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
 }finally{await doc.destroy()}
}
export function sourceTextChunks(text,max=14000){
 if(typeof text!=='string'||!text.trim())return [];const chunks=[];let pos=0;
 while(pos<text.length){let end=Math.min(pos+max,text.length);if(end<text.length){const nl=text.lastIndexOf('\n',end);if(nl>pos+max/2)end=nl+1;if(end>pos&&/[\uD800-\uDBFF]/.test(text[end-1]))end--}chunks.push(text.slice(pos,end));pos=end}return chunks;
}
export function pdfReadIntent(a,step={}){
 if(a?.nativeKind==='pdf_read')return true;
 if(!/^(?:googledrive|google_drive|google-drive)$/.test(a?.slug||''))return false;
 const title=String(step.title||'').trim(),local=title+' '+String(step.instruction||'');
 return /^(?:download|read|extract|retrieve|fetch|get|inspect|load|review|analy[sz]e|parse|summari[sz]e)\b/i.test(title)&&/\bpdf\b|\.pdf\b/i.test(local)&&! /\b(?:metadata|permissions?|file size|thumbnail)\b/i.test(title)&&! /\b(?:and|then)\s+(?:send|create|update|delete|publish|upload|share)\b/i.test(title);
}
