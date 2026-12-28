// Conservative catalog matching: never infer OAuth from a similar product name or missing setup.
const id=/^[a-z0-9][a-z0-9_-]{0,159}$/i;
const norm=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g,'');
const mcpBase=s=>String(s||'').replace(/\s*\(MCP(?: OAuth| EU| US)?\)\s*$/i,'').replace(/[-_ ]mcp(?:[-_ ](?:oauth|eu|us))?$/i,'');
// DCR explicitly documented in provider guides, not inferred merely from the MCP label.
export const documentedDcr=new Set('canva-mcp attio-mcp digits-mcp linear-mcp neon-mcp scrollstash-mcp aggregate-mcp cloudflare-mcp pleo-mcp dualentry-mcp pandadoc-mcp clay-mcp metaview-mcp wispr-flow-mcp hail-mcp notion-mcp inboxapp-mcp superhuman-mcp attentive-mcp sentry-mcp circleback-mcp faraday-mcp wordpress-mcp crustdata-mcp spotdraft-mcp productnow-mcp shuffle-mcp braze-mcp sanity-mcp fuse-mcp famulor-mcp paximal-mcp supabase-mcp-oauth netlify-mcp airtable-mcp amplitude-mcp amplitude-mcp-eu dropbox-mcp granola-mcp hex-mcp monday-mcp raindrop-mcp'.split(' '));
const aliases={googlemail:'gmail',githubuseroauth:'github',jiraoauth:'jira',slackv2:'slack',wordpresscom:'wordpress'};
const canon=s=>{const k=norm(s);return aliases[k]||k};
export function nangoEntry(raw,registration={}){
 const provider=String(raw?.name||'');if(!id.test(provider)||!raw.display_name)return null;
 const name=String(raw.display_name).slice(0,160),auth=String(raw.auth_mode||'').slice(0,50),setup=String(raw.setup?.type||'unknown');
 const oauth=/oauth|^app$/i.test(auth)&&!/client.?cred/i.test(auth),credential=/key|basic|token|password|jwt|bearer|signature|custom/i.test(auth),mcp=/mcp/i.test(provider)||/\(mcp/i.test(name);
 let mode='unknown';
 if(setup==='nango-managed-app'&&oauth)mode='managed_oauth';
 else if(setup==='none'&&oauth&&(registration.client_registration==='dynamic'||documentedDcr.has(provider)))mode='documented_dcr';
 else if(setup==='none'&&oauth&&mcp)mode='automatic_oauth_candidate';
 else if(setup==='none'&&credential)mode='user_credentials';
 else if(setup==='required')mode='developer_setup';
 else if(setup==='none'&&/^(?:none|no_auth|unauthenticated)$/i.test(auth))mode='no_auth';
 return {provider,name,auth,setup,mode,mcp,category:String(raw.categories?.[0]||'Marketplace').slice(0,80),toolCount:Number(raw.function_counts?.tool)||0,docs:'https://www.nango.dev/docs/api-integrations/'+provider};
}
export async function scanNango(fetchPage,onProgress=()=>{},registrationByProvider=new Map()){
 const entries=new Map();let expected=null,pages=0,warnings=[];
 for(let page=0;page<100;page++){
  const res=await fetchPage(new URLSearchParams({page:String(page),limit:'100'}));pages++;
  if(!Array.isArray(res.data)||!Number.isInteger(res.pagination?.total)){warnings.push('Invalid Nango catalog pagination');break}
  if(expected!==null&&expected!==res.pagination.total)warnings.push('Nango total changed during scan');expected=res.pagination.total;
  for(const raw of res.data){const a=nangoEntry(raw,registrationByProvider.get(raw.name));if(a){if(entries.has(a.provider))warnings.push('Duplicate Nango provider: '+a.provider);entries.set(a.provider,a)}else warnings.push('Invalid Nango entry')}
  onProgress({collected:entries.size,expected,pages});if(entries.size===expected)break;if(!res.data.length)break;
 }
 return {generatedAt:new Date().toISOString(),entries:[...entries.values()],expected,pages,complete:entries.size===expected&&!warnings.length,warnings:warnings.slice(0,20)};
}
export function reconcile(pdRows,ng){
 const byKey=new Map();for(const p of ng.entries){for(const k of new Set([canon(p.provider),canon(p.name),...(p.mcp?[canon(mcpBase(p.provider)),canon(mcpBase(p.name))]:[])])){if(!k)continue;if(!byKey.has(k))byKey.set(k,[]);byKey.get(k).push(p)}}
 const counts={matched:0,documentedDcr:0,managedOAuth:0,automaticOAuthCandidate:0,eitherKeyless:0,nangoCredentials:0,pipedreamCredentialsWithKeyless:0,unmatched:0,onlyDeveloperSetup:0};
 const rows=pdRows.map(r=>{const matches=[...new Map([...(byKey.get(canon(r.slug))||[]),...(byKey.get(canon(r.name))||[])].map(p=>[p.provider,p])).values()];const modes=new Set(matches.map(x=>x.mode));const dcr=modes.has('documented_dcr'),managed=modes.has('managed_oauth'),candidate=modes.has('automatic_oauth_candidate');
 if(matches.length)counts.matched++;else counts.unmatched++;if(dcr)counts.documentedDcr++;if(managed)counts.managedOAuth++;if(candidate)counts.automaticOAuthCandidate++;if(dcr||managed)counts.eitherKeyless++;if(modes.has('user_credentials'))counts.nangoCredentials++;if(r.authClass==='credentials_required'&&(dcr||managed))counts.pipedreamCredentialsWithKeyless++;if(modes.size===1&&modes.has('developer_setup'))counts.onlyDeveloperSetup++;
 const preferred=matches.filter(p=>p.mode==='documented_dcr'||p.mode==='managed_oauth').sort((a,b)=>(a.mode==='documented_dcr'?0:1)-(b.mode==='documented_dcr'?0:1)||b.toolCount-a.toolCount||a.provider.localeCompare(b.provider))[0]||null;
 return {slug:r.slug,name:r.name,pipedreamAuth:r.authClass,matches,preferred};});
 // Include distinct instant-setup products absent from the Pipedream index.
 const represented=new Set(rows.flatMap(r=>r.matches.map(p=>p.provider)));
 const productKeys=new Set(pdRows.flatMap(r=>[canon(r.slug),canon(r.name)]));
 const groups=new Map();
 for(const p of ng.entries){
  if(represented.has(p.provider)||!['documented_dcr','managed_oauth'].includes(p.mode))continue;
  const key=canon(mcpBase(p.name));if(!key||productKeys.has(key))continue;
  if(!groups.has(key))groups.set(key,[]);groups.get(key).push(p);
 }
 const additionalRows=[...groups.values()].map(matches=>{
  matches.sort((a,b)=>(a.mode==='documented_dcr'?0:1)-(b.mode==='documented_dcr'?0:1)||b.toolCount-a.toolCount||a.provider.localeCompare(b.provider));
  const preferred=matches[0],name=mcpBase(preferred.name),slug='nango_'+preferred.provider.replace(/-/g,'_');
  return {slug,name,pipedreamAuth:'not_listed',matches,preferred,category:preferred.category||'Marketplace'};
 });
 counts.additionalKeyless=additionalRows.length;counts.totalKeyless=counts.eitherKeyless+additionalRows.length;
 return {additionalRows,generatedAt:ng.generatedAt,complete:ng.complete,nangoTotal:ng.entries.length,expected:ng.expected,marketplaceTotal:pdRows.length,counts,warnings:ng.warnings,rows};
}
