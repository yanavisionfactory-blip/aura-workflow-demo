import {emailSend,attachmentRequested,pdfExport} from './file-handoff.mjs';
import {reviewContract,reviewPayload,reviewedResult} from './review-contract.mjs';
import {needsDraftRepair,attachmentGoal} from './workflow-intent.mjs';
// Execution data belongs to the server-side workflow context, never to the
// default result card or the browser response. Keep exact pending approvals
// separately: the user must still see precisely what they are authorizing.
const text=(x,max=20000)=>typeof x==='string'?x.slice(0,max):'';
export function privateSummaryRequested(prompt=''){
 return /\b(?:privacy[- ]friendly|privacy[- ]preserving|anonymi[sz]ed|redact(?:ed|ion)?|no sensitive (?:details|data)|no private (?:details|data)|(?:without|never|do not|don't|avoid)\s+(?:show(?:ing)?|expos(?:e|ing)|reveal(?:ing)?|display(?:ing)?|disclos(?:e|ing)|includ(?:e|ing))[^.!?]{0,150}(?:account\s*(?:ids?|details)|identif(?:iers?|ying)|private|personal|sensitive|names?|profile details|e-?mails?|ids?))\b/i.test(prompt);
}
function readinessGoal(prompt=''){
 return /\b(?:readiness|connection\s+(?:check|test)|verify\s+(?:read-only\s+)?(?:connection|access)|connection\s+status)\b/i.test(prompt);
}
const external=s=>!!(s.write||s.slug||s.provider||s.output?.provider||s.type==='dynamic');
function privateValues(steps){
 const values=new Set();
 const sensitive=k=>/^(?:id|ids|name|names|username|usernames|login|email|emails|phone|telephone|address|addresses|url|uri|link|website|cursor|cursors|receipt|profileimage|avatar|before|after)$/.test(k)||/(?:account|user|customer|contact|business|person|first|last|full|display|profile|page|board|pin|campaign|ad|thread|message|record|file|workspace|organization|organisation|company)(?:id|ids|name|email|phone|url|uri|image|address)$/.test(k)||/(?:token|secret|password|credential|apikey|authorization|cookie|sessionid)$/.test(k);
 function scan(o,depth=0,flag=false){
  if(depth>8||values.size>=400||o==null)return;
  if(typeof o==='string'||typeof o==='number'){const v=String(o).trim();if(flag&&v.length>=2&&v.length<=500)values.add(v);return}
  if(Array.isArray(o)){for(const v of o.slice(0,100))scan(v,depth+1,flag);return}
  if(typeof o==='object')for(const [k,v] of Object.entries(o).slice(0,120))scan(v,depth+1,flag||sensitive(k.toLowerCase().replace(/[^a-z0-9]/g,'')));
 }
 for(const s of steps)if(external(s))scan(s.output?.data??null);
 return [...values].sort((a,b)=>b.length-a.length);
}
function redact(s,values){
 let result=text(s);
 for(const value of values){const safe=value.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&');result=result.replace(new RegExp('(?<![a-zA-Z0-9])'+safe+'(?![a-zA-Z0-9])','gi'),'[hidden]')}
 return result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[hidden]').replace(/https?:\/\/[^\s<>"']+/gi,'[hidden]').replace(/\b(?:act_\d+|ca_[a-z0-9_-]{8,}|[0-9]{10,})\b/gi,'[hidden]');
}
function receipt(s){
 const actual=s.output?.verified===true;
 if(s.status==='skipped')return {summary:'Skipped. No external action was performed.'};
 if(s.status!=='completed')return null;
 return {summary:actual?(s.write?'The approved external action was confirmed.':'Authenticated request completed successfully.'):s.write?'Action completed; a verified provider receipt was not recorded.':'Step completed; a verified provider receipt was not recorded.',verified:actual,privateResult:true};
}
function readiness(steps){
 const reads=steps.filter(external);
 if(!reads.length)return 'No authenticated external requests were performed.';
 return reads.map(s=>text(s.tool||'Connected app',120)+': '+(s.status==='completed'&&s.output?.verified===true?'authenticated '+(s.write?'action':'read')+' confirmed.':s.status==='skipped'?'skipped; no action performed.':s.status==='completed'?'completed, but no provider receipt was verified.':'not completed.')).join('\n');
}
export function publicRun(run){
 const steps=Array.isArray(run.steps)?run.steps:[];
 const privacy=privateSummaryRequested(run.prompt);
 const values=privacy?privateValues(steps):[];
 const statusOnly=privacy&&readinessGoal(run.prompt);
 return {...run,...(privacy&&Array.isArray(run.log)?{log:run.log.map(x=>({...x,detail:redact(x.detail,values)}))}:{}),privateSummary:privacy,steps:steps.map(s=>{
  // Never send raw data, receipt IDs, model-added fields or previous action
  // parameters after completion. Keep pending previews editable and exact.
  const {output,preview,inputDraft,suppliedParameters,readCheckpoint,writeIntent,reviewSource,recoveryState,contractRefreshAttempted,formatRepairAttempted,legacyRecoveryMigrated,fileExportState,attachmentFiles,attachmentRepairRequested,documentSearch,documentOptions,previousDraft,...rest}=s;
  const pendingPreview=!run.live||s.status==='approval'||s.status==='executing';
  const spec=run.registry?.[s.op];
  const repair=needsDraftRepair(run,s,spec);
  const fallbackFields={email:['to','subject','body'],message:['channel','text'],event:['summary','start','end','description'],table:['spreadsheetId','range','rows']};
  const action=spec||{...s,title:s.title,fields:s.op==='gmail.label_create'?['name']:fallbackFields[s.type]};
  const contract=reviewContract(action,s);
  const hidden=contract?.hidden||[];
  const reviewPreview=reviewPayload(preview,hidden);
  const clean=privacy?(v=>redact(v,values)):text;
  const download=(f,i)=>({name:f.name,mime:f.mime,size:f.size,download:'/api/runs/'+encodeURIComponent(run.id)+'/files/'+encodeURIComponent(s.id)+'/'+i});
  const displayed= { ...rest,...(pendingPreview&&attachmentFiles?.length?{attachments:attachmentFiles.map(download)}:{}),...(s.status==='waiting'&&recoveryState?{recovery:{attempt:recoveryState.attempts,retryAt:recoveryState.retryAt}}:{}),...(privacy&&rest.error?{error:redact(rest.error,values)}:{}),preview:pendingPreview&&!repair&&preview?reviewPreview:null,...(repair?{preparingReview:true}:{}),...(contract&&(s.status==='approval'||s.status==='executing'||s.status==='blocked'&&inputDraft||!run.live&&s.write)?{review:contract}:{}),...(hidden.length?{reviewHidden:hidden}:{}),...(pendingPreview&&reviewSource?{reviewSource:{title:clean(reviewSource.title),note:clean(reviewSource.note),excerpt:clean(reviewSource.excerpt)}}:{}),...(s.status==='blocked'&&inputDraft?{inputDraft:reviewPayload(inputDraft,hidden)}:{}),output:null};
  if(!output)return displayed;
  if(run.live&&external(s)){
   displayed.output=receipt(s);
   if(!privacy&&run.live&&run.status==='completed'&&s.status==='completed'&&pdfExport(spec,s,run.prompt)&&output.artifact?.kind!=='pdf'){displayed.output.recoverPdf=true;displayed.output.summary='The previous export did not record a verified PDF. Recover the original presentation file without resending any email.'}
   if(!privacy&&output.verified===true&&(output.artifact?.kind==='document_link'||spec?.slug==='googledocs')){
    const doc=output.artifact?.kind==='document_link'?output.artifact.link:null;
    const id=output.data?.documentId||output.data?.document_id||output.data?.data?.documentId||output.data?.result?.documentId;
    const link=doc||((typeof id==='string'&&/^[a-zA-Z0-9_-]{10,200}$/.test(id))?'https://docs.google.com/document/d/'+id+'/edit':null);
    if(typeof link==='string'&&/^https:\/\/docs\.google\.com\/document\/d\/[a-zA-Z0-9_-]+\//.test(link))displayed.output.artifact={kind:'document_link',link};
   }
   if(!privacy&&output.verified===true&&output.artifact?.kind==='canva_link'){displayed.output.artifact={kind:'canva_link',link:output.artifact.link};displayed.output.summary='Existing presentation link verified.'}
   if(!privacy&&output.verified===true&&output.artifact?.kind==='pdf'){const {name,mime,size}=output.artifact.file;displayed.output.artifact={kind:'pdf',file:download({name,mime,size},0)};displayed.output.summary=output.recoveredAfterCompletion?'Original PDF recovered. No email was resent.':'PDF downloaded and verified.'}
   if(!privacy&&s.status==='completed'&&emailSend(spec||s,s)&&attachmentGoal(run,s)&&!output.attachments?.length)displayed.output.summary='The original email action was confirmed, but no verified attachment was recorded.';
   if(!privacy&&output.verified===true&&output.attachments?.length){displayed.output.attachments=output.attachments.map(download);displayed.output.summary=output.attachmentConfirmed===true?'Gmail confirmed the message and the exact PDF attachment.':'Gmail accepted the message with the reviewed PDF; attachment readback was unavailable.'}
   // If the final operation itself fulfills a normal read request, show its
   // bounded generated answer (not the raw response). Privacy-explicit
   // workflows always use a compact receipt and separate synthesis.
   if(!privacy&&!s.write&&s.status==='completed'&&typeof output.body==='string')displayed.output.body=text(output.body);
   if(!privacy&&s.write&&s.status==='completed'&&output.verified===true&&preview&&writeIntent?.state==='confirmed'&&output.artifact?.kind!=='presentation'){
    const reviewed=reviewedResult(contract,reviewPreview);if(reviewed&&!(emailSend(spec||s,s)&&attachmentGoal(run,s)&&!output.attachments?.length))displayed.output.reviewed=reviewed;
   }
   if(!privacy&&s.write&&s.status==='completed'&&output.verified===true&&output.artifact?.kind==='presentation'){
    // Explicit artifact projection only; never expose raw provider responses.
    displayed.output.artifact={kind:'presentation',draft:output.artifact.draft,link:output.artifact.link||null};
   }
   return displayed
  }
  if(run.live&&statusOnly){displayed.output={summary:readiness(steps),privateResult:true};return displayed}
  // A generated final deliverable stays useful. In privacy mode mask known
  // identifying data and common identifier forms as an additional safeguard.
  displayed.output={...(output.simulated===true?{simulated:true}:{}),...(typeof output.title==='string'?{title:clean(output.title)}:{}),...(typeof output.body==='string'?{body:clean(output.body)}:{}),...(typeof output.summary==='string'?{summary:clean(output.summary)}:{})};
  if(!run.live&&s.write&&s.status==='completed'&&output.simulated===true&&preview){const reviewed=reviewedResult(contract,reviewPreview);if(reviewed)displayed.output.reviewed=reviewed}
  return displayed;
 })};
}
