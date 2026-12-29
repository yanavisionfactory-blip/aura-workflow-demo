// Provider readback is the evidence. Never use model-generated URLs, labels
// or the success wrapper as proof that a saved object exists.
import {executionError} from './execution-engine.mjs';
const fail=detail=>executionError('unconfirmed',{detail});
export const resourceId=x=>typeof x==='string'&&/^[\w-]{1,200}$/.test(x)?x:null;
const docURL=id=>'https://docs.google.com/document/d/'+encodeURIComponent(id)+'/edit';
function locate(o,p,depth=0){
 if(depth>8||!o)return null;
 if(typeof o==='string'&&o.length<=500000){try{return locate(JSON.parse(o),p,depth+1)}catch{return null}}
 if(typeof o!=='object')return null;
 if(p(o))return o;
 for(const k of ['data','result','document','design','response','output','exports','job','designs','items','body','structuredContent','content','text','returnValue'])if(o[k]){const v=locate(o[k],p,depth+1);if(v)return v}
 if(Array.isArray(o))for(const x of o.slice(0,30)){const v=locate(x,p,depth+1);if(v)return v}
 return null;
}
export function googleDocId(data){return resourceId(locate(data,o=>resourceId(o.documentId||o.document_id))?.documentId||locate(data,o=>resourceId(o.documentId||o.document_id))?.document_id)}
export function canvaId(data){const d=locate(data,o=>resourceId(o.id)&&typeof o.title==='string'&&(o.urls||o.edit_url||o.editUrl||o.thumbnail||o.page_count!==undefined||o.pageCount!==undefined));return resourceId(d?.id)}
export function canvaLink(url){
 try{const u=new URL(url);return u.protocol==='https:'&&['canva.com','www.canva.com'].includes(u.hostname)&&!u.username&&!u.password&&/^\/(?:design|d)\/[\w-]+(?:\/|$)/.test(u.pathname)?u.href:null}catch{return null}
}
export function providerDocument(result,id){
 const d=locate(result,o=>o.documentId===id&&typeof o.title==='string'&&(o.body||o.tabs));
 if(!d)throw fail('Google Docs did not return the saved document.');
 let content='',complex=false,clipped=false;const limit=250000;
 const walk=(v,n=0)=>{
  if(v==null||typeof v!=='object')return;if(n>24){clipped=true;return}
  if(content.length>limit){clipped=true;return}
  if(v.truncated===true||v.has_more===true||v.hasMore===true)clipped=true;
  if(v.table||v.tableOfContents||v.sectionBreak&&v.startIndex>0||v.inlineObjectElement||v.footnoteReference||v.horizontalRule||v.pageBreak||v.columnBreak||v.equation||v.autoText||v.person||v.richLink)complex=true;
  if(v.textRun&&typeof v.textRun.content==='string'){if(Number.isInteger(v.startIndex)&&Number.isInteger(v.endIndex)&&v.endIndex-v.startIndex!==v.textRun.content.length)clipped=true;content+=v.textRun.content;if(content.length>limit)clipped=true;return}
  for(const x of Object.values(v))if(typeof x==='object')walk(x,n+1);
 };
 if(d.truncated===true||d.has_more===true||d.hasMore===true)clipped=true;
 const parts=[];function tab(t){const dt=t?.documentTab||t;if(dt?.body?.content)parts.push(dt);for(const child of t?.childTabs||[])tab(child)}
 for(const t of d.tabs||[])tab(t);
 const sources=parts.length?parts:d.body?.content?[d]:[];
 if(!sources.length)throw fail('Google Docs returned metadata but not document content.');
 complex ||= sources.length>1;
 for(const part of sources){walk(part.body);for(const key of ['headers','footers','footnotes'])if(part[key]&&Object.keys(part[key]).length){complex=true;walk(part[key])}}
 // For a single ordinary body, endIndex should equal UTF-16 content length + 1.
 // A mismatch is evidence of a provider truncation, except with complex Docs
 // elements (tables, images, etc.) whose indexes include non-text positions.
 const end=sources.length===1?sources[0].body?.content?.at(-1)?.endIndex:null;
 if(!complex&&Number.isInteger(end)&&end!==content.length+1)clipped=true;
 return {documentId:id,title:d.title,content:content.slice(0,limit),link:docURL(id),revisionId:typeof d.revisionId==='string'?d.revisionId:null,editable:!complex&&!clipped&&!!d.revisionId&&Number.isInteger(end)&&end===content.length+1,endIndex:end,clipped,verifiedAt:new Date().toISOString()};
}
export async function readDoc(call,id){if(!resourceId(id))throw fail('No real Google document ID was returned.');return providerDocument(await call('GET','https://docs.googleapis.com/v1/documents/'+encodeURIComponent(id)),id)}
// Canva returns opaque /d/ links; the short-link token is NOT the design ID.
// Trust these only from the provider's exact ID-bound response. A manually
// supplied link must contain the full matching design ID, never a short token.
export function canvaDesignLink(url,id,{provider=false}={}){
 if(!resourceId(id))return null;
 const link=canvaLink(url);if(!link)return null;
 const u=new URL(link);if(u.port)return null;
 const parts=u.pathname.split('/').filter(Boolean);
 if(parts[0]==='design'&&parts[1]===id)return link;
 if(provider&&parts[0]==='d'&&parts.length===2&&resourceId(parts[1]))return link;
 return null;
}
export function providerCanva(result,id,confirmedNativeLink=null,{allowMissingLink=false}={}){
 const d=locate(result,o=>o.id===id&&typeof o.title==='string');
 const providerLink=[d?.urls?.edit_url,d?.urls?.editUrl,d?.edit_url,d?.editUrl,d?.urls?.view_url,d?.urls?.viewUrl,d?.view_url,d?.viewUrl].map(u=>canvaDesignLink(u,id,{provider:true})).find(Boolean);
 const supplied=canvaDesignLink(confirmedNativeLink,id);
 const link=providerLink||supplied;
 if(!d||!link&&!allowMissingLink)throw fail('Canva did not return a saved design with a usable link.');
 if(d&&!link&&allowMissingLink){
  const candidate=d.urls?.edit_url??d.urls?.editUrl??d.edit_url??d.editUrl;
  let url;try{url=new URL(candidate)}catch{}
  const parts=url?.pathname?.split('/').filter(Boolean)||[];
  console.info(JSON.stringify({event:'canva_edit_link_rejected',https:url?.protocol==='https:',officialHost:['canva.com','www.canva.com'].includes(url?.hostname),designPath:parts[0]==='design',shortPath:parts[0]==='d',pathIdMatches:parts[1]===id,hasPort:!!url?.port,hasUserInfo:!!(url?.username||url?.password),segments:parts.length}));
 }

 const count=d.page_count??d.pageCount;
 return {id,title:d.title,link,linkSource:providerLink?'provider':supplied?'confirmed_native_link':'unavailable',pageCount:Number.isInteger(count)?count:null,thumbnail:d.thumbnail?.url||null,verifiedAt:new Date().toISOString()};
}
export async function readCanva(call,id,confirmedNativeLink=null){
 if(!resourceId(id))throw fail('No real Canva design ID was returned.');
 const result=await call('GET','https://api.canva.com/rest/v1/designs/'+encodeURIComponent(id));
 return providerCanva(result,id,confirmedNativeLink);
}

