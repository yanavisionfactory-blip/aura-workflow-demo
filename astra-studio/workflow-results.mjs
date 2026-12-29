import {isWorkbookCreate,workbookSpec} from './composio.mjs';
import {drivePdfRequested} from './drive-delivery.mjs';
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
 const actual=s.output?.verified===true&&s.output?.verificationLevel!=='receipt_only'&&s.artifactCheck?.state!=='unverified';
 if(s.status==='skipped')return {summary:'Skipped. No external action was performed.'};
 if(s.status!=='completed')return null;
 return {summary:actual?(s.write?(s.output?.verificationLevel==='receipt_only'?'App accepted the action. Saved effect has not been independently verified.':'The approved external action returned a provider result.'):'Authenticated request completed successfully.'):s.write?'Action completed; a verified provider receipt was not recorded.':'Step completed; a verified provider receipt was not recorded.',verified:actual,privateResult:true};
}
function readiness(steps){
 const reads=steps.filter(external);
 if(!reads.length)return 'No authenticated external requests were performed.';
 return reads.map(s=>text(s.tool||'Connected app',120)+': '+(s.status==='completed'&&s.output?.verified===true&&s.output?.verificationLevel!=='receipt_only'?'authenticated '+(s.write?'action':'read')+' confirmed.':s.status==='skipped'?'skipped; no action performed.':s.status==='completed'?'completed, but no provider receipt was verified.':'not completed.')).join('\n');
}
export function publicRun(run){
 const steps=Array.isArray(run.steps)?run.steps:[];
 const privacy=privateSummaryRequested(run.prompt);
 const values=privacy?privateValues(steps):[];
 const statusOnly=privacy&&readinessGoal(run.prompt);
 const {artifactRevisionIntent,...visibleRun}=run;
 return {...visibleRun,...(privacy&&Array.isArray(run.log)?{log:run.log.map(x=>({...x,detail:redact(x.detail,values)}))}:{}),privateSummary:privacy,steps:steps.map(s=>{
  // Never send raw data, receipt IDs, model-added fields or previous action
  // parameters after completion. Keep pending previews editable and exact.
  const {output,preview,inputDraft,suppliedParameters,readCheckpoint,folderReadCheckpoint,adaptiveRead,adaptiveWrite,workbookRecovery,writeIntent,reviewSource,recoveryState,contractRefreshAttempted,formatRepairAttempted,legacyRecoveryMigrated,fileExportState,attachmentFiles,attachmentRepairRequested,documentSearch,documentOptions,previousDraft,writeResource,artifactVersions,canvaExisting,driveDeliveryState,drivePdfRef,...rest}=s;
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
  const displayed= { ...rest,...(s.status==='uncertain'&&isWorkbookCreate(spec)&&workbookSpec(preview)?{workbookCheck:true}:{}),...(!privacy&&pendingPreview&&Array.isArray(canvaExisting)?{canvaExisting:canvaExisting.slice(0,6).map(x=>({title:text(x.title,150),link:typeof x.link==='string'&&/^https:\/\/(?:www\.)?canva\.com\/(?:design|d)\//.test(x.link)?x.link:null}))}:{}),...(pendingPreview&&attachmentFiles?.length?{attachments:attachmentFiles.map(download)}:{}),...(s.status==='waiting'&&recoveryState?{recovery:{attempt:recoveryState.attempts,retryAt:recoveryState.retryAt,...(!writeIntent&&recoveryState.scope==='model_billing'&&recoveryState.billingScheduleVersion===2&&Number.isFinite(recoveryState.manualRetryAt)?{manualRetryAt:recoveryState.manualRetryAt}:{})}}:{}),...(privacy&&rest.error?{error:redact(rest.error,values)}:{}),preview:pendingPreview&&!repair&&preview?reviewPreview:null,...(repair?{preparingReview:true}:{}),...(contract&&(s.status==='approval'||s.status==='executing'||s.status==='blocked'&&inputDraft||!run.live&&s.write)?{review:contract}:{}),...(hidden.length?{reviewHidden:hidden}:{}),...(pendingPreview&&reviewSource?{reviewSource:{title:clean(reviewSource.title),note:clean(reviewSource.note),excerpt:clean(reviewSource.excerpt)}}:{}),...(s.status==='blocked'&&inputDraft?{inputDraft:reviewPayload(inputDraft,hidden)}:{}),output:null};
  if(!output)return displayed;
  if(run.live&&external(s)){
   displayed.output=receipt(s);if(output.verificationLevel)displayed.output.verificationLevel=output.verificationLevel;if(!privacy&&output.verificationLevel==='source_content'&&output.sourceCoverage?.complete===true){displayed.output.summary='Read all '+output.sourceCoverage.pages+' PDF pages successfully.';displayed.output.sourceCoverage=output.sourceCoverage;}
   if(!privacy&&run.live&&run.status==='completed'&&s.status==='completed'&&pdfExport(spec,s,run.prompt)&&output.artifact?.kind!=='pdf'){displayed.output.recoverPdf=true;displayed.output.summary='The previous export did not record a verified PDF. Recover the original presentation file without resending any email.'}
   const verifiedArtifact=output.verificationLevel==='readback'||output.verificationLevel==='resource_readback';
   const artifactError=s.artifactCheck?.state==='unverified';
   const savedDoc=(s.write||!steps.some(x=>x!==s&&x.status==='completed'&&x.output?.artifact&&['presentation','pdf','drive_pdf'].includes(x.output.artifact.kind)))&&output.artifact?.kind==='document_link'||/^(?:googledocs|google_docs|google-docs)$/.test(spec?.slug||s.slug||'')&&s.write;
   if(!privacy&&savedDoc&&s.status==='completed'){
    const doc=output.artifact;
    if(!artifactError&&verifiedArtifact&&doc?.kind==='document_link'){
     displayed.output.artifact={kind:'document_link',title:text(doc.title,150),link:doc.link,text:text(doc.text,100000),verifiedAt:doc.verifiedAt,editable:doc.editable===true,revisionId:doc.revisionId};
     displayed.output.summary='Saved document verified in Google Docs.';
    }else if(!s.write&&doc?.kind==='document_link'&&!artifactError){
     displayed.output.artifact={kind:'document_link',link:doc.link,title:doc.title};
    }else displayed.output.artifact={kind:'document_unverified',title:'Google Docs document',message:artifactError?'Could not verify the saved document in the original account.':'Previous result has not been independently checked in Google Docs.'};
   }
   if(!privacy&&s.status==='completed'&&output.verified===true&&output.verificationLevel==='resource_readback'&&isWorkbookCreate(spec)&&/^[A-Za-z0-9_-]{15,150}$/.test(output.data?.spreadsheetId||'')){
    displayed.output.artifact={kind:'spreadsheet_link',title:text(output.data.properties?.title,150),link:'https://docs.google.com/spreadsheets/d/'+output.data.spreadsheetId+'/edit'};
    displayed.output.summary='Saved workbook verified in Google Sheets.';
   }
   if(!privacy&&output.verified===true&&output.artifact?.kind==='canva_link'){if(s.artifactCheck?.state==='verified'||output.verificationLevel==='readback')displayed.output.artifact={kind:'canva_link',link:output.artifact.link};else displayed.output.summary='Previous link not independently verified.'}
   if(!privacy&&output.verified===true&&output.artifact?.kind==='pdf'){
    const {name,mime,size}=output.artifact.file;displayed.output.artifact={kind:'pdf',file:download({name,mime,size},0),...(output.driveDelivery?{driveLink:output.driveDelivery.link}:{}),...(output.staleAfterDesignEdit?{stale:true}:{})};
    const saved=output.driveDelivery||steps.some(x=>x.output?.verified&&x.output?.artifact?.kind==='drive_pdf');
    displayed.output.summary=output.staleAfterDesignEdit?'This PDF is an earlier snapshot of the Canva design.':saved?'PDF saved and verified in Google Drive.':drivePdfRequested(run.prompt)?'PDF exported and verified. It has not been saved to Google Drive yet.':output.recoveredAfterCompletion?'Original PDF recovered. No email was resent.':'PDF downloaded and verified.';
    if(drivePdfRequested(run.prompt)&&!saved&&!output.staleAfterDesignEdit&&run.status==='completed')displayed.output.driveSaveRequired=true;
   }
   if(!privacy&&output.verified===true&&output.verificationLevel==='readback'&&output.artifact?.kind==='drive_pdf'){const a=output.artifact;displayed.output.artifact={kind:'drive_pdf',name:text(a.name,150),size:a.size,link:a.link,verifiedAt:a.verifiedAt};displayed.output.summary='PDF saved and verified in Google Drive.'}

   if(!privacy&&s.status==='completed'&&emailSend(spec||s,s,run.prompt)&&attachmentGoal(run,s)&&!output.attachments?.length)displayed.output.summary='The original email action was confirmed, but no verified attachment was recorded.';
   if(!privacy&&output.verified===true&&output.attachments?.length){displayed.output.attachments=output.attachments.map(download);displayed.output.summary=output.attachmentConfirmed===true?'Gmail confirmed the message and the exact PDF attachment.':'Gmail accepted the message with the reviewed PDF; attachment readback was unavailable.'}
   // If the final operation itself fulfills a normal read request, show its
   // bounded generated answer (not the raw response). Privacy-explicit
   // workflows always use a compact receipt and separate synthesis.
   if(!privacy&&!s.write&&s.status==='completed'&&typeof output.body==='string'&&(!output.artifact||output.artifact.kind!=='document_link'||savedDoc))displayed.output.body=text(output.body);
   if(!privacy&&s.write&&s.status==='completed'&&output.verified===true&&preview&&writeIntent?.state==='confirmed'&&output.artifact?.kind!=='presentation'&&!savedDoc){
    const reviewed=reviewedResult(contract,reviewPreview);if(reviewed&&!(emailSend(spec||s,s,run.prompt)&&attachmentGoal(run,s)&&!output.attachments?.length))displayed.output.reviewed=reviewed;
   }
   if(!privacy&&s.status==='completed'&&output.artifact?.kind==='presentation'){
    if(!artifactError&&verifiedArtifact&&output.artifact.verifiedAt&&typeof output.data?.design?.id==='string'&&/^[\w-]{1,200}$/.test(output.data.design.id)){
     displayed.output.artifact={kind:'presentation',title:text(output.artifact.title,150),link:output.artifact.link,verifiedAt:output.artifact.verifiedAt,pageCount:output.artifact.pageCount,thumbnail:'/api/runs/'+encodeURIComponent(run.id)+'/artifact-thumbnail?step='+encodeURIComponent(s.id),...(output.artifact.draft?{draft:output.artifact.draft}:{})};
     displayed.output.summary=output.artifact.link?'Saved design verified in Canva.':'Saved design verified in Canva. Native edit link unavailable.';
    }else{
     displayed.output.artifact={kind:'presentation_unverified',title:'Canva design',message:artifactError?'Canva could not confirm the saved design in the original account.':'Previous result has not been independently checked in Canva.'};
     displayed.output.summary=displayed.output.artifact.message;
    }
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
