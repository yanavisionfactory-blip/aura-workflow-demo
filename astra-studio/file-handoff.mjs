// Verified, workspace-local binary handoff. Neither a model claim nor an
// export job ID is a file. Only confirmed provider downloads can enter MIME.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {executionError,assertConfirmed} from './execution-engine.mjs';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const MAX=5*1024*1024;
const fail=(detail)=>executionError('invalid_input',{detail});
export function attachmentRequested(v=''){
 const text=String(v).replace(/\b(?:no attachments?|without (?:an? )?attachments?|do not attach|don't attach)\b/gi,'');
 return /\b(?:attach(?:ed|ments?|ing)?|enclos(?:e|ed|ure))\b/i.test(text);
}
const gmailSlug=a=>/^(?:gmail|google[-_]mail)$/i.test(a?.slug||'')||/^gmail$/i.test(a?.tool||'');
export function explicitDraftOnly(goal=''){
 // "Do not send until I approve" is a request for an approval gate, not
 // a prohibition on delivery after the user explicitly approves it.
 const text=String(goal).replace(/\b(?:do not|don't|never)\s+send\b[^.!?\n]{0,130}\b(?:until|unless|without)\b[^.!?\n]{0,80}\b(?:approv\w*|confirm\w*|review|permission)\b/gi,'');
 return /\b(?:do not send|don't send|never send|draft only|without sending|no email (?:should|will) be sent)\b/i.test(text);
}
export function emailReviewIntent(a,step={}){
 if(!a?.write||!gmailSlug(a))return false;
 return /^\s*(?:preview|prepare|review|compose|draft)\b[^.!?]{0,100}\b(?:email|message)\b/i.test(step.title||'');
}
export function emailSend(a,step={},goal=''){
 if(!a?.write)return false;
 if(a.type==='email')return true;
 if(!/gmail|outlook|email|mailgun|sendgrid/i.test(a.slug||a.tool||''))return false;
 const words=v=>String(v||'').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]/g,' ');
 if(/\b(?:send|dispatch)\b/i.test(words([a.key,a.title,step.title].join(' '))))return true;
 // A review step is still a delivery stage, even if the planner picked a raw
 // draft operation. It never sends automatically; approval is mandatory.
 return emailReviewIntent(a,step)&&!explicitDraftOnly(goal);
}
export function pdfExport(a,step,prompt){
 return a?.slug==='canva'&&/export/i.test([a.key,a.title,step.title].join(' '))&&/\bpdf\b/i.test([step.title,step.instruction,prompt].join(' '));
}
function pdfBytes(b){if(!Buffer.isBuffer(b)||b.length<12||b.length>MAX||b.subarray(0,5).toString()!=='%PDF-'||!b.subarray(-1024).includes(Buffer.from('%%EOF')))throw fail('The exported file is not a complete PDF within the 5 MB attachment limit.');return b}
const nameOf=s=>(String(s||'Presentation').replace(/[^a-z0-9 ._-]/gi,'_').replace(/\.pdf$/i,'').slice(0,90).trim()||'Presentation')+'.pdf';
function filePath(root,owner,id){
 if(!/^(?:u-[a-f0-9]{64}|[a-f0-9-]{36})$/.test(owner)||!/^[a-f0-9]{64}$/.test(id))throw fail('The file could not be verified for this workspace.');
 return path.join(root,'workflow-files',owner,id+'.pdf');
}
export function storePdf(root,owner,bytes,title){
 pdfBytes(bytes);const id=sha(bytes),file=filePath(root,owner,id);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 const temp=file+'.'+crypto.randomUUID();fs.writeFileSync(temp,bytes,{mode:0o600});fs.renameSync(temp,file);
 return {id,name:nameOf(title),mime:'application/pdf',size:bytes.length};
}
export function loadPdf(root,owner,ref){
 if(!ref||ref.mime!=='application/pdf'||!/^[-a-zA-Z0-9 ._]{1,100}\.pdf$/.test(ref.name))throw fail('The PDF attachment could not be verified.');
 let bytes;try{bytes=fs.readFileSync(filePath(root,owner,ref.id))}catch{throw fail('The PDF file is missing. Export it again before sending.')}
 pdfBytes(bytes);if(bytes.length!==ref.size||sha(bytes)!==ref.id)throw fail('The PDF file changed. Export it again before sending.');
 return {...ref,bytes};
}
function jobFrom(result){
 assertConfirmed(result);
 for(const x of [result?.job,result?.data?.job,result?.data?.data?.job,result?.result?.job,result])if(x&&/^[\w-]{1,160}$/.test(x.id||'')&&['in_progress','success','failed'].includes(x.status))return x;
 throw executionError('unconfirmed',{detail:'Canva did not confirm the export job.'});
}
export async function exportCanvaPdf({call,download=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms)),designId,state={},checkpoint=()=>{}}){
 if(!/^[\w-]{1,160}$/.test(designId))throw fail('The exact Canva design could not be verified.');
 if(state.designId&&state.designId!==designId)throw fail('The Canva design changed. Review the export again.');
 state.designId=designId;
 let job;
 if(state.jobId)job=jobFrom(await call('GET','/rest/v1/exports/'+encodeURIComponent(state.jobId)));
 else{job=jobFrom(await call('POST','/rest/v1/exports',{design_id:designId,format:{type:'pdf',export_quality:'regular'}}));state.jobId=job.id;checkpoint()}
 if(job.id!==state.jobId)throw executionError('unconfirmed');
 for(let i=0;job.status==='in_progress'&&i<16;i++){await wait(2000);job=jobFrom(await call('GET','/rest/v1/exports/'+encodeURIComponent(state.jobId)));if(job.id!==state.jobId)throw executionError('unconfirmed')}
 if(job.status==='in_progress')throw executionError('transient',{detail:'Canva is still preparing the PDF. AURA will check the same export again.'});
 if(job.status!=='success')throw fail('Canva could not export this design as a PDF. Check export permissions and resume.');
 if(!Array.isArray(job.urls)||job.urls.length!==1)throw fail('Canva did not return a single downloadable PDF.');
 let u;try{u=new URL(job.urls[0])}catch{throw fail('Canva did not return a valid download URL.')}
 if(u.origin!=='https://export-download.canva.com'||u.username||u.password)throw fail('The PDF download address could not be verified.');
 const res=await download(u.href,{redirect:'error',signal:AbortSignal.timeout(45000)});
 if(!res.ok)throw executionError(res.status===429?'rate_limit':'transient',{detail:'The generated PDF could not be downloaded. AURA will retry the export download.'});
 if(Number(res.headers.get('content-length'))>MAX)throw fail('The PDF exceeds the 5 MB attachment limit.');
 const reader=res.body?.getReader();if(!reader)throw fail('Canva returned no PDF file.');
 const chunks=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>MAX)throw fail('The PDF exceeds the 5 MB attachment limit.');chunks.push(Buffer.from(value))}}finally{await reader.cancel().catch(()=>{})}
 return pdfBytes(Buffer.concat(chunks));
}
const b64=b=>Buffer.from(b).toString('base64').match(/.{1,76}/g)?.join('\r\n')||'';
export function gmailMime(p,files=[]){
 if(!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(p.to||'')||!p.subject?.trim()||/[\r\n]/.test(p.subject)||!p.body?.trim())throw fail('Enter a valid recipient, subject and email body.');
 if(attachmentRequested(p.body)&&!files.length)throw fail('This email mentions an attachment, but no verified file is available.');
 const boundary='aura_'+crypto.randomBytes(18).toString('hex');
 const lines=['To: '+p.to,'Subject: =?UTF-8?B?'+Buffer.from(p.subject).toString('base64')+'?=','MIME-Version: 1.0'];
 if(files.length){lines.push('Content-Type: multipart/mixed; boundary="'+boundary+'"','','--'+boundary)}
 lines.push('Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',b64(p.body));
 for(const file of files){pdfBytes(file.bytes);if(sha(file.bytes)!==file.id||file.bytes.length!==file.size||!/^[-a-zA-Z0-9 ._]{1,100}\.pdf$/.test(file.name))throw fail('The attachment does not match the reviewed file.');lines.push('--'+boundary,'Content-Type: application/pdf; name="'+file.name+'"','Content-Disposition: attachment; filename="'+file.name+'"','Content-Transfer-Encoding: base64','',b64(file.bytes))}
 if(files.length)lines.push('--'+boundary+'--');
 return Buffer.from(lines.join('\r\n')+'\r\n').toString('base64url');
}
export function confirmedMessage(result){
 assertConfirmed(result);
 const x=[result?.data?.data,result?.data,result?.result,result].find(v=>typeof v?.id==='string'&&/^[\w-]{1,200}$/.test(v.id));
 if(!x)throw executionError('unconfirmed');return x.id;
}

