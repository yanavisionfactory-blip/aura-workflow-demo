import {appEntry} from './pipedream.mjs';

const text=(x,n=150)=>String(x??'').slice(0,n);
const normalized=x=>text(x,600).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const compact=x=>normalized(x).replace(/ /g,'');
function fieldCount(raw){
 if(raw==null||raw==='')return 0;
 try{const v=typeof raw==='string'?JSON.parse(raw):raw;
  if(Array.isArray(v))return v.length;
  if(v&&typeof v==='object')return Array.isArray(v.fields)?v.fields.length:Object.keys(v).length;
  return 0;
 }catch{return null}
}
export function auditEntry(raw){
 const app=appEntry(raw);
 const slug=text(raw?.name_slug??raw?.nameSlug,200),name=text(raw?.name,160);
 const auth=text(raw?.auth_type??raw?.authType,80).trim().toLowerCase();
 const client=Boolean(raw?.oauth_app_id??raw?.oauthAppId);
 let authClass='unknown';
 if(/oauth/.test(auth))authClass=client?'oauth_client_listed':'oauth_client_not_listed';
 else if(/^(keys?|api[_ -]?keys?|basic|token|credentials|custom|bearer|password)/.test(auth))authClass='credentials_required';
 else if(/^(none|no[_ -]?auth|no[_ -]?authentication|public)$/.test(auth))authClass='no_account_auth';
 const categories=(Array.isArray(raw?.categories)?raw.categories:[]).map(x=>text(x,80)).filter(Boolean);
 return {slug,name,category:categories[0]||'Marketplace',categories,authType:auth||'not_reported',oauthClientListed:client,authClass,setupFields:fieldCount(raw?.custom_fields_json??raw?.customFieldsJson),featuredWeight:Number(raw?.featured_weight??raw?.featuredWeight)||0,valid:!!app,app:app?{...app,categories,authClass,oauthClientListed:client}:null};
}
export async function scanRegistry(fetchPage,{onProgress=()=>{},pageSize=100,pagePauseMs=0}={}){
 const scans={all:new Map(),actions:new Map(),triggers:new Map()},coverage={},warnings=[];
 for(const [kind,filter] of [['all',{}],['actions',{has_actions:'true'}],['triggers',{has_triggers:'true'}]]){
  const map=scans[kind],seen=new Set();let after='',expected=null,complete=false,pages=0,duplicates=0;
  for(let page=0;page<160;page++){
   const params=new URLSearchParams({limit:String(pageSize),sort_key:'name_slug',sort_direction:'asc',...filter,...(after?{after}:{})});
   let body;try{body=await fetchPage(params)}catch(e){warnings.push(kind+' scan: '+text(e.message,200));break}
   pages++;
   const list=body.data||body.apps;const meta=body.page_info||body.pageInfo||{};
   if(!Array.isArray(list)){warnings.push(kind+' returned invalid list');break}
   if(meta.total_count!=null||meta.totalCount!=null){const n=Number(meta.total_count??meta.totalCount);if(Number.isFinite(n)&&n>=0){if(expected!==null&&expected!==n)warnings.push(kind+' total changed while scanning');expected=n}}
   for(const raw of list){const row=auditEntry(raw),key=row.slug||'invalid:'+row.name+':'+map.size;if(map.has(key))duplicates++;else map.set(key,row)}
   onProgress({phase:kind,pages,collected:map.size,expected});
   if(expected!==null&&map.size===expected){complete=true;break}
   const next=meta.end_cursor||meta.endCursor;
   if(!list.length||!next||seen.has(next)||next===after){
    complete=expected===null?(!duplicates&&(!list.length||!next)):map.size===expected;
    if(!complete)warnings.push(kind+' stopped before the advertised total');
    break;
   }
   seen.add(next);after=next;
   if(pagePauseMs)await new Promise(r=>setTimeout(r,pagePauseMs));
  }
  if(duplicates)warnings.push(kind+' contained '+duplicates+' duplicate rows');
  coverage[kind]={collected:map.size,expected,pages,complete,duplicates};
 }
 const rows=[...scans.all.values()].map(row=>({...row,hasActions:scans.actions.has(row.slug)?true:coverage.actions.complete?false:null,hasTriggers:scans.triggers.has(row.slug)?true:coverage.triggers.complete?false:null}));
 const counts={oauth_client_listed:0,oauth_client_not_listed:0,credentials_required:0,no_account_auth:0,unknown:0,actions:0,triggers:0,actionsUnknown:0,triggersUnknown:0,invalid:0,setupFields:0,searchable:0};
 const exactSlugs=new Set();
 for(const row of rows){
  counts[row.authClass]++;if(row.hasActions===true)counts.actions++;else if(row.hasActions==null)counts.actionsUnknown++;
  if(row.hasTriggers===true)counts.triggers++;else if(row.hasTriggers==null)counts.triggersUnknown++;
  if(!row.valid)counts.invalid++;else if(compact(row.slug)){counts.searchable++;exactSlugs.add(row.slug)}
  if(row.setupFields>0)counts.setupFields++;
 }
 // Confirm the action and trigger scans are genuine subsets of the full directory.
 for(const kind of ['actions','triggers']){const extra=[...scans[kind].keys()].filter(slug=>!scans.all.has(slug));if(extra.length){coverage[kind].complete=false;warnings.push(kind+' includes '+extra.length+' entries absent from the full scan')}}
 const complete=Object.values(coverage).every(x=>x.complete);
 return {generatedAt:new Date().toISOString(),complete,coverage,counts,warnings,rows};
}
export function buildSearchIndex(report){
 if(!report?.coverage?.all?.complete||!Array.isArray(report.rows))return null;
 const entries=report.rows.filter(r=>r.app&&r.valid).map(r=>({...r.app,featuredWeight:r.featuredWeight,hasActions:r.hasActions,hasTriggers:r.hasTriggers,setupFields:r.setupFields}));
 const prepared=entries.map(app=>({app,name:normalized(app.name),slug:normalized(app.slug),nameKey:compact(app.name),slugKey:compact(app.slug),body:normalized([app.description,...(app.categories||[])].join(' '))}));
 return {entries,search(q='',category='',offset=0,limit=36){
  const rawQuery=String(q||'').trim().toLowerCase(),term=normalized(q),key=compact(q),words=term.split(' ').filter(Boolean);
  let results=[];
  for(const item of prepared){
   const a=item.app;if(category&&!(a.categories||[]).includes(category)&&a.category!==category)continue;
   let score=0;
   if(term){
    if(item.app.slug.toLowerCase()===rawQuery)score=120;
    else if(item.app.name.toLowerCase()===rawQuery)score=110;
    else if(item.slugKey===key)score=100;
    else if(item.nameKey===key)score=90;
    else if(item.name.startsWith(term)||item.slug.startsWith(term))score=70;
    else if(item.nameKey.includes(key)||item.slugKey.includes(key))score=50;
    else if(words.every(w=>[item.name,item.slug,item.body].some(v=>v.includes(w))))score=10;
    else continue;
   }
   results.push({app:a,score});
  }
  results.sort((a,b)=>b.score-a.score||b.app.featuredWeight-a.app.featuredWeight||a.app.name.localeCompare(b.app.name)||a.app.slug.localeCompare(b.app.slug));
  return {entries:results.slice(offset,offset+limit).map(x=>x.app),total:results.length,next:offset+limit<results.length?'catalog:'+String(offset+limit):null};
 }};
}
export async function verifySearchCoverage(report,index){
 if(!index)return {tested:0,found:0,missing:[],namesTested:0,namesFound:0,missingNames:[],invalid:[]};
 let found=0,n=0,namesFound=0;const missing=[],missingNames=[],invalid=report.rows.filter(r=>!r.valid).map(r=>({slug:r.slug,name:r.name}));
 for(const row of report.rows.filter(x=>x.valid)){
  // The same normalization and ranking used by the public marketplace.
  const result=index.search(row.slug,'',0,36);
  if(result.entries.some(x=>x.slug===row.slug))found++;else missing.push(row.slug);
  const nameResult=index.search(row.name,'',0,36);
  if(nameResult.entries.some(x=>x.slug===row.slug))namesFound++;else missingNames.push({slug:row.slug,name:row.name});
  if(++n%64===0)await new Promise(resolve=>setImmediate(resolve));
 }
 return {tested:n,found,missing,namesTested:n,namesFound,missingNames,invalid};
}
export function auditCSV(report){
 const quote=value=>{let v=String(value??'');if(/^[=+\-@\t\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'};
 const cols=['App','Registry slug','Category','Authentication type','Authentication assessment','OAuth client metadata listed','Setup field count','Has registered actions','Has registered triggers','Searchable registry entry','Live OAuth test'];
 return [cols,...report.rows.map(r=>[r.name,r.slug,r.category,r.authType,r.authClass,r.oauthClientListed,r.setupFields,r.hasActions??'unknown',r.hasTriggers??'unknown',r.valid,'Not individually authorized by audit'])].map(r=>r.map(quote).join(',')).join('\r\n');
}