export function canvaListing(result){
 const listing=locate(result,o=>Array.isArray(o.items)||Array.isArray(o.designs));
 if(!listing)throw fail('Canva did not return a matching design list.');
 return {items:listing.items||listing.designs,continuation:listing.continuation||listing.continuation_token||listing.continuationToken||listing.nextPageToken||listing.next_page_token||null};
}
export async function completeCanvaListing(fetchPage,{maxPages=10}={}){
 const items=new Map(),seen=new Set();let continuation=null;
 for(let i=0;i<maxPages;i++){
  const page=canvaListing(await fetchPage(continuation));
  for(const item of page.items)if(resourceId(item?.id))items.set(item.id,item);
  continuation=page.continuation;
  if(!continuation)return {items:[...items.values()]};
  if(typeof continuation!=='string'||continuation.length>4096||seen.has(continuation))break;
  seen.add(continuation);
 }
 throw fail('Canva returned an incomplete list. AURA will not risk creating a duplicate.');
}
// Search a complete owned listing before every import. Exact titles are used
// to avoid accidentally substituting an unrelated design with similar words.
export function exactCanvaCandidates(result,title){
 const listing=canvaListing(result);
 if(listing.continuation)throw fail('Canva returned an incomplete list. AURA will not risk creating a duplicate.');
 const target=String(title).normalize('NFC').trim().toLocaleLowerCase('en-US');
 return [...new Map(listing.items.filter(x=>resourceId(x?.id)&&typeof x.title==='string'&&x.title.normalize('NFC').trim().toLocaleLowerCase('en-US')===target).map(x=>[x.id,x])).values()];
}
export function canvaReuseCandidate(result,title,knownIds){
 const exact=exactCanvaCandidates(result,title);
 if(!exact.length)return {kind:'absent'};
 if(exact.length===1&&knownIds.includes(exact[0].id))return {kind:'verified_prior',id:exact[0].id,item:exact[0]};
 return {kind:'conflict',items:exact};
}
export function canvaOwnedCandidates(result,{title,dispatchedAt,id}){
 const listing=canvaListing(result);
 if(listing.continuation||!Number.isFinite(dispatchedAt)||dispatchedAt<=0)throw fail('Canva did not return a complete matching design list.');
 const timestamp=v=>{if(typeof v==='number'||typeof v==='string'&&/^\d+$/.test(v)){const n=Number(v);return n<1e12?n*1000:n}return Date.parse(v)};
 const matches=listing.items.filter(x=>resourceId(x.id)&&x.title===title&&(!id||x.id===id)&&timestamp(x.created_at??x.createdAt)>=dispatchedAt-120000&&timestamp(x.created_at??x.createdAt)<=dispatchedAt+15*60*1000);
 return matches;
}
export function ownedCanvaMatch(result,query){
 const matches=canvaOwnedCandidates(result,query);if(matches.length!==1)throw fail(matches.length?'Multiple recently created designs match the approved action.':'No matching saved Canva design was confirmed.');return matches[0];
}
export function validateDocumentDraft(p){
 if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['title','body'].includes(k))||typeof p.title!=='string'||!p.title.trim()||p.title.length>150||typeof p.body!=='string'||!p.body.trim()||p.body.length>30000||/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(p.body))throw Error('Enter a document title and actual content (up to 30,000 characters).');
 return {title:p.title.trim(),body:p.body.replace(/\r\n?/g,'\n')};
}
export function matchesContent(actual,wanted){return actual===wanted||actual===wanted+'\n'}
export async function createVerifiedDoc(call,draft,checkpoint=()=>{}){
 const p=validateDocumentDraft(draft);
 const created=await call('POST','https://docs.googleapis.com/v1/documents',{title:p.title}),id=googleDocId(created);
 if(!id)throw fail('Google did not return a new document ID. Do not create another copy automatically.');
 await checkpoint({kind:'document',id});
 const initial=await readDoc(call,id);
 if(initial.title!==p.title||initial.content.trim()||!initial.revisionId)throw fail('The new Google Doc was not a verified empty document.');
 await call('POST','https://docs.googleapis.com/v1/documents/'+encodeURIComponent(id)+':batchUpdate',{writeControl:{requiredRevisionId:initial.revisionId},requests:[{insertText:{location:{index:1},text:p.body}}]});
 const actual=await readDoc(call,id);
 if(actual.title!==p.title||!matchesContent(actual.content,p.body))throw fail('The document exists, but Google did not return the exact approved content.');
 return actual;
}
// Only a text-only, single-tab document with revision and exact indices can be
// edited in AURA. Keep formatting and any native edits outside the replaced span.
export async function editVerifiedDoc(call,id,expectedRevision,body){
 if(typeof body!=='string'||!body.trim()||body.length>30000||/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(body))throw Error('Enter the revised document content.');
 const current=await readDoc(call,id),next=body.replace(/\r\n?/g,'\n');
 if(!current.editable||current.revisionId!==expectedRevision)throw Error('The document changed or has an unsupported structure. Refresh the real document before editing.');
 const original=current.content.endsWith('\n')?current.content.slice(0,-1):current.content;
 if(original===next)return current;
 // UTF-16 offsets match Docs indices; avoid splitting surrogate pairs.
 let prefix=0,suffix=0;while(prefix<original.length&&prefix<next.length&&original[prefix]===next[prefix])prefix++;
 if(prefix&&/[\uD800-\uDBFF]/.test(original[prefix-1]))prefix--;
 while(suffix<original.length-prefix&&suffix<next.length-prefix&&original[original.length-1-suffix]===next[next.length-1-suffix])suffix++;
 if(suffix&&/[\uDC00-\uDFFF]/.test(original[original.length-suffix]))suffix--;
 const requests=[],end=original.length-suffix+1,insert=next.slice(prefix,next.length-suffix);
 if(end>prefix+1)requests.push({deleteContentRange:{range:{startIndex:prefix+1,endIndex:end}}});
 if(insert)requests.push({insertText:{location:{index:prefix+1},text:insert}});
 await call('POST','https://docs.googleapis.com/v1/documents/'+encodeURIComponent(id)+':batchUpdate',{writeControl:{requiredRevisionId:expectedRevision},requests});
 const checked=await readDoc(call,id);if(!matchesContent(checked.content,next))throw fail('Google did not return the revised content. Refresh before trying again.');
 return checked;
}
export function docOutput(d,provider){return {summary:d.clipped?'Google Docs returned incomplete source content.':'Google Docs returned the saved document and its contents.',title:d.title,verified:true,verificationLevel:'readback',provider,receipt:d.documentId,data:{document:{documentId:d.documentId,title:d.title,link:d.link},content:d.content,coverage:{complete:!d.clipped,characters:d.content.length}},artifact:{kind:'document_link',title:d.title,link:d.link,text:d.content,verifiedAt:d.verifiedAt,editable:d.editable,revisionId:d.revisionId}}}
export function canvaOutput(d,draft,provider){return {summary:d.linkSource==='confirmed_native_link'?'Canva confirmed the saved design in the connected account; its native link was supplied for verification.':d.link?'Canva returned the saved design and native edit link.':'Canva confirmed the saved design by its exact ID. Its edit link is currently unavailable.',title:d.title,verified:true,verificationLevel:'readback',provider,receipt:d.id,data:{design:{id:d.id,title:d.title,edit_url:d.link,page_count:d.pageCount}},artifact:{kind:'presentation',title:d.title,link:d.link,pageCount:d.pageCount,verifiedAt:d.verifiedAt,...(draft?{draft}:{})}}}