// Read back only the message that Gmail just acknowledged (never the inbox).
// Match the exact attachment's bytes, not merely the filename or text body.
export async function verifyGmailFiles({messageId,files,call}){
 if(!/^[\w-]{1,200}$/.test(messageId))throw executionError('unconfirmed');
 const message=await call('/gmail/v1/users/me/messages/'+encodeURIComponent(messageId)+'?format=full');
 assertConfirmed(message);
 const parts=[];function walk(p){if(!p)return;if(p.filename&&p.body)parts.push(p);for(const child of p.parts||[])walk(child)}
 walk(message.payload??message.data?.payload);
 for(const file of files){
  const matches=parts.filter(p=>p.filename===file.name&&p.mimeType==='application/pdf'&&p.body.size===file.size);
  if(matches.length!==1)return false;
  const part=matches[0];let encoded=part.body.data;
  if(part.body.attachmentId){const result=assertConfirmed(await call('/gmail/v1/users/me/messages/'+encodeURIComponent(messageId)+'/attachments/'+encodeURIComponent(part.body.attachmentId)));encoded=typeof result.data==='string'?result.data:result.data?.data}
  if(typeof encoded!=='string'||sha(Buffer.from(encoded,'base64url'))!==file.id)return false;
 }
 return files.length>0;
}
