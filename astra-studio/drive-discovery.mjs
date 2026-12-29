// Folder resolution and typed source handoff. Every ID originates in the
// connected Drive response (or an explicit user-supplied Drive folder URL).
import {executionError,assertConfirmed,fingerprint} from './execution-engine.mjs';
export const DRIVE_MIME={folder:'application/vnd.google-apps.folder',pdf:'application/pdf',doc:'application/vnd.google-apps.document',slides:'application/vnd.google-apps.presentation',sheet:'application/vnd.google-apps.spreadsheet'};
const id=v=>typeof v==='string'&&/^[\w-]{1,180}$/.test(v)?v:null;
const normalize=v=>String(v||'').normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const quote=v=>"'"+String(v).replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
const drive=a=>/^(?:google[_-]?drive|googledrive)$/i.test(a?.slug||'');
export function folderIntent(a,step={},earlier=[]){
 if(a?.nativeKind==='drive_folder_find'||a?.nativeKind==='drive_folder_sources')return a.nativeKind;
 if(!drive(a))return null;
 const t=String(step.title||''),ins=String(step.instruction||'');
 if(!/^(?:find|locate|search|list|identify|discover|inspect|enumerate|retrieve|get)\b/i.test(t))return null;
 if(/\b(?:folder contents|folder files|files in (?:the |this )?folder|sources in (?:the |this )?folder|list (?:the )?folder contents)\b/i.test(t))return 'drive_folder_sources';
 const preceding=earlier.some(x=>/\b(?:find|locate|search|identify|discover)\b.*\bfolder\b/i.test(x.title||'')||x.output?.data?.folderManifest);
 if(preceding&&/\b(?:sources?|files?|documents?|contents|materials?)\b/i.test(t)&&/^(?:identify|list|discover|enumerate|find|inspect)\b/i.test(t)&&(/\bfolder\b/i.test(ins)||/\b(?:project sources?|folder files?|folder contents)\b/i.test(t)))return 'drive_folder_sources';
 if(/\bfolder\b/i.test(t)&&! /\b(?:file|document|spreadsheet|presentation|pdf|sheet)s?\b/i.test(t))return 'drive_folder_find';
 return null;
}
export function folderHint(...texts){
 for(const raw of texts){const t=String(raw||'');
  const link=t.match(/https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]{1,180})/i);if(link)return {id:link[1]};
  const m=t.match(/\bfolder\s+(?:(?:named|called|titled)\s+)?["“]([^"”]{2,160})["”]/i)||t.match(/["“]([^"”]{2,160})["”]\s+folder\b/i);
  if(m)return {title:m[1].trim()};
 }
 return null;
}
export function driveFolderQuery({folderId,title,exact=true}={}){
 if(folderId){if(!id(folderId))throw executionError('grounding_required');return "trashed = false and "+quote(folderId)+" in parents";}
 if(typeof title!=='string'||!title.trim()||title.length>160||/[\u0000-\u001f]/.test(title))throw executionError('grounding_required');
 return "trashed = false and mimeType = '"+DRIVE_MIME.folder+"' and name "+(exact?'=':'contains')+" "+quote(title.trim());
}
export function driveItem(x){
 if(!x||typeof x!=='object')return null;
 const fileId=id(x.id||x.fileId||x.file_id||x.documentId||x.folderId),name=x.name??x.title, mime=x.mimeType??x.mime_type;
 if(!fileId||typeof name!=='string'||typeof mime!=='string'||!name.trim())return null;
 return {id:fileId,name:name.trim().slice(0,500),mimeType:mime,...(typeof x.trashed==='boolean'?{trashed:x.trashed}:{}),...(Array.isArray(x.parents??x.parent_ids)?{parents:(x.parents??x.parent_ids).filter(id)}:{})};
}
export function drivePage(raw){
 assertConfirmed(raw);
 const found=[];
 function walk(x,d=0){if(!x||typeof x!=='object'||d>7)return;if(Array.isArray(x)){for(const v of x.slice(0,30))walk(v,d+1);return}if(Array.isArray(x.files)){found.push(x);return}for(const v of Object.values(x))walk(v,d+1)}
 walk(raw);
 if(found.length!==1)throw executionError('unconfirmed',{detail:'Drive did not return a verifiable file list.'});
 const page=found[0],files=page.files.map(driveItem);
 if(files.some(x=>!x)||page.incompleteSearch===true||page.incomplete_search===true)throw executionError('evidence_incomplete',{detail:'Drive returned an incomplete or malformed file list.'});
 const token=page.nextPageToken??page.next_page_token??null;
 if(token!==null&&(typeof token!=='string'||token.length>4096))throw executionError('evidence_incomplete');
 return {files,token:token||null};
}
export async function listDriveComplete(request,{maxPages=8,parentId=null}={}){
 const files=new Map(),seen=new Set();let token=null;
 for(let i=0;i<maxPages;i++){
  const page=drivePage(await request(token));
  for(const item of page.files){if(item.trashed===true)continue;if(parentId&&(!item.parents||!item.parents.includes(parentId)))throw executionError('evidence_incomplete',{detail:'Drive did not verify this file belongs to the requested folder (outside or missing parent metadata).'});files.set(item.id,item)}
  if(!page.token)return [...files.values()];
  if(seen.has(page.token))break;seen.add(page.token);token=page.token;
 }
 throw executionError('evidence_incomplete',{detail:'The folder listing exceeds the safe pagination limit. Narrow the source folder.'});
}
export function exactFolder(items,title){const matches=items.filter(x=>x.mimeType===DRIVE_MIME.folder&&normalize(x.name)===normalize(title));return matches.length===1?matches[0]:null}
export function priorFolders(steps,current,c){
 const found=new Map();
 function scan(x,d=0){if(!x||typeof x!=='object'||d>9)return;const item=driveItem(x);if(item?.mimeType===DRIVE_MIME.folder)found.set(item.id,item);for(const v of Object.values(x))scan(v,d+1)}
 const earlier=steps.slice(0,steps.indexOf(current));
 for(const x of earlier)if(x.status==='completed'&&x.output?.verified===true&&x.output?.verificationLevel!=='receipt_only'&&x.provider===c.provider&&x.connectionId===c.id)scan(x.output.data);
 return [...found.values()];
}
export function priorManifest(steps,current){
 const found=steps.slice(0,steps.indexOf(current)).filter(x=>x.status==='completed'&&x.output?.verified===true&&x.output?.data?.folderManifest?.complete===true&&x.output.data.folderManifest.membershipVerified===true);
 return found.length===1?found[0].output.data.folderManifest:null;
}
// Only distinct, explicitly conditional steps may be omitted from a complete
// source inventory. An actual requested file is never silently skipped.
export function typedSource(step){
 const t=String(step.title||'');
 if(!/^(?:read|retrieve|download|extract|inspect|review|load|parse|fetch|get)\b/i.test(t)||/\bmetadata\b/i.test(t))return null;
 const type=/\bPDF\b/i.test(t)?'pdf':/\bGoogle Slides\b/i.test(t)?'slides':/\bGoogle Docs\b/i.test(t)?'doc':null;
 if(!type)return null;
 return {mime:DRIVE_MIME[type],type,conditional:/\b(?:any|if present|if available|if found)\b/i.test(t+' '+step.instruction),plural:/\b(?:sources|files|documents|PDFs|presentations)\b/i.test(t)};
}
export function manifestTargets(manifest,step){
 const type=typedSource(step);
 if(!manifest?.complete||!type||!Array.isArray(manifest.files))return null;
 const matches=manifest.files.filter(x=>x.mimeType===type.mime);
 if(!matches.length&&type.conditional)return {kind:'absent',type};
 if(!matches.length)return null;
 if(matches.length===1)return {kind:'one',type,file:matches[0]};
 const named=matches.filter(x=>normalize(step.title+' '+step.instruction).includes(normalize(x.name)));
 return named.length===1?{kind:'one',type,file:named[0]}:{kind:type.conditional||type.plural?'collection':'multiple',type,files:matches};
}

// A plural/conditional source read must exhaust the verified collection. Persist
// each complete file, keyed by manifest and account; never repeat finished reads.
export async function readSourceCollection(target,state,account,read,checkpoint=()=>{}){
 if(target?.kind!== 'collection'||!Array.isArray(target.files)||target.files.length>12)throw executionError('evidence_incomplete',{detail:'The source collection exceeds the current per-step file limit.'});
 const binding=fingerprint([account,target.files.map(f=>[f.id,f.mimeType])]);
 if(state.binding!==binding){state.binding=binding;state.files={};checkpoint()}
 for(const file of target.files){
  if(Object.hasOwn(state.files,file.id))continue;
  const result=await read(file);
  if(result?.fileId!==file.id||result?.complete!==true)throw executionError('evidence_incomplete');
  Object.defineProperty(state.files,file.id,{value:result,enumerable:true,configurable:true,writable:true});checkpoint();
 }
 return target.files.map(f=>state.files[f.id]);
}
