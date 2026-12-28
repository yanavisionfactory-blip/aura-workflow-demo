// Public catalog assets only. Never use user-supplied image hosts or credentials.
export function safeLogoUrl(value){
 if(typeof value!=='string'||value.length>280)return null;
 try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)return null;
  if(u.hostname==='assets.pipedream.net'&&/^\/s\.v0\/app_[a-zA-Z0-9]+\/logo\/orig$/.test(u.pathname))return u.href;
  if(u.hostname==='logos.composio.dev'&&/^\/api\/[a-zA-Z0-9_-]+$/.test(u.pathname))return u.href;
 }catch{}return null;
}
export const seedLogos=new Map(Object.entries({notion:'app_X7Lhxr',google_sheets:'app_168hvn',slack_v2:'app_M0hv7G',linear:'app_X7Lh0L',gmail:'app_OQYhq7',google_drive:'app_1lxhk1',google_calendar:'app_13Gh2V',supabase:'app_1dBhP3',mysql:'app_1YMhwo',postgresql:'app_1M0hNB',aws:'app_Xe3hD1',sendgrid:'app_XKvh3O'}).map(([k,v])=>[k,'https://assets.pipedream.net/s.v0/'+v+'/logo/orig']));
export async function scanRegistryLogos(fetchPage,onPage=()=>{},pause=0){
 const logos=new Map(),seen=new Set(),cursors=new Set();let after='',expected=null;
 for(let i=0;i<160;i++){
  const d=await fetchPage(new URLSearchParams({limit:'100',sort_key:'name_slug',sort_direction:'asc',...(after?{after}:{})}));
  const rows=d.data||d.apps,meta=d.page_info||d.pageInfo||{};
  if(!Array.isArray(rows))throw Error('Invalid logo catalog response');
  const total=meta.total_count??meta.totalCount;
  if(Number.isInteger(total)){if(expected!==null&&total!==expected)throw Error('Logo catalog changed');expected=total}
  const page=new Map();
  for(const r of rows){const slug=r.name_slug??r.nameSlug;if(typeof slug!=='string'||!slug||seen.has(slug))throw Error('Duplicate or invalid app slug');seen.add(slug);const logo=safeLogoUrl(r.img_src??r.imgSrc);if(logo){logos.set(slug,logo);page.set(slug,logo)}}
  onPage(page);
  const next=meta.end_cursor||meta.endCursor;
  if(expected!==null&&seen.size===expected||expected===null&&!next)return logos;
  if(!rows.length||!next||cursors.has(next))throw Error('Incomplete logo catalog');
  cursors.add(next);after=next;
  if(pause)await new Promise(r=>setTimeout(r,pause));
 }
 throw Error('Logo catalog pagination limit exceeded');
}
