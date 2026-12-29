// User-visible intent is not permission to run an unrelated app mutation.
// Conservative rules; only known read contracts can be substituted.
import {attachmentRequested,emailSend,emailReviewIntent,pdfExport} from './file-handoff.mjs';
export const normalizeWords=v=>String(v||'').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]/g,' ').toLowerCase();
export function readIntent(step={}){
 const title=normalizeWords(step.title).trim();
 const read=/^(?:search(?: for)?|find|locate|look up|list|read|retrieve|fetch|get|check|verify|inspect|view|review|analy[sz]e|summari[sz]e|download|export|identify|collect|gather|load|extract|compare|calculate)\b/.test(title);
 // A combined explicit direct action still needs its own approved write;
 // do not treat a read/write compound step as read-only.
 return read&&!/\b(?:and|then|or)\s+(?:send|create|update|delete|publish|post|write|edit|share|invite|transfer|purchase|upload|add|remove|modify|submit|schedule|reply)\b/.test(title);
}
const docs=/^(?:googledocs|google_docs)$/i,drive=/^(?:googledrive|google_drive)$/i;
export function documentIntent(a,step={}){
 if(!readIntent(step))return null;
 const t=normalizeWords(step.title),source=normalizeWords(step.title+' '+step.instruction);
 if(!docs.test(a?.slug||'')&&!(drive.test(a?.slug||'')&&/\b(?:google docs|document)\b/.test(source)&&!/\b(?:spreadsheet|google sheets|pdf)\b/.test(source)))return null;
 if(/^(?:search|find|locate|look up|list|identify)\b/.test(t))return 'docs_search';
 if((docs.test(a?.slug||'')||drive.test(a?.slug||'')&&/\b(?:google docs|document)\b/.test(source)&&!/\b(?:spreadsheet|google sheets|pdf|metadata)\b/.test(source))&&/^(?:read|retrieve|fetch|get|inspect|view|review|load|extract|analy[sz]e|summari[sz]e)\b/.test(t))return 'docs_read';
 return null;
}
export function canvaLookup(a,step){return a?.slug==='canva'&&/\b(?:get|find|retrieve|obtain|fetch|look up)\b[^.!?]{0,100}\blink\b/i.test(step.title||'')}
export function internalTransport(a,step,prompt){return canvaLookup(a,step)||pdfExport(a,step,prompt)}
export function unsafeReadWrite(a,step,prompt){
 return !!a?.write&&readIntent(step)&&!internalTransport(a,step,prompt);
}
export function emailClaims(p){
 const scan=(x,d=0)=>d<7&&x&&typeof x==='object'&&Object.entries(x).some(([k,v])=>typeof v==='string'?(/^(?:email[_-]?)?(?:body|message|content|text)(?:[_-]?(?:html|plain|text))?$/i.test(k)&&attachmentRequested(v)):scan(v,d+1));
 return !!scan(p);
}
// Ignore empty optional attachment fields and unrelated references to input
// attachments. A delivery request must actually ask to put a file in the email.
export function attachmentGoal(run,step){
 const local=String(step.title||'')+' '+String(step.instruction||''),goal=String(run.prompt||'');
 const linkOnly=/\b(?:link only|only (?:a |the )?link|without (?:an? |the )?(?:file|attachment)|no attachments?|do not attach|don't attach)\b/i;
 if(linkOnly.test(local)||linkOnly.test(goal))return false;
 const delivery=/\b(?:attach(?:ed|ments?|ing)?|enclos(?:e|ed|ure))\b/i;
 const explicit=/\b(?:attach|enclose)\b[^.!?\n]{0,140}\b(?:pdf|file|report|document|presentation|email|message|spreadsheet|image|slide)\b|\b(?:send|email|mail|include|deliver)\b[^.!?\n]{0,180}\b(?:as (?:an? )?attachment|attached|attachments?|with (?:the |a |an? )?pdf\b)|\b(?:pdf|file|report|document|presentation|slide)\b[^.!?\n]{0,60}\b(?:attached|as (?:an? )?attachment)\b/i;
 if(delivery.test(local)&&!/^\s*(?:read|search|find|extract)\b/i.test(local))return true;
 if(/\bpdf\b/i.test(local)&&/\b(?:send|email|attach)\b/i.test(local)&&!/\blink\b/i.test(local))return true;
 return explicit.test(goal);
}
export function selfEmailRequested(run,step){
 const t=String(run.prompt||'')+' '+String(step.instruction||'')+' '+String(step.title||'');
 const p=step.previousDraft||step.preview||{},recipient=p.to??p.recipient??p.recipients??p.recipient_email;
 return /\b(?:send me|email me|to me|to the user|my email|myself|addressed to the user|user.s (?:own )?email)\b/i.test(t)||recipient==='me'||Array.isArray(recipient)&&recipient.length===1&&recipient[0]==='me';
}
export function simpleGmailSend(run,step,a){
 if(!/^(?:gmail|google[-_]mail)$/.test(a?.slug||'')||!emailSend(a,step,run.prompt)||a.reviewKind||attachmentGoal(run,step))return false;
 const k=normalizeWords(a.key+' '+a.title);
 if(/\b(?:reply|forward|batch|bulk|scheduled?)\b/.test(k))return false;
 const t=String(run.prompt||'')+' '+String(step.instruction||'')+' '+String(step.title||'');
 if(/\b(?:cc|bcc|reply[- ]?all|reply to|forward|thread|html|multiple recipients|from address|send as|schedule|mailing list)\b/i.test(t))return false;
 const p=step.preview||{},to=p.to??p.recipient??p.recipients??p.recipient_email,hasValue=v=>Array.isArray(v)?v.length>0:typeof v==='string'?v.trim().length>0:!!v;
 if(Array.isArray(to)&&to.length>1||typeof to==='string'&&/[,;]/.test(to)||['cc','bcc','reply_to','in_reply_to_message_id','from_email'].some(k=>hasValue(p[k]))||p.body_type==='html')return false;
 const emails=[...new Set(t.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)||[])];
 return emails.length<=1;
}
export function needsDraftRepair(run,step,a){
 if(!run.live||step.status!=='approval'||step.writeIntent?.state==='dispatched'||step.writeIntent?.state==='uncertain')return false;
 if(documentIntent(a,step)&&a?.nativeKind!==documentIntent(a,step)||unsafeReadWrite(a,step,run.prompt)||internalTransport(a,step,run.prompt))return true;
 if(simpleGmailSend(run,step,a))return true;
 if((emailReviewIntent(a,step)||a?.slug==='gmail'&&emailSend(a,step,run.prompt))&&a.reviewKind!=='attached_email'&&(attachmentGoal(run,step)||emailClaims(step.preview)||/\bpdf\b/i.test(step.title)&&run.steps?.some(x=>x.status==='completed'&&x.output?.verified&&x.output?.artifact?.kind==='pdf')))return true;
 if(a?.provider==='nango'&&a.slug==='canva'&&a.key==='create-design'&&!a.reviewKind&&/\b(?:presentation|slides?)\b/i.test(run.prompt+' '+step.title))return true;
 return false;
}
const common=new Set(['the','for','from','and','with','your','user','using','this','data','all','app','tool','information','details','requested','relevant','available','google','read','search','find','retrieve','get','fetch','list','verify','check','review','lookup','look','up']);
export function matchingRead(a,step,registry){
 const clean=s=>normalizeWords(s).split(/[^a-z0-9]+/).map(x=>x.replace(/s$/,'')).filter(x=>x.length>2&&!common.has(x));
 const nouns=[...new Set(clean(step.title))],lookup=/^(?:search|find|locate|look up|list|identify)\b/i.test(step.title||'');
 const list=Object.values(registry||{}).filter(x=>x.write===false&&x.slug===a.slug&&x.provider===a.provider&&x.configKey===a.configKey&&(!lookup||/\b(?:search|find|list|lookup|query)\b/.test(normalizeWords(x.key+' '+x.title)))).map(x=>({x,score:nouns.filter(n=>clean(x.key+' '+x.title).includes(n)).length})).filter(x=>x.score>0).sort((x,y)=>y.score-x.score);
 return list.length&&(!list[1]||list[0].score>list[1].score)?list[0].x:null;
}
export function documentTitleHint(step,goal){
 const texts=[step.instruction,step.title,goal].filter(Boolean);
 for(const t of texts){const matches=[...String(t).matchAll(/["“]([^"”]{4,160})["”]/g)];if(matches.length===1)return {query:matches[0][1].trim(),exact:true}}
 for(const t of texts){const m=String(t).match(/\b(?:titled|named|called)\s+([^.!?\n]{4,140}?)(?=\s+(?:and|then|to|before|in Google)\b|[.!?\n]|$)/i);if(m)return {query:m[1].trim(),exact:true}}
 return null;
}
export function driveQuery(query,exact=false){
 const q=String(query||'').trim();if(!q||q.length>160||/[\u0000-\u001f]/.test(q))throw Error('Enter the document title to search.');
 return "trashed = false and mimeType = 'application/vnd.google-apps.document' and name "+(exact?'=':'contains')+" '"+q.replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
}
