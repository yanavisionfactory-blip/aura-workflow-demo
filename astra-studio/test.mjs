import test from 'node:test';
import {scanRegistry,buildSearchIndex,verifySearchCoverage,auditCSV} from './catalog-audit.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const cwd=new URL('.',import.meta.url);
async function start(data,port,extra={},args=[]){
 const proc=spawn(process.execPath,[...args,'server.mjs'],{cwd,env:{...process.env,ASTRA_DATA_DIR:data,PORT:String(port),ASTRA_SESSION_SECRET:'test-secret',ASTRA_DISABLE_CATALOG_AUDIT:'true',OPENAI_API_KEY:'',GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:'',ASTRA_PUBLIC_ORIGIN:'',ASTRA_ALLOW_PUBLIC_SIGNIN:'false',...extra},stdio:'ignore'});
 const base='http://127.0.0.1:'+port;for(let i=0;i<50;i++){try{if((await fetch(base+'/health')).ok)return {proc,base}}catch{}await wait(100)}proc.kill();throw Error('Test server failed to start');
}
function client(base){
 let cookie='';
 return async (p,body,redirect='manual')=>{const res=await fetch(base+p,{redirect,headers:{cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0];let data;try{data=await res.json()}catch{}return {status:res.status,data,location:res.headers.get('location')}};
}
async function poll(call,r,status){for(let i=0;i<60&&r.status!==status;i++){await wait(100);r=(await call('/api/runs/'+r.id)).data}return r}
test('anonymous demo: plan then preview, no live writes; legacy code disabled',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-demo-test-'));const {proc,base}=await start(data,18973);try{
  const call=client(base);assert.equal((await call('/api/state')).data.live,false);
  assert.equal((await call('/api/unlock',{code:'obsolete'})).status,410);assert.equal((await call('/api/connect',{provider:'pipedream',slug:'gmail'})).status,401);
  let {data:r}=await call('/api/runs',{prompt:'Send an email to alex@example.com about the project'});
  assert.equal(r.status,'plan');assert.equal(r.steps[0].preview,null);
  r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;r=await poll(call,r,'approval');
  assert.equal(r.status,'approval');assert.equal(r.steps[0].preview.to,'alex@example.com');
  r=(await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'edited@example.com',subject:'Edited subject',body:'Edited body'}})).data;r=await poll(call,r,'completed');
  assert.equal(r.steps[0].output.simulated,true);assert.equal(r.steps[0].preview.subject,'Edited subject');
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});
test('Google OIDC, Nango-first multi-tool execution, Pipedream fallback, and external action gate (mock providers)',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-oidc-test-')),stub=path.join(data,'mock.mjs');
 const managed={provider:'google-mail',name:'Gmail',mode:'managed_oauth'},dcr={provider:'notion-mcp',name:'Notion (MCP)',mode:'documented_dcr'};
 await writeFile(path.join(data,'nango-audit-v3.json'),JSON.stringify({complete:true,rows:[{slug:'gmail',name:'Gmail',matches:[managed],preferred:managed},{slug:'notion',name:'Notion',matches:[dcr],preferred:dcr}],additionalRows:[]}));
 await writeFile(stub,`
 import crypto from 'node:crypto';import fs from 'node:fs';
 const pair=crypto.generateKeyPairSync('rsa',{modulusLength:2048});const pub=pair.publicKey.export({format:'jwk'});pub.kid='test-key';pub.alg='RS256';
 const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const original=globalThis.fetch;
 const ownerId='astra-studio-u-'+crypto.createHash('sha256').update('google:user-one:test-secret').digest('hex');
 const integrations=[{unique_key:'google-mail',provider:'google-mail',display_name:'Gmail'},{unique_key:'slack',provider:'slack'}];
 const respond=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
 globalThis.fetch=async (url,opt={})=>{
  const u=String(url);
  if(u.includes('oauth2.googleapis.com/token')){const p=opt.body;const code=JSON.parse(Buffer.from(p.get('code'),'base64url').toString());const n=Math.floor(Date.now()/1000);
   if(!p.get('code_verifier')||p.get('client_id')!=='google-test')throw Error('Missing PKCE');
   const body={sub:code.user||'user-one',email:code.email||'tester@example.com',email_verified:!code.unverified,name:'Test Owner',iss:'https://accounts.google.com',aud:'google-test',iat:n,exp:n+600,nonce:code.nonce};
   const header=b({alg:'RS256',kid:'test-key'}),payload=b(body),sig=crypto.sign('RSA-SHA256',Buffer.from(header+'.'+payload),pair.privateKey).toString('base64url');return respond({id_token:header+'.'+payload+'.'+sig});
  }
  if(u.includes('googleapis.com/oauth2/v3/certs'))return respond({keys:[pub]});
  if(u.includes('api.openai.com')){const request=JSON.parse(opt.body);if(request.model!=='gpt-6.2-astra'||request.reasoning_effort!=='medium')throw Error('Wrong model');const sys=request.messages[0].content,input=JSON.parse(request.messages[1].content);let content;
   if(sys.includes('selecting relevant applications')){if(input.goal.includes('dynamic')){if(!input.selectedApps.some(x=>x.slug==='linear'))throw Error('Selected app missing from discovery');content={apps:['Notion'],actionSearch:[]};}else content={apps:['Gmail','GitHub'],actionSearch:[]};}
   else if(sys.includes('workflow planner')&&input.goal.includes('dynamic')){if(!input.selectedApps.some(x=>x.slug==='linear'))throw Error('Selected app missing from plan');if(!input.operations.some(x=>x.title==='List Pages')||!input.operations.some(x=>x.title==='Create Issue'))throw Error('Missing discovered operations');content={name:'Dynamic cross-app test',interpretation:'Read Notion and create Linear issue with approval',steps:[{op:'pd:notion-list-pages',title:'Read Notion pages',instruction:'Get project details'},{op:'pd:linear-create-issue',title:'Create Linear issue',instruction:'Create from actual prior result'},{op:'astra.compose',title:'Summarize result',instruction:'Summarize actual outcome'}]};}
   else if(sys.includes('independent execution-verification reviewer')){if(request.response_format.type!=='json_schema'||!input.allowedPaths.length||!input.data)throw Error('Missing independent evidence verification');content={verdict:'satisfied',reason:'matches_request',evidencePaths:input.allowedPaths.slice(0,1)}}
   else if(sys.includes('preparing exact action parameters')){if(input.action==='List Pages')content={parameters:{limit:2}};else {if(input.previous?.[0]?.output?.data?.result?.[0]?.id!=='page-real-1')throw Error('Earlier data did not reach later step');content={parameters:{title:'Follow up on '+input.previous[0].output.data.result[0].name,description:'Use source '+input.previous[0].output.data.result[0].id,priority:2,tags:['test']}};}}
   else content=sys.includes('workflow planner')?{name:'Workspace verification',interpretation:'Verify two tools, summarize and post only after approval',steps:[{op:'gmail.profile',title:'Check Gmail',instruction:'Verify profile without messages'},{op:'github.profile',title:'Check GitHub',instruction:'Verify account'},{op:'astra.compose',title:'Summarize',instruction:'Combine the checks'},{op:'slack.post',title:'Post as approved',instruction:'Post verification to test channel' }]}:sys.includes('proposed action')?{channel:'C_TEST',text:'Approved test summary'}:{title:'Read result',body:'Verified '+(input.data?.login||input.data?.verified||'summary')};
   return respond({choices:[{message:{content:JSON.stringify(content)}}]})}
  if(u.includes('pipedream.com/v1/oauth/token'))return respond({access_token:'mock',expires_in:3600});
  if(u.includes('/accounts'))return respond({data:[{id:'apn_mock',healthy:true,app:{name_slug:'gmail',name:'Gmail'}},{id:'github-pd',healthy:true,app:{name_slug:'github',name:'GitHub'}},{id:'apn_notion',healthy:true,app:{name_slug:'notion',name:'Notion'}},{id:'apn_linear',healthy:true,app:{name_slug:'linear',name:'Linear'}}].map(x=>({...x,external_id:ownerId}))});
  const apps=[{name_slug:'gmail',name:'Gmail',auth_type:'oauth',categories:['Email']},{name_slug:'notion',name:'Notion',auth_type:'oauth',categories:['Productivity']},{name_slug:'linear',name:'Linear',auth_type:'oauth',categories:['Project Management']},{name_slug:'github',name:'GitHub',auth_type:'oauth',categories:['Development']},{name_slug:'figma',name:'Figma',auth_type:'oauth',categories:['Design']},{name_slug:'slack_v2',name:'Slack',auth_type:'oauth',categories:['Communication']},{name_slug:'rare_app',name:'Rare App',auth_type:'oauth',categories:['Productivity'],noActions:true},{name_slug:'public_app',name:'Public App',auth_type:'none',categories:['Developer Tools']},{name_slug:'google_sheets',name:'Google Sheets',auth_type:'oauth',categories:['Productivity']}];
  if(u.includes('/v1/connect/apps/'))return respond({data:apps.find(x=>x.name_slug===u.split('/').at(-1))});
  if(u.includes('/v1/connect/apps?')){const query=new URL(u).searchParams,q=query.get('q'),category=query.get('category_name'),after=query.get('after'),only=query.get('has_actions')==='true';
   const matches=apps.filter(x=>(!q||x.name.toLowerCase().includes(q.toLowerCase())||x.name_slug.includes(q.toLowerCase()))&&(!category||x.categories.includes(category))&&(!only||!x.noActions));
   const entries=after?[...matches].reverse().slice(0,1):q||category?matches:matches.filter(x=>x.name_slug!=='rare_app');
   return respond({data:entries,page_info:{total_count:q||category?matches.length:5000,end_cursor:after?null:'next-page'}})}
  if(u.includes('/actions?')){const app=new URL(u).searchParams.get('app');let items=[];if(app==='notion')items=[{key:'notion-list-pages',name:'List Pages',version:'1.0.0',description:'Read project pages',annotations:{readOnlyHint:true},configurable_props:[{name:'notion',type:'app',app:'notion'},{name:'limit',type:'integer'}]}];if(app==='linear')items=[{key:'linear-create-issue',name:'Create Issue',version:'1.1.0',description:'Create an issue',annotations:{readOnlyHint:false},configurable_props:[{name:'linear',type:'app',app:'linear'},{name:'title',type:'string'},{name:'description',type:'string'},{name:'priority',type:'integer'},{name:'tags',type:'string[]',optional:true}]},{key:'linear-get-issue',name:'Get Issue',version:'1.0.0',description:'Read an existing issue',annotations:{readOnlyHint:true},configurable_props:[{name:'linear',type:'app',app:'linear'},{name:'issue_id',type:'string'}]}];return respond({data:items});}
  if(u.endsWith('/actions/run')){const p=JSON.parse(opt.body);if(!p.external_user_id.startsWith('astra-studio-u-'))throw Error('Missing user scoping');fs.appendFileSync(process.env.ASTRA_DATA_DIR+'/dynamic.log',JSON.stringify(p)+'\\n');
   if(p.id==='notion-list-pages'){if(p.configured_props.notion.authProvisionId!=='apn_notion'||p.configured_props.limit!==2)throw Error('Bad read account or type');return respond({ret:[{id:'page-real-1',name:'Project Apollo',text:'Project Apollo: follow-up required.',access_token:'MUST_NOT_LEAK'}],exports:{}})}
   if(p.id==='linear-create-issue'){if(p.configured_props.linear.authProvisionId!=='apn_linear'||p.configured_props.priority!==2||!Array.isArray(p.configured_props.tags))throw Error('Bad write account or typed value');const {linear,...payload}=p.configured_props;fs.writeFileSync(process.env.ASTRA_DATA_DIR+'/issue.json',JSON.stringify({id:'issue-real-1',...payload}));return respond({ret:{id:'issue-real-1',title:p.configured_props.title},exports:{}})}if(p.id==='linear-get-issue'){if(p.configured_props.issue_id!=='issue-real-1')throw Error('Wrong issue ID');return respond({ret:JSON.parse(fs.readFileSync(process.env.ASTRA_DATA_DIR+'/issue.json')),exports:{}})}throw Error('Unknown action');}

  if(u.includes('api.nango.dev/connections?')){const id=ownerId;return respond({connections:[{connection_id:'ng-mock',provider:'google-mail',provider_config_key:'google-mail',tags:{end_user_id:id}},{connection_id:'slack-ng',provider:'slack',provider_config_key:'slack',tags:{end_user_id:id}},{connection_id:'unowned',provider:'gmail',provider_config_key:'gmail',tags:{end_user_id:'someone-else'}},...(fs.existsSync(process.env.ASTRA_DATA_DIR+'/second-gmail')?[{connection_id:'ng-second',provider:'google-mail',provider_config_key:'google-mail',tags:{end_user_id:id}}]:[])]})}
  if(u.endsWith('api.nango.dev/integrations')){if(opt.method==='POST'){const p=JSON.parse(opt.body);if(p.provider!=='notion-mcp'||p.unique_key!=='notion-mcp')throw Error('Unexpected provisioned integration');integrations.push({unique_key:p.unique_key,provider:p.provider});return respond({data:{unique_key:p.unique_key}})}return respond({data:integrations});}
  if(u.includes('api.nango.dev/connect/sessions')){if(fs.existsSync(process.env.ASTRA_DATA_DIR+'/cap-connect'))return new Response(JSON.stringify({error:{code:'resource_capped',message:'Reached maximum number of allowed connections.'}}),{status:400});const p=JSON.parse(opt.body);if(p.allowed_integrations.length!==1||!p.tags.end_user_id.startsWith('astra-studio-u-'))throw Error('Connection session not pinned');fs.appendFileSync(process.env.ASTRA_DATA_DIR+'/connect.log',JSON.stringify(p)+'\\n');return respond({data:{connect_link:'https://connect.nango.dev/test-link'}});}
  if(u.includes('/tokens')){const p=JSON.parse(opt.body);if(!p.external_user_id.startsWith('astra-studio-u-')||p.scope!=='connect:accounts:write'||!p.app_id||p.oauth_app_id||p.expires_in!==900)throw Error('Connect token scope is wrong');
   const success=new URL(p.success_redirect_uri),error=new URL(p.error_redirect_uri);if(success.origin!=='https://astra.example.com'||success.searchParams.get('connect_return')!=='success'||error.searchParams.get('connect_return')!=='error'||success.searchParams.get('connect_attempt')!==error.searchParams.get('connect_attempt'))throw Error('Invalid return callback');
   return respond({connect_link_url:'https://pipedream.com/_static/connect?token=test'})}
  if(u.includes('/proxy/')){const provider=u.includes('api.nango.dev')?'nango':'pipedream';if(opt.method==='POST'){const payload=JSON.parse(opt.body);fs.appendFileSync(process.env.ASTRA_DATA_DIR+'/writes.log',JSON.stringify({provider,payload})+'\\n');return respond({ok:true,ts:'mock-receipt'});}if(u.includes('gmail/v1/users/me/profile'))return respond({messagesTotal:12,threadsTotal:10});if(provider==='pipedream')return respond({login:'mock-user'});throw Error('Unexpected mocked endpoint: '+u);}
  return original(url,opt);
 };
 `);
 const {proc,base}=await start(data,18974,{GOOGLE_CLIENT_ID:'google-test',GOOGLE_CLIENT_SECRET:'google-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock-openai',ASTRA_FOUNDER_EMAIL:'other@example.com',ASTRA_MODEL_CALLS_PER_USER_DAY:'1',PIPEDREAM_CLIENT_ID:'pd-id',PIPEDREAM_CLIENT_SECRET:'pd-secret',PIPEDREAM_PROJECT_ID:'pd-prj',NANGO_API_KEY:'ng-key'},['--import',stub]);
 try{
  const call=client(base);let state=(await call('/api/state')).data;assert.equal(state.liveReady,true);assert.equal(state.live,false);
  const start=await call('/api/auth/google/start');assert.equal(start.status,303);let u=new URL(start.location);assert.equal(u.hostname,'accounts.google.com');assert.equal(u.searchParams.get('code_challenge_method'),'S256');assert.ok(u.searchParams.get('nonce'));assert.equal(u.searchParams.get('scope'),'openid email profile');
  assert.match((await call('/api/auth/google/callback?state=bad&code=bad')).location,/auth_error/);assert.equal((await call('/api/state')).data.live,false);
  async function login(c,user,email,params='',expected='/'){const init=await c('/api/auth/google/start'+params),q=new URL(init.location).searchParams;const code=Buffer.from(JSON.stringify({nonce:q.get('nonce'),user,email})).toString('base64url');const cb=await c('/api/auth/google/callback?'+new URLSearchParams({state:q.get('state'),code}));assert.equal(cb.location,expected);return (await c('/api/state')).data}
  state=await login(call,'user-one','tester@example.com','?next=market&app=canva','/?view=market&app=canva');assert.equal(state.live,true);assert.equal(state.user.email,'tester@example.com');assert.equal(state.credits.available,50);assert.equal(state.credits.founder,false);assert.ok(!Object.hasOwn(state,'model'));assert.ok(!Object.hasOwn(state,'providers'));
  const accounts=(await call('/api/connections')).data.list;assert.equal(accounts.length,6);assert.equal(accounts[0].provider,'nango');assert.ok(accounts.some(x=>x.slug==='gmail'&&x.configKey==='google-mail'));assert.ok(!accounts.some(x=>x.id==='unowned'));
  const guest=client(base);const publicSearch=(await guest('/api/catalog?q=Rare%20App')).data;assert.equal(publicSearch.dynamic,true);assert.equal(publicSearch.entries[0].slug,'rare_app');assert.equal((await guest('/api/connect',{provider:'pipedream',slug:'rare_app'})).status,401);assert.deepEqual((await guest('/api/connections')).data.list,[]);
  const search=(await call('/api/catalog?q=Rare%20App')).data;assert.equal(search.entries[0].slug,'rare_app');assert.equal(search.total,1);
  const aliased=(await call('/api/catalog?q=gsheets')).data;assert.equal(aliased.entries[0].slug,'google_sheets');
  const filtered=(await call('/api/catalog?category=Communication')).data;assert.equal(filtered.entries[0].slug,'slack_v2');assert.equal(filtered.entries[0].nangoIntegrations[0].key,'slack');
  const slack=(await call('/api/catalog?q=Slack')).data.entries;assert.equal(slack.length,1);assert.equal(slack[0].nangoIntegrations[0].key,'slack');
  const page=(await call('/api/catalog?after=next-page')).data;assert.equal(page.next,null);assert.ok(page.entries.length);
  const noAuth=(await call('/api/catalog?q=Public%20App')).data.entries[0];assert.equal(noAuth.noAuth,true);assert.equal(noAuth.pipedream,false);assert.equal((await call('/api/connect',{slug:'public_app'})).status,400);
  assert.equal((await call('/api/connect',{slug:'not-in-registry'})).status,400);
  const rareLink=(await call('/api/connect',{slug:'rare_app'})).data;assert.equal(new URL(rareLink.url).searchParams.get('app'),'rare_app');assert.match(rareLink.attempt,/^[a-f0-9-]{36}$/);
  const market=(await call('/api/catalog')).data;assert.equal(market.dynamic,true);assert.equal(market.total,5000);assert.ok(market.next);const catalog=market.entries;assert.equal(catalog.find(x=>x.slug==='gmail').nangoIntegrations[0].key,'google-mail');assert.ok(catalog.some(x=>x.slug==='figma'));assert.equal((await call('/api/catalog?q=Linear')).data.entries.find(x=>x.slug==='linear').name,'Linear');assert.equal((await call('/api/tools?slug=notion')).data.actions[0].write,false);
  assert.equal((await call('/api/connect',{provider:'pipedream',slug:'gmail'})).status,400);assert.match((await call('/api/connect',{slug:'gmail'})).data.url,/nango.dev/);assert.equal((await call('/api/connect',{provider:'nango',slug:'gmail',integration:'slack'})).status,400);
  // Nango defaults pin the audited route rather than a Pipedream app or
  // browser-supplied integration; missing config is provisioned on demand.
  const gmailDefault=(await call('/api/catalog?q=Gmail')).data.entries.find(x=>x.slug==='gmail');
  assert.equal(gmailDefault.preferredProvider,'nango');assert.equal(gmailDefault.preferredNangoIntegration,'google-mail');
  const notionDefault=(await call('/api/catalog?q=Notion')).data.entries.find(x=>x.slug==='notion');
  assert.equal(notionDefault.preferredNangoIntegration,'auto:notion-mcp');
  const route=await call('/api/connect',{slug:'notion'});
  assert.equal(route.status,200);assert.equal(route.data.integration,'notion-mcp');assert.equal(route.data.provider,'nango');
  assert.equal((await call('/api/connect',{slug:'gmail'})).data.integration,'google-mail');
  assert.equal((await call('/api/connect',{slug:'gmail',provider:'nango-default',integration:'slack'})).status,400);
  assert.equal((await call('/api/connect',{slug:'rare_app',provider:'nango-default'})).status,400);
  const sessions=(await readFile(path.join(data,'connect.log'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(sessions.at(-2).allowed_integrations,['notion-mcp']);assert.deepEqual(sessions.at(-1).allowed_integrations,['google-mail']);
  await writeFile(path.join(data,'cap-connect'),'1');
  const capped=await call('/api/connect',{slug:'notion'});
  assert.equal(capped.status,503);assert.match(capped.data.error,/New connections for this app are temporarily unavailable/);assert.equal((await call('/api/connections')).data.list.length,6);
  await rm(path.join(data,'cap-connect'));

  assert.equal((await call('/api/qa-test',{provider:'nango'})).status,410);
  let r=(await call('/api/runs',{prompt:'Check Gmail and GitHub, summarize, then post to Slack after approval'})).data;
  assert.equal(r.status,'plan');assert.equal(r.creditQuote,11);assert.equal(r.creditBalance.available,50);assert.equal(r.steps[0].provider,'nango');assert.equal(r.steps[1].provider,'pipedream');assert.equal(r.steps[3].provider,'nango');assert.ok(r.steps.every(x=>x.preview===null));
  // Connection preflight uses the same account eligibility as execution; it
  // never reserves credits or changes a plan. Duplicate accounts must be chosen.
  const preflight='/api/runs/'+r.id+'/check-plan';
  let check=await call(preflight,{steps:r.steps});assert.equal(check.status,200);assert.deepEqual(check.data.steps.map(x=>x.status),['ready','ready','none','ready']);
  await writeFile(path.join(data,'second-gmail'),'1');
  const unselected=r.steps.map((x,i)=>i===0?{...x,connectionId:null}:x);
  check=await call(preflight,{steps:unselected});assert.equal(check.data.steps[0].status,'choose');assert.deepEqual(check.data.steps[0].accounts.map(a=>a.id),['ng-mock','ng-second']);
  assert.equal((await call('/api/runs/'+r.id+'/approve-plan',{steps:unselected})).status,400);
  const selected=unselected.map((x,i)=>i===0?{...x,connectionId:'ng-second',provider:'nango'}:x);
  check=await call(preflight,{steps:selected});assert.equal(check.data.steps[0].status,'ready');assert.equal(check.data.steps[0].selected.id,'ng-second');
  check=await call(preflight,{steps:unselected.map((x,i)=>i===0?{...x,connectionId:'unowned'}:x)});assert.equal(check.data.steps[0].status,'choose');assert.ok(!check.data.steps[0].accounts.some(x=>x.id==='unowned'));
  check=await call(preflight,{steps:[{op:'calendar.list',title:'Read calendar'}]});assert.equal(check.data.steps[0].status,'connect');
  assert.equal((await call('/api/state')).data.credits.available,50);
  await rm(path.join(data,'second-gmail'));
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{}})).status,400);
  r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;assert.equal(r.status,'running');assert.equal(r.creditCharge,11);assert.equal(r.creditBalance.available,39);r=await poll(call,r,'approval');assert.equal(r.status,'approval');
  assert.deepEqual(r.steps.map(x=>x.status),['completed','completed','completed','approval']);assert.equal(r.steps[0].output.verified,true);assert.equal(r.steps[1].output.verified,true);assert.ok(!Object.hasOwn(r.steps[0].output,'data'));assert.equal(r.steps[3].preview.channel,'C_TEST');
  await assert.rejects(readFile(path.join(data,'writes.log'),'utf8'));
  r=(await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{channel:'C_TEST',text:'Edited approved report'}})).data;r=await poll(call,r,'completed');assert.equal(r.steps[3].output.verified,true);assert.ok(!Object.hasOwn(r.steps[3].output,'receipt'));
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{}})).status,400);
  const writes=(await readFile(path.join(data,'writes.log'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(writes.length,1);assert.equal(writes[0].provider,'nango');assert.equal(writes[0].payload.text,'Edited approved report');
  let dynamic=(await call('/api/runs',{prompt:'dynamic workflow: read Notion project and create an issue in the selected app, then summarize',selectedTools:['linear']})).data;
  assert.equal(dynamic.status,'plan');assert.equal(dynamic.creditQuote,9);assert.equal(dynamic.creditBalance.available,39);assert.deepEqual(dynamic.requestedTools.map(x=>x.slug),['linear']);assert.equal(dynamic.steps[0].op,'pd:notion-list-pages');assert.equal(dynamic.steps[1].provider,'pipedream');assert.equal(dynamic.steps[1].write,true);
  const tampered=dynamic.steps.map(x=>({...x}));tampered[0].op='pd:fake-action';assert.equal((await call('/api/runs/'+dynamic.id+'/approve-plan',{steps:tampered})).status,400);
  const wrongAccount=dynamic.steps.map(x=>({...x}));wrongAccount[1].connectionId='apn_notion';assert.equal((await call('/api/runs/'+dynamic.id+'/approve-plan',{steps:wrongAccount})).status,400);
  dynamic=(await call('/api/runs/'+dynamic.id+'/approve-plan',{steps:dynamic.steps})).data;assert.equal(dynamic.status,'running');assert.equal(dynamic.creditCharge,9);assert.equal(dynamic.creditBalance.available,30);
  dynamic=await poll(call,dynamic,'approval');assert.equal(dynamic.status,'approval');assert.equal(dynamic.steps[0].status,'completed');assert.equal(dynamic.steps[0].output.verified,true);assert.ok(!JSON.stringify(dynamic.steps[0].output).includes('page-real-1'));assert.ok(!Object.hasOwn(dynamic.steps[0].output,'data'));assert.ok(!JSON.stringify(dynamic).includes('MUST_NOT_LEAK'));assert.deepEqual(dynamic.steps[1].preview.tags,['test']);assert.equal(dynamic.steps[1].preview.title,'Follow up on Project Apollo');
  let recorded=(await readFile(path.join(data,'dynamic.log'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(recorded.length,1);assert.equal(recorded[0].id,'notion-list-pages');
  assert.equal((await call('/api/runs/'+dynamic.id+'/approve',{stepId:'2',payload:{...dynamic.steps[1].preview,linear:{authProvisionId:'unauthorized'}}})).status,400);
  assert.equal((await call('/api/runs/'+dynamic.id+'/approve',{stepId:'2',payload:{...dynamic.steps[1].preview,title:''}})).status,400);
  assert.equal(dynamic.steps[1].review.kind,'record');
  assert.equal((await call('/api/runs/'+dynamic.id+'/approve',{stepId:'2',payload:{...dynamic.steps[1].preview,priority:'2',tags:'["test","edited"]'}})).status,400);
  const edited={...dynamic.steps[1].preview,title:'Edited follow-up',priority:2,tags:['test','edited']};
  let saved=(await call('/api/runs/'+dynamic.id+'/save-preview',{stepId:'2',payload:edited})).data;assert.equal(saved.valid,true);assert.equal(saved.run.status,'approval');assert.deepEqual(saved.run.steps[1].preview,edited);
  assert.equal((await readFile(path.join(data,'dynamic.log'),'utf8')).trim().split('\n').length,1);
  dynamic=(await call('/api/runs/'+dynamic.id+'/approve',{stepId:'2',payload:edited})).data;dynamic=await poll(call,dynamic,'completed');
  assert.equal(dynamic.status,'completed');assert.equal(dynamic.creditBalance.available,30);assert.equal(dynamic.steps[1].output.verified,true);assert.ok(!JSON.stringify(dynamic.steps[1].output).includes('issue-real-1'));assert.equal(dynamic.steps[1].output.reviewed.kind,'record');assert.ok(JSON.stringify(dynamic.steps[1].output.reviewed).includes('Edited follow-up'));assert.equal(dynamic.steps[2].status,'completed');
  recorded=(await readFile(path.join(data,'dynamic.log'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(recorded.length,3);assert.equal(recorded[2].id,'linear-get-issue');assert.equal(dynamic.steps[1].output.verificationLevel,'resource_readback');assert.equal(recorded[1].configured_props.title,'Edited follow-up');assert.equal(recorded[1].configured_props.linear.authProvisionId,'apn_linear');assert.deepEqual(recorded[1].configured_props.tags,['test','edited']);
  assert.equal((await call('/api/runs/'+dynamic.id+'/approve',{stepId:'2',payload:{}})).status,400);
  const other=client(base);const founder=await login(other,'user-two','other@example.com','?next=https%3A%2F%2Fevil.example&app=canva');assert.equal(founder.runs.length,0);assert.equal(founder.credits.available,null);assert.equal(founder.credits.unlimited,true);assert.equal(founder.credits.founder,true);assert.deepEqual((await other('/api/connections')).data.list,[]);assert.equal((await other('/api/runs/'+r.id)).status,404);assert.equal((await guest('/api/runs/'+r.id)).status,404);
  assert.equal((await call('/api/auth/logout',{})).data.live,false);assert.equal((await call('/api/state')).data.live,false);
  assert.equal((await login(call,'user-one','tester@example.com')).runs.length,2);assert.equal((await call('/api/connections')).data.list.length,6);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('full directory audit walks every page, reconciles actions/triggers, and verifies each exact registry slug',async()=>{
 const apps=[
 {name_slug:'canva',name:'Canva',auth_type:'oauth',oauth_app_id:'metadata-only',categories:['Design','Productivity'],custom_fields_json:'[]',actions:true,triggers:true},
 {name_slug:'canva_enterprise',name:'Canva Enterprise',auth_type:'oauth',categories:['Design'],actions:true},
 {name_slug:'rare_key_app',name:'Rare Key App',auth_type:'keys',custom_fields_json:JSON.stringify([{label:'API Key',default:'MUST_NOT_LEAK'}]),categories:['Developer Tools'],actions:false,triggers:true},
 {name_slug:'public_tool',name:'Public Tool',auth_type:'none',categories:['Developer Tools']},
 {name_slug:'unclassified',name:'Unclassified',auth_type:null},
 {name_slug:'_0codekit',name:'=Formula',auth_type:'keys',actions:true}
 ];
 const seen=[];
 const fetchPage=async p=>{seen.push(p.toString());let list=apps;if(p.has('has_actions'))list=list.filter(a=>a.actions);if(p.has('has_triggers'))list=list.filter(a=>a.triggers);
  const start=Number(p.get('after')||0),end=Math.min(start+2,list.length);return {data:list.slice(start,end),page_info:{total_count:list.length,end_cursor:end<list.length?String(end):null}}};
 const r=await scanRegistry(fetchPage,{pageSize:2});assert.equal(r.complete,true);assert.equal(r.rows.length,6);assert.deepEqual(r.coverage.all,{collected:6,expected:6,pages:3,complete:true,duplicates:0});assert.equal(r.counts.oauth_client_listed,1);assert.equal(r.counts.oauth_client_not_listed,1);assert.equal(r.counts.credentials_required,2);assert.equal(r.counts.no_account_auth,1);assert.equal(r.counts.unknown,1);assert.equal(r.counts.actions,3);assert.equal(r.counts.triggers,2);assert.ok(seen.some(x=>x.includes('after=2')));
 const idx=buildSearchIndex(r);const coverage=await verifySearchCoverage(r,idx);assert.equal(coverage.found,6);assert.equal(coverage.namesFound,6);assert.equal(coverage.invalid.length,0);assert.equal(idx.search('_0codekit').entries[0].slug,'_0codekit');assert.equal(idx.search('canva_enterprise').entries[0].slug,'canva_enterprise');assert.equal(idx.search('Canva','Productivity').total,1);assert.equal(idx.search('rare key').entries[0].slug,'rare_key_app');assert.equal(idx.search('').total,6);assert.equal(idx.search('','',0,2).next,'catalog:2');
 assert.ok(!JSON.stringify(r).includes('MUST_NOT_LEAK'));assert.ok(!JSON.stringify(r).includes('metadata-only'));assert.match(auditCSV(r),/'=Formula/);
 const partial=await scanRegistry(async p=>({data:apps.slice(0,2),page_info:{total_count:8,end_cursor:'repeated'}}),{pageSize:2});assert.equal(partial.complete,false);assert.equal(buildSearchIndex(partial),null);
});

test('Nango cross-catalog audit keeps documented DCR, managed OAuth, credentials and unknown modes separate',async()=>{
 const {scanNango,reconcile}=await import('./nango-audit.mjs');
 const all=[{name:'canva-mcp',display_name:'Canva (MCP)',auth_mode:'MCP_OAUTH2',setup:{type:'none'}},{name:'canva',display_name:'Canva',auth_mode:'OAUTH2',setup:{type:'required'}},{name:'google-mail',display_name:'Gmail',auth_mode:'OAUTH2',setup:{type:'nango-managed-app',scopes:['mail']}},
 {name:'rare-key',display_name:'Rare Key',auth_mode:'API_KEY',setup:{type:'none'}},{name:'not-verified-mcp',display_name:'Not Verified (MCP)',auth_mode:'OAUTH2',setup:{type:'none'}},
 ...Array.from({length:100},(_,i)=>({name:'extra-'+i,display_name:'Extra '+i,auth_mode:'API_KEY',setup:{type:'none'}}))];
 const n=await scanNango(async p=>({data:all.slice(+p.get('page')*100,(+p.get('page')+1)*100),pagination:{total:all.length}}));
 assert.equal(n.complete,true);assert.equal(n.pages,2);
 const report=reconcile([{slug:'canva',name:'Canva',authClass:'credentials_required'},{slug:'gmail',name:'Gmail'},{slug:'rare_key',name:'Rare Key'},{slug:'not_verified',name:'Not Verified'},{slug:'canva_enterprise',name:'Canva Enterprise'}],n);
 assert.equal(report.counts.documentedDcr,1);assert.equal(report.counts.managedOAuth,1);assert.equal(report.counts.eitherKeyless,2);assert.equal(report.counts.nangoCredentials,1);assert.equal(report.counts.automaticOAuthCandidate,1);assert.equal(report.counts.pipedreamCredentialsWithKeyless,1);assert.equal(report.rows[0].preferred.provider,'canva-mcp');assert.equal(report.rows[3].preferred,null);assert.equal(report.rows[4].matches.length,0);
 assert.ok(!JSON.stringify(n).includes('"scopes"'));
});

test('Nango dynamic discovery and exact approved scoped MCP calls',async()=>{
 const {discoverNango,executeNango,nangoPayload}=await import('./nango-tools.mjs');
 const a={provider:'nango',configKey:'demo-mcp',id:'owned-account',slug:'demo_mcp',name:'Example'};
 const schema={type:'object',properties:{name:{type:'string',minLength:1},tags:{type:'array',items:{type:'string'}}},required:['name']};
 const item={name:'demo-mcp__create-item',description:'Create item',inputSchema:schema,annotations:{readOnlyHint:false}};
 const read={name:'demo-mcp__list-items',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}};
 let request,closed=0,called=[];
 const ng=async(p,o)=>{if(p==='/sessions'){request=JSON.parse(o.body);assert.deepEqual(request.tenant.connections.pinned,[{integration_id:'demo-mcp',connection_id:'owned-account'}]);assert.equal(request.meta_tools.nango_proxy,false);assert.equal(request.meta_tools.nango_execute,false);return {data:{session_id:'s',session_token:'private-token',mcp_url:'https://api.nango.dev/mcp/session'}}}assert.equal(p,'/sessions/s');closed++;return {}};
 const mock=async(url,o)=>{assert.equal(o.headers.Authorization,'Bearer private-token');const rpc=JSON.parse(o.body);assert.equal(url,'https://api.nango.dev/mcp/session');
  if(rpc.method==='notifications/initialized')return new Response(null,{status:202});
  let result;if(rpc.method==='initialize')result={protocolVersion:'2025-03-26'};
  else if(rpc.method==='tools/list')result={tools:request.meta_tools.nango_tool_search?[{name:'nango_tool_search'}]:[item]};
  else if(rpc.params.name==='nango_tool_search'){result={content:[{type:'text',text:JSON.stringify({results:[{matches:[item,read,{...item,name:'other__create-item'},{...item,name:'demo-mcp__raw-http'}]}]})}]}}
  else{assert.deepEqual(request.toolset,{'demo-mcp':{allow:{tools:['create-item']}}});assert.deepEqual(request.pinned_tools,{'demo-mcp':['create-item']});called.push(rpc.params);result={structuredContent:{id:'real-item',name:rpc.params.arguments.name,access_token:'hidden'}}}
  return new Response(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}),{headers:{'content-type':'application/json'}});
 };
 const options=await discoverNango(ng,a,'create item',['create item'],mock);
 assert.equal(options.length,2);assert.equal(called.length,0);assert.equal(closed,1);
 const create=options.find(x=>x.key==='create-item');assert.equal(create.write,true);assert.equal(options.find(x=>x.key==='list-items').write,false);
 assert.throws(()=>nangoPayload(create,{name:'work',tags:[1]}));assert.throws(()=>nangoPayload(create,{name:'',token:'x'}));
 await assert.rejects(executeNango(ng,create,{name:'edited'}, {...a,configKey:'wrong'},mock));
 const result=await executeNango(ng,create,{name:'edited',tags:['approved']},a,mock);assert.equal(called.length,1);assert.deepEqual(called[0].arguments,{name:'edited',tags:['approved']});assert.equal(result.id,'real-item');assert.ok(!JSON.stringify(result).includes('hidden'));assert.equal(closed,2);
});

test('marketplace adds distinct Nango-only keyless apps rather than claiming every match is keyless',async()=>{
 const {reconcile}=await import('./nango-audit.mjs');
 const p=(provider,name,mode)=>({provider,name,mode,mcp:provider.includes('mcp'),toolCount:1});
 const r=reconcile([{slug:'canva',name:'Canva',authClass:'oauth_client_listed'}],{complete:true,entries:[p('canva-mcp','Canva (MCP)','documented_dcr'),p('unlisted-mcp','Unlisted (MCP)','documented_dcr'),p('unlisted','Unlisted','managed_oauth'),p('key-only','Key Only','user_credentials')]});
 assert.equal(r.counts.eitherKeyless,1);assert.equal(r.counts.additionalKeyless,1);assert.equal(r.counts.totalKeyless,2);assert.equal(r.additionalRows[0].name,'Unlisted');assert.equal(r.additionalRows[0].matches.length,2);
});

test('Nango catalog fallback resolves local references and calls only a named tool on the selected account',async()=>{
 const {discoverNango,executeNango}=await import('./nango-tools.mjs');
 const account={provider:'nango',providerSlug:'google-mail',configKey:'google-mail',id:'verified-mail-account',name:'Gmail',slug:'gmail'};
 const schema={$ref:'#/definitions/Input',definitions:{Input:{type:'object',properties:{name:{type:'string',minLength:1}},required:['name']}}};
 const entry={name:'create-label',enabled:true,source:'tools-catalog'};
 let writes=0,sessions=0,request;
 const ng=async(p,o)=>{if(p==='/sessions'){sessions++;request=JSON.parse(o.body);return {data:{session_id:'s'+sessions,session_token:'server-only',mcp_url:'https://api.nango.dev/mcp/session'}}}
  if(p.startsWith('/sessions/'))return {};
  if(p.startsWith('/integrations/google-mail/functions?'))return {data:[entry]};
  if(p==='/catalog/google-mail/functions/create-label?type=tool')return {data:{type:'tool',name:'create-label',description:'Create a label',meta:{tags:{read_only_hint:'false'}},input_json_schema:schema}};
  if(p==='/connections/verified-mail-account/tools/create-label/calls'){writes++;assert.equal(o.headers['Provider-Config-Key'],'google-mail');assert.ok(o.headers['Nango-Dedup-Key']);assert.deepEqual(JSON.parse(o.body),{input:{name:'AURA-QA'}});return {id:'label-verified',name:'AURA-QA'}}
  throw Error('Unexpected endpoint '+p)
 };
 const fetcher=async(u,o)=>{const call=JSON.parse(o.body);if(call.method==='notifications/initialized')return new Response(null,{status:202});const result=call.method==='initialize'?{protocolVersion:'2025-03-26'}:call.method==='tools/list'?{tools:request.meta_tools.nango_tool_search?[{name:'nango_tool_search'}]:[]}: {structuredContent:{results:[{matches:[{tool:'google-mail__create-label',integration:'google-mail',description:'Create label',input:'compact metadata'}]}]}};return new Response(JSON.stringify({jsonrpc:'2.0',id:call.id,result}),{headers:{'content-type':'application/json'}})};
 const options=await discoverNango(ng,account,'create label',[],fetcher);
 assert.equal(options.length,1);const action=options[0];assert.equal(action.transport,'catalog');assert.equal(action.write,true);assert.equal(writes,0);
 const result=await executeNango(ng,action,{name:'AURA-QA'},account,fetcher);assert.equal(writes,1);assert.equal(result.id,'label-verified');
});

test('Composio catalog chooses only managed OAuth, preserves Nango/other routes, adds distinct apps',async()=>{
 const {scanComposio,reconcileComposio}=await import('./composio.mjs');
 const rows=[{slug:'gmail',name:'Gmail',type:'native',composio_managed_auth_schemes:['OAUTH2'],meta:{tools_count:10}},{slug:'canva',name:'Canva',type:'native',composio_managed_auth_schemes:[],auth_schemes:['OAUTH2']},{slug:'sketch',name:'Sketch',type:'native',composio_managed_auth_schemes:['API_KEY']},{slug:'new_app',name:'New App',type:'native',composio_managed_auth_schemes:['OAuth2']},{slug:'higgsfield_mcp',name:'Higgsfield MCP',type:'native',composio_managed_auth_schemes:['CIMD_OAUTH']},{slug:'dcr_app',name:'DCR App',type:'native',composio_managed_auth_schemes:['DCR_OAUTH']},{slug:'service_only',name:'Service only',type:'native',composio_managed_auth_schemes:['S2S_OAUTH2']}];
 const scan=await scanComposio(async()=>({items:rows,total_items:rows.length}));assert.equal(scan.total,7);
 const result=reconcileComposio([{slug:'gmail',name:'Gmail'},{slug:'canva',name:'Canva'},{slug:'sketch',name:'Sketch'},{slug:'higgsfield_mcp',name:'Higgsfield MCP',valid:false,app:null}],scan);
 assert.equal(result.managedCount,4);assert.equal(result.matched.get('gmail').slug,'gmail');assert.ok(!result.matched.has('canva'));assert.ok(!result.matched.has('sketch'));assert.equal(result.extras[0].slug,'composio_new_app');assert.ok(result.matched.has('composio_higgsfield_mcp'));assert.ok(result.matched.has('composio_dcr_app'));assert.ok(!result.matched.has('service_only'));
});

test('Composio exact managed link and approved tool execution are pinned to the user and account',async()=>{
 const {composioAccounts,openComposio,completeComposio,normalizeComposioTool,composioPayload,executeComposio}=await import('./composio.mjs');
 const requests=[],owner='astra-studio-u-test';
 const cp=async(path,opt={})=>{const b=opt.body?JSON.parse(opt.body):null;requests.push({path,b,method:opt.method});
  if(path.startsWith('/connected_accounts?')){assert.equal(new URL('https://test.example'+path).searchParams.get('user_ids'),owner);return {items:[{id:'ca_owned',user_id:owner,toolkit:{slug:'gmail'},auth_config:{id:'ac_managed'},status:'ACTIVE'},{id:'ca_other',user_id:'other',toolkit:{slug:'gmail'},status:'ACTIVE'},{id:'ca_pend',user_id:owner,toolkit:{slug:'gmail'},status:'INITIALIZING'}]}}
  if(path==='/tool_router/session'){assert.equal(b.user_id,owner);assert.deepEqual(b.toolkits.enable,['gmail']);assert.equal(b.instant,false);assert.equal(b.workbench.enable,false);assert.equal(b.proxy_execute.enable,false);return {session_id:'trs_1'}}
  if(path.startsWith('/auth_configs?'))return {items:[{id:'ac_custom',toolkit:{slug:'gmail'},auth_scheme:'OAUTH2',is_composio_managed:false},{id:'ac_wrong',toolkit:{slug:'canva'},auth_scheme:'OAUTH2',is_composio_managed:true},{id:'ac_managed',toolkit:{slug:'gmail'},auth_scheme:'OAUTH2',is_composio_managed:true}]};
  if(path==='/connected_accounts/link'){assert.equal(b.auth_config_id,'ac_managed');assert.equal(b.user_id,owner);return {redirect_url:'https://connect.composio.dev/link/test',connected_account_id:'ca_new'}}
  if(path==='/connected_accounts/complete_auth'){assert.equal(b.user_id,owner);assert.equal(b.session_uri,'one-time-test');return {connected_account_id:'ca_new',toolkit_slug:'gmail'}}
  if(path.endsWith('/execute')){assert.equal(b.tool_slug,'GMAIL_CREATE_LABEL');assert.equal(b.account,'ca_owned');assert.deepEqual(b.arguments,{name:'approved label'});return {result_type:'completed',data:{id:'label_1',name:'approved label'},log_id:'log_1'}}
  if(opt.method==='DELETE')return {};
  throw Error('Unexpected '+path);
 };
 const accounts=await composioAccounts(cp,owner);assert.equal(accounts.length,1);const a=accounts[0];
 await assert.rejects(()=>openComposio(cp,owner,{slug:'canva',managed:false},'https://example.com/'));
 const link=await openComposio(cp,owner,{slug:'gmail',managed:true},'https://example.com/');assert.equal(link.accountId,'ca_new');assert.match(link.url,/connect.composio.dev/);assert.equal(link.authConfigId,'ac_managed');assert.deepEqual(await completeComposio(cp,owner,{accountId:'ca_new',toolkit:'gmail'},'one-time-test'),{accountId:'ca_new',toolkit:'gmail'});await assert.rejects(()=>completeComposio(cp,owner,{accountId:'ca_wrong',toolkit:'gmail'},'one-time-test'));assert.deepEqual(await completeComposio(cp,owner,[{accountId:'ca_wrong',toolkit:'gmail'},{accountId:'ca_new',toolkit:'gmail'}],'one-time-test'),{accountId:'ca_new',toolkit:'gmail'});
 const raw={slug:'GMAIL_CREATE_LABEL',toolkit:{slug:'gmail'},input_parameters:{type:'object',properties:{name:{type:'string'}},required:['name']},tags:['writeHint']};
 const tool=normalizeComposioTool(raw,a);assert.ok(tool.write);assert.equal(tool.provider,'composio');
 assert.equal(normalizeComposioTool({...raw,slug:'GMAIL_LIST_LABELS',tags:['readOnlyHint']},a).write,false);
 assert.equal(normalizeComposioTool({...raw,slug:'GMAIL_EXECUTE_CODE'},a),null);
 assert.throws(()=>composioPayload(tool,{name:'x',secret:'bad'}));assert.throws(()=>composioPayload(tool,{}));
 assert.equal(requests.filter(r=>r.path.endsWith('/execute')).length,0);
 const result=await executeComposio(cp,owner,tool,{name:'approved label'},a);assert.equal(result.result.id,'label_1');
 const pinned=requests.filter(r=>r.path==='/tool_router/session').at(-1).b;assert.deepEqual(pinned.connected_accounts,{gmail:['ca_owned']});assert.deepEqual(pinned.auth_configs,{gmail:'ac_managed'});assert.deepEqual(pinned.tools,{gmail:{enable:['GMAIL_CREATE_LABEL']}});
 await assert.rejects(()=>executeComposio(cp,owner,tool,{name:'x'},{...a,providerSlug:'slack'}));
 assert.equal(requests.filter(r=>r.path.endsWith('/execute')).length,1);
});

test('marketplace OAuth filters split routes without duplication and preserve search and category',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-oauth-market-'));
 const raw=[{name_slug:'gmail',name:'Gmail',auth_type:'oauth',categories:['Email']},{name_slug:'canva',name:'Canva',auth_type:'oauth',categories:['Design']},{name_slug:'notion',name:'Notion',auth_type:'oauth',categories:['Productivity']},{name_slug:'key_only',name:'Key Only',auth_type:'api_key',categories:['Design']}];
 const {auditEntry}=await import('./catalog-audit.mjs');
 await writeFile(path.join(data,'catalog-audit-v2.json'),JSON.stringify({coverage:{all:{complete:true}},rows:raw.map(auditEntry)}));
 const preferred={provider:'notion-mcp',name:'Notion',mode:'documented_dcr'};
 const gmail={provider:'google-mail',name:'Gmail',mode:'managed_oauth'};
 await writeFile(path.join(data,'nango-audit-v3.json'),JSON.stringify({complete:true,rows:[{slug:'notion',name:'Notion',preferred,matches:[preferred]},{slug:'gmail',name:'Gmail',preferred:gmail,matches:[gmail]}],additionalRows:[]}));
 await writeFile(path.join(data,'composio-catalog-v1.json'),JSON.stringify({complete:true,rows:[{slug:'gmail',name:'Gmail',managed:true,tools:1},{slug:'canva',name:'Canva',managed:true,tools:1},{slug:'key_only',name:'Key Only',managed:false}]}));
 const stub=path.join(data,'mock-composio-route.mjs');
 await writeFile(stub,`
  import assert from 'node:assert/strict';
  const fetchOriginal=globalThis.fetch;
  globalThis.fetch=async(url,opt={})=>{
   const u=new URL(String(url));if(u.hostname==='backend.composio.dev'){
    const body=opt.body?JSON.parse(opt.body):null,reply=data=>new Response(JSON.stringify(data),{status:200});
    if(u.pathname.endsWith('/auth_configs')&&opt.method==='POST'){assert.equal(body.toolkit.slug,'gmail');assert.equal(body.auth_config.type,'use_composio_managed_auth');return reply({toolkit:{slug:'gmail'},auth_config:{id:'ac_test',auth_scheme:'OAUTH2',is_composio_managed:true}})}
    if(u.pathname.endsWith('/auth_configs'))return reply({items:[]});
    if(u.pathname.endsWith('/connected_accounts/link')){assert.equal(body.auth_config_id,'ac_test');assert.ok(body.user_id.startsWith('astra-studio-u-'));assert.equal(new URL(body.callback_url).origin,'https://astra.example.com');return reply({redirect_url:'https://connect.composio.dev/test',connected_account_id:'ca_test'})}
    if(u.pathname.endsWith('/connected_accounts/complete_auth')){assert.ok(body.user_id.startsWith('astra-studio-u-'));assert.equal(body.session_uri,'test-callback-token');return reply({connected_account_id:'ca_test',toolkit_slug:'gmail'})}
   }
   return fetchOriginal(url,opt);
  };`);
 const crypto=await import('node:crypto'),sid=crypto.randomUUID(),workspace='u-'+'a'.repeat(64),email='test@example.com';
 await writeFile(path.join(data,workspace+'.json'),JSON.stringify({id:workspace,user:{email},runs:[]}));
 await writeFile(path.join(data,'auth-'+sid+'.json'),JSON.stringify({workspaceId:workspace,email,expiresAt:Date.now()+600000}));
 const cookie='astra_session='+sid+'.'+crypto.createHmac('sha256','test-secret').update(sid).digest('base64url');
 const {proc,base}=await start(data,18976,{NANGO_API_KEY:'test',COMPOSIO_API_KEY:'test',PIPEDREAM_CLIENT_ID:'test',PIPEDREAM_CLIENT_SECRET:'test',PIPEDREAM_PROJECT_ID:'test',GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true'},['--import',stub]);
 try{
  const call=client(base),all=(await call('/api/catalog')).data,easy=(await call('/api/catalog?auth=easy')).data,cp=(await call('/api/catalog?auth=composio')).data,ng=(await call('/api/catalog?auth=nango')).data;
  assert.equal(all.total,4);assert.deepEqual(easy.oauth,{ready:true,composio:2,nango:1,easy:3,composioAudited:true,nangoAudited:true});
  assert.equal(easy.total,3);assert.equal(new Set(easy.entries.map(x=>x.slug)).size,3);
  assert.equal(cp.total,2);assert.ok(cp.entries.every(x=>x.preferredProvider==='composio'&&x.composioAuthMode==='managed_oauth'));
  assert.equal(ng.total,1);assert.equal(ng.entries[0].slug,'notion');assert.equal(ng.entries[0].preferredProvider,'nango');
  assert.equal((await call('/api/catalog?auth=easy&q=Key%20Only')).data.total,0);
  assert.equal((await call('/api/catalog?auth=composio&q=Canva&category=Design')).data.entries[0].slug,'canva');
  assert.equal((await call('/api/catalog?auth=nango&q=Gmail')).data.total,0);
  const post=body=>fetch(base+'/api/connect',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const route=await post({slug:'gmail'});assert.equal(route.status,200);const linked=await route.json();assert.equal(linked.provider,'composio');
  const complete=body=>fetch(base+'/api/connect/complete',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await complete({attempt:'a'.repeat(36),sessionUri:'test-callback-token'})).status,409);
  assert.equal((await fetch(base+'/api/connect/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({attempt:linked.attempt,sessionUri:'test-callback-token'})})).status,401);
  // Cross-tab recovery does not require untrusted browser attempt metadata.
  const verified=await complete({sessionUri:'test-callback-token'});assert.equal(verified.status,200);const receipt=await verified.json();assert.equal(receipt.verified,true);assert.equal(receipt.accountId,'ca_test');assert.equal(receipt.attempt,linked.attempt);assert.equal(receipt.toolkit,'gmail');
  assert.equal((await complete({attempt:linked.attempt,sessionUri:'test-callback-token'})).status,409);assert.equal((await complete({sessionUri:'test-callback-token'})).status,409);
  assert.equal((await post({slug:'gmail',provider:'nango'})).status,400);
  assert.equal((await post({slug:'gmail',integration:'other'})).status,400);
  const state=await (await fetch(base+'/api/state',{headers:{cookie}})).json();assert.equal(state.user.email,email);assert.ok(!Object.hasOwn(state,'model'));assert.ok(!Object.hasOwn(state,'providers'));
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('managed catalog stays searchable without a completed Pipedream registry',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-composio-only-'));
 await writeFile(path.join(data,'composio-catalog-v1.json'),JSON.stringify({complete:true,rows:[{slug:'pinterest',name:'Pinterest',managed:true,tools:1,managedAuthSchemes:['OAUTH2']},{slug:'pinterest_ads',name:'Pinterest Ads',managed:true,tools:1},{slug:'higgsfield_mcp',name:'Higgsfield MCP',managed:true,tools:1}]}));
 const {proc,base}=await start(data,18977,{COMPOSIO_API_KEY:'test'});
 try{const call=client(base);const p=(await call('/api/catalog?q=Pinterest')).data;assert.ok(p.entries.some(x=>x.preferredProvider==='composio'&&x.composioToolkit==='pinterest'));assert.ok(p.entries.some(x=>x.composioToolkit==='pinterest_ads'));const h=(await call('/api/catalog?q=Higgsfield')).data;assert.equal(h.entries[0].preferredProvider,'composio');assert.equal(h.entries[0].composioToolkit,'higgsfield_mcp');const all=(await call('/api/catalog?auth=composio')).data;assert.equal(all.total,3);}finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('marketplace logos use trusted public asset metadata, paginate, and keep labels and routing intact',async()=>{
 const {safeLogoUrl,scanRegistryLogos,seedLogos}=await import('./app-logos.mjs');
 const gmail=seedLogos.get('gmail'),canvas='https://logos.composio.dev/api/canva';
 assert.equal(safeLogoUrl(gmail),gmail);assert.equal(safeLogoUrl(canvas),canvas);
 for(const value of ['javascript:alert(1)','https://logos.composio.dev.evil.example/api/gmail','https://assets.pipedream.net@evil.example/s.v0/app_123/logo/orig','https://assets.pipedream.net/s.v0/app_123/logo/orig?token=secret','http://logos.composio.dev/api/gmail','https://logos.composio.dev/api/../secret'])assert.equal(safeLogoUrl(value),null);
 let pages=0;const seen=[];const logos=await scanRegistryLogos(async p=>{pages++;return p.has('after')?{data:[{name_slug:'empty'},{name_slug:'canva',img_src:canvas}],page_info:{total_count:3}}:{data:[{name_slug:'gmail',img_src:gmail}],page_info:{total_count:3,end_cursor:'next'}}},page=>seen.push(page.size));
 assert.equal(pages,2);assert.deepEqual(seen,[1,1]);assert.deepEqual([...logos],[['gmail',gmail],['canva',canvas]]);
 const html=await readFile(new URL('index.html',import.meta.url),'utf8');
 assert.doesNotMatch(html,/Easy sign-in|data-auth=|marketAuth/);assert.match(html,/All apps/);assert.match(html,/appLogo\(x.name,x.logo\)/);assert.match(html,/e\(x.name\)/);
});

test('account-first onboarding preserves explicit guest demo and resumes the selected app after sign-in',async()=>{
 const html=await readFile(new URL('index.html',import.meta.url),'utf8');
 assert.match(html,/view='account'/);assert.match(html,/Continue with Google/);assert.match(html,/Explore demo without an account/);
 assert.match(html,/if\(!state.user\)return rememberSignIn\(x\)/);assert.match(html,/if\(x\)connectDialog\(x\)/);
 assert.match(html,/Sign in to connect/);assert.match(html,/My account/);
});

test('Clerk identity migration is tied to a verified exact Google subject and new Clerk IDs',async()=>{
 const {clerkIdentity,chooseWorkspace,clerkFrontendDomain}=await import('./clerk-identity.mjs');
 const {hashValue}=await import('./auth.mjs'),secret='test-secret',old='u-'+hashValue('google:123:'+secret);
 const user={id:'user_test123',primaryEmailAddressId:'em1',emailAddresses:[{id:'em1',emailAddress:'test@example.com',verification:{status:'verified'}}],externalAccounts:[{provider:'google',providerUserId:'123',verification:{status:'verified'}}]};
 const identity=clerkIdentity(user);assert.equal(identity.googleSub,'123');
 assert.equal(chooseWorkspace(identity,secret,id=>id===old?{user:{sub:'123'}}:null),old);
 const unlinked=clerkIdentity({...user,externalAccounts:[]});assert.notEqual(chooseWorkspace(unlinked,secret,id=>id===old?{user:{sub:'123',email:'test@example.com'}}:null),old);
 assert.notEqual(chooseWorkspace(identity,secret,id=>id===old?{user:{sub:'123',clerkId:'user_different'}}:null),old);
 assert.equal(clerkIdentity({...user,emailAddresses:[{id:'em1',emailAddress:'test@example.com',verification:{status:'unverified'}}]}),null);
 assert.equal(clerkFrontendDomain('pk_live_'+Buffer.from('clerk.studio.example.com$').toString('base64')),'clerk.studio.example.com');assert.equal(clerkFrontendDomain('pk_test_'+Buffer.from('test.clerk.accounts.dev$').toString('base64')),null);
});

test('Clerk production mode redirects the old hostname to the canonical domain without leaking arbitrary query values',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-clerk-host-'));
 const key='pk_live_'+Buffer.from('clerk.studio.example.com$').toString('base64');
 const {proc,base}=await start(data,18977,{ASTRA_AUTH_MODE:'clerk',ASTRA_PUBLIC_ORIGIN:'https://studio.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',CLERK_PUBLISHABLE_KEY:key,CLERK_SECRET_KEY:'sk_live_test'});
 try{
  const r=await fetch(base+'/?view=market&app=canva&untrusted_token=private',{redirect:'manual'});
  assert.equal(r.status,303);assert.equal(r.headers.get('location'),'https://studio.example.com/?view=market&app=canva');
  const page=await fetch(base+'/',{headers:{'x-forwarded-host':'studio.example.com'},redirect:'manual'});assert.equal(page.status,200);
  const config=await (await fetch(base+'/api/auth/config')).json();assert.equal(config.mode,'clerk');assert.equal(config.ready,true);assert.equal(config.publishableKey,key);assert.equal(Object.hasOwn(config,'secretKey'),false);
  const html=await readFile(new URL('index.html',import.meta.url),'utf8');
  const i=html.indexOf("state=await api('/auth/logout',{})");assert.ok(i>=0);
  assert.ok(html.indexOf('recordPending(null)',i)<html.indexOf('clerkClient.signOut(',i));
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});


test('Clerk same-origin cookie fallback preserves strict token, origin, and host checks',async()=>{
 const {clerkRequestToken}=await import('./clerk-identity.mjs');
 const origin='https://studio.example.com',host='studio.example.com',token='abc.def.ghi',cookie='other=1; __session='+token;
 assert.equal(clerkRequestToken({host,cookie},origin,'GET'),'Bearer '+token);
 assert.equal(clerkRequestToken({host,cookie,origin},origin,'POST'),'Bearer '+token);
 assert.equal(clerkRequestToken({host,authorization:'Bearer '+token,cookie:'__session=invalid'},origin,'GET'),'Bearer '+token);
 assert.equal(clerkRequestToken({host},origin,'GET'),null);
 for(const headers of [{host,cookie,origin:'https://elsewhere.example.com'},{host:'wrong.example.com',cookie},{host,cookie:'__session=bad'},{host,cookie:cookie+'; __session='+token},{host,cookie,authorization:'Bearer invalid'}])assert.throws(()=>clerkRequestToken(headers,origin,'GET'),{status:401});
 assert.throws(()=>clerkRequestToken({host,cookie},origin,'POST'),{status:401});
});

test('Clerk account bootstrap recovers from missing cookie and transient token failure without entering demo',async()=>{
 const vm=await import('node:vm');const html=await readFile(new URL('index.html',import.meta.url),'utf8'),js=html.split('<script>').at(-1).split('</script>')[0];
 const nodes=new Map(),node=()=>({hidden:false,dataset:{},classList:{toggle(){},add(){},remove(){}},value:'',scrollLeft:0,clientWidth:100,scrollWidth:100,style:{},innerHTML:'',focus(){},remove(){}}),get=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
 let tokenCalls=0,requests=[];
 const mock={user:{id:'user_test'},session:{getToken:async()=>{tokenCalls++;if(tokenCalls===1)throw Error('Transient session refresh');return 'abc.def.ghi'}},load:async()=>{},mountSignIn(){},unmountSignIn(){},signOut:async()=>{}};
 const context={document:{querySelector:get,getElementById:get,createElement(){return {...node(),setAttribute(){}}},head:{appendChild(script){queueMicrotask(script.onload)}},querySelectorAll(){return []}},window:{history:{replaceState(){}},Clerk:mock,__internal_ClerkUICtor:{}},location:{origin:'https://studio.example.com',search:''},sessionStorage:{getItem(){return null},setItem(){},removeItem(){}},setTimeout:(f,ms)=>setTimeout(f,Math.min(ms,5)),clearTimeout,setInterval,clearInterval,URLSearchParams,console,fetch:async(p,o)=>{
 if(p==='/api/auth/config')return {ok:true,json:async()=>({mode:'clerk',ready:true,publishableKey:'pk_live_mock',frontendDomain:'clerk.studio.example.com'})};
 if(p==='/api/connections')return {ok:true,json:async()=>({list:[]})};
 assert.equal(p,'/api/state');requests.push(o.headers);
 if(!o.headers.Authorization)return {ok:false,status:401,json:async()=>({error:'Session missing'})};
 return {ok:true,json:async()=>({authMode:'clerk',authReady:true,live:true,user:{name:'Test',email:'test@example.com'},runs:[]})};
 }};
 vm.createContext(context);vm.runInContext(js,context);
 for(let attempt=0;attempt<50&&!(get('#app').innerHTML||'').includes('What would you like');attempt++)await wait(10);
 assert.match(get('#app').innerHTML,/What would you like/);
 assert.equal(requests.length,3);assert.ok(requests.every(h=>h['X-AURA-Account']==='required'));assert.equal(requests[2].Authorization,'Bearer abc.def.ghi');
 assert.equal(vm.runInContext('state.user.email',context),'test@example.com');
 assert.equal(vm.runInContext('demoEnabled',context),false);
});

test('OAuth return removes the one-time fragment and restores the account screen instead of freezing',async()=>{
 const vm=await import('node:vm');const html=await readFile(new URL('index.html',import.meta.url),'utf8'),js=html.split('<script>').at(-1).split('</script>')[0];
 const nodes=new Map(),node=()=>({hidden:false,dataset:{},classList:{toggle(){},add(){},remove(){}},value:'',style:{},innerHTML:'',focus(){},remove(){}}),get=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
 let scrubbed=false;
 const context={document:{querySelector:get,getElementById:get,createElement(){return {...node(),setAttribute(){}}},head:{appendChild(script){queueMicrotask(script.onload)}},querySelectorAll(){return []}},history:{replaceState(_data,_title,url){assert.equal(url,'/');scrubbed=true}},Clerk:{load:async()=>{},mountSignIn(){},unmountSignIn(){}},__internal_ClerkUICtor:{},location:{origin:'https://studio.example.com',search:'',hash:'#aura_connection=qa-inert-token',replace(){throw Error('Unexpected fallback redirect')}},sessionStorage:{getItem(){return null},setItem(){},removeItem(){}},setTimeout,clearTimeout,setInterval,clearInterval,URLSearchParams,console,fetch:async(p)=>{
 if(p==='/api/auth/config')return {ok:true,json:async()=>({mode:'clerk',ready:true,publishableKey:'pk_live_mock',frontendDomain:'clerk.studio.example.com'})};
 assert.equal(p,'/api/state');return {ok:true,json:async()=>({authMode:'clerk',authReady:true,live:false,user:null,runs:[]})};
 }};
 context.window=context;vm.createContext(context);vm.runInContext(js,context);
 for(let attempt=0;attempt<50&&!(get('#app').innerHTML||'').includes('Sign in to your AURA account');attempt++)await wait(10);
 assert.ok(scrubbed);assert.match(get('#app').innerHTML,/Sign in to your AURA account, then start the app authorization again/);
 assert.equal(vm.runInContext('returnedConnection',context),null);
 assert.equal(vm.runInContext('typeof window.history.replaceState',context),'function');
});
test('Clerk production refuses missing or invalid credentials for an expected signed-in workspace',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-clerk-guard-'));
 const key='pk_live_'+Buffer.from('clerk.studio.example.com$').toString('base64');
 const {proc,base}=await start(data,18978,{ASTRA_AUTH_MODE:'clerk',ASTRA_PUBLIC_ORIGIN:'https://studio.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',CLERK_PUBLISHABLE_KEY:key,CLERK_SECRET_KEY:'sk_live_test'});
 try{
  const r=await fetch(base+'/api/state',{headers:{'x-aura-account':'required'}});assert.equal(r.status,401);
  const guest=await fetch(base+'/api/state');assert.equal(guest.status,200);assert.equal((await guest.json()).user,null);
  const bad=await fetch(base+'/api/state',{headers:{Authorization:'Bearer invalid',cookie:'__session=abc.def.ghi'}});assert.equal(bad.status,401);
  const wrongHost=await fetch(base+'/api/state',{headers:{cookie:'__session=abc.def.ghi'}});assert.equal(wrongHost.status,401);
  const csrf=await fetch(base+'/api/connect',{method:'POST',headers:{'x-forwarded-host':'studio.example.com','Content-Type':'application/json',cookie:'__session=abc.def.ghi'},body:'{"slug":"gmail"}'});assert.equal(csrf.status,401);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('privacy projection redacts historical provider data and generated private readiness results without changing execution context',async()=>{
 const {publicRun,privateSummaryRequested}=await import('./workflow-results.mjs');
 const prompt='Run a read-only connection readiness check, without exposing account IDs, names, profile details, or other private content.';
 assert.equal(privateSummaryRequested(prompt),true);
 const run={live:true,prompt,status:'completed',steps:[
  {id:'1',slug:'metaads',tool:'Meta Ads',status:'completed',output:{verified:true,body:'Account act_123456789012 returned.',data:{result:{id:'act_123456789012',name:'Private Business',website_url:'https://private.example'}}}},
  {id:'2',slug:'pinterest',tool:'Pinterest',status:'completed',output:{verified:true,body:'username private_user',data:{result:{username:'private_user',id:'1234567890123'}}}},
  {id:'3',tool:'AURA',status:'completed',output:{body:'Private Business private_user act_123456789012',data:{unexpected:'RAW'}}}
 ]};
 const view=publicRun(run),json=JSON.stringify(view.steps);
 for(const secret of ['act_123456789012','Private Business','private_user','1234567890123','https://private.example','RAW'])assert.ok(!json.includes(secret),secret);
 assert.match(view.steps[2].output.summary,/Meta Ads: authenticated read confirmed/);assert.match(view.steps[2].output.summary,/Pinterest: authenticated read confirmed/);
 assert.equal(run.steps[0].output.data.result.id,'act_123456789012');
 const pending={live:true,prompt:'Create a private board',steps:[{id:'1',tool:'Pinterest',write:true,status:'approval',preview:{name:'QA',privacy:'SECRET'},output:null,suppliedParameters:{hidden:'no'}}]};
 assert.deepEqual(publicRun(pending).steps[0].preview,{name:'QA',privacy:'SECRET'});assert.ok(!Object.hasOwn(publicRun(pending).steps[0],'suppliedParameters'));
 const done=publicRun({...pending,steps:[{...pending.steps[0],status:'completed',output:{verified:true,data:{id:'secret-id'},receipt:'secret-receipt'}}]});
 assert.equal(done.steps[0].preview,null);assert.equal(done.steps[0].output.verified,true);assert.ok(!JSON.stringify(done).includes('secret-id'));
 const normal=publicRun({live:true,prompt:'List recent campaign performance',steps:[{tool:'AURA',status:'completed',output:{body:'Report: 3 conversions and $12 spend',data:{private:'raw'}}}]});
 assert.equal(normal.steps[0].output.body,'Report: 3 conversions and $12 spend');assert.ok(!Object.hasOwn(normal.steps[0].output,'data'));
 const privateReport=publicRun({...run,prompt:'Summarize results without revealing account names or IDs.'});
 assert.match(privateReport.steps[2].output.body,/\[hidden\]/);assert.ok(!privateReport.steps[2].output.body.includes('Private Business'));
});

test('composer infers exact Google file dependencies, named tools beyond the old hints, and validates manual selections without executing',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'aura-builder-test-'));const {proc,base}=await start(data,18980);
 try{
  const call=client(base);
  const named=await call('/api/suggest-tools',{prompt:'Find my Google Sheets document titled "AURA — Final Financial Projections Calculator" and analyze its financial projections.'});
  assert.equal(named.status,200);
  assert.deepEqual(new Set(named.data.tools.map(x=>x.slug)),new Set(['google_sheets','google_drive']));
  const multiple=await call('/api/suggest-tools',{prompt:'Pull Meta Ads and Pinterest data, create a Canva design, update Google Sheets and send a Gmail email to my team.'});
  assert.deepEqual(new Set(multiple.data.tools.map(x=>x.slug)),new Set(['facebook_ads','pinterest','canva','google_sheets','gmail']));
  const read=await call('/api/runs',{prompt:'Find Google Sheets titled Budget and analyze it',selectedTools:['google_sheets','canva']});
  assert.equal(read.status,201);assert.deepEqual(read.data.requestedTools.map(x=>x.slug),['google_sheets','canva']);assert.ok(read.data.steps.every(x=>!x.write));assert.equal(read.data.status,'plan');
  assert.equal((await call('/api/runs',{prompt:'Plan a report',selectedTools:['__proto__']})).status,400);
  assert.equal((await call('/api/runs',{prompt:'Plan a report',selectedTools:['not_a_real_catalog_tool']})).status,400);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('spreadsheet reads discover the real worksheets, escape names, retain actual cell values and reject guessed explicit ranges',async()=>{
 const {normalizeComposioTool,readGroundedSpreadsheet,providerFailure,executeComposio}=await import('./composio.mjs');
 const account={provider:'composio',providerSlug:'googledrive',slug:'googledrive',configKey:'googledrive',name:'Google Drive',id:'ca_owner'};
 const spreadsheet_id='verified-spreadsheet-file-123456';
 const schema=(slug,properties,required)=>normalizeComposioTool({slug,toolkit:{slug:'googledrive'},tags:['readOnlyHint'],input_parameters:{type:'object',properties,required}},account);
 const batch=schema('GOOGLEDRIVE_BATCH_GET_SPREADSHEET_VALUES',{spreadsheet_id:{type:'string'},ranges:{type:'array',items:{type:'string'}}},['spreadsheet_id','ranges']);
 const metadata=schema('GOOGLEDRIVE_GET_SPREADSHEET',{spreadsheet_id:{type:'string'},fields:{type:'string'},include_grid_data:{type:'boolean'}},['spreadsheet_id']);
 const calls=[];
 const execute=async(a,p,c,projection)=>{
  calls.push({key:a.key,p,account:c.id});assert.equal(c.id,'ca_owner');
  if(a===metadata){assert.equal(p.include_grid_data,false);return {result:{data:{spreadsheetId:spreadsheet_id,sheets:[{properties:{title:"Actual 2026",gridProperties:{rowCount:45,columnCount:7}}},{properties:{title:"Owner's assumptions",gridProperties:{rowCount:1000,columnCount:26}}},{properties:{title:'Hidden',hidden:true,gridProperties:{rowCount:10,columnCount:10}}}]}}}}
  assert.equal(a,batch);assert.deepEqual(p.ranges,["'Actual 2026'!A1:G45","'Owner''s assumptions'!A1:Z200"]);
  return projection({data:{valueRanges:[{range:p.ranges[0],values:[['Revenue',120000]]},{range:p.ranges[1],values:[['Price',99]]}]}});
 };
 const opts={a:batch,account,params:{spreadsheet_id,ranges:['Financial Projections!A1:G20','AI Strategy!A1:B10']},goal:'Find the Google Sheets document titled "Financial Projections" and analyze it.',previous:[{output:{data:{files:[{id:spreadsheet_id}]}}}],discover:async()=>[metadata,batch],execute};
 const out=await readGroundedSpreadsheet(opts);
 assert.equal(calls.length,2);assert.equal(calls[0].key,'GOOGLEDRIVE_GET_SPREADSHEET');assert.equal(out.spreadsheetResults[0].values[0][1],120000);assert.equal(out.coverage.partial,true);
 await assert.rejects(()=>readGroundedSpreadsheet({...opts,goal:'Read the worksheet named Financial Projections',explicitInput:true}),/does not exist/);
 assert.equal(calls.length,3,'invalid range never gets sent to provider');
 await assert.rejects(()=>readGroundedSpreadsheet({...opts,params:{...opts.params,spreadsheet_id:'invented-spreadsheet-987654'},previous:[]}),/will not guess/);
 assert.equal(calls.length,3,'unverified resource ID does not leave the server');
 const error=providerFailure({error:'{ "error": { "code": 400, "message": "Unable to parse range: Financial Projections!A1:G20" }}'});
 assert.equal(error.failureKind,'invalid_range');assert.ok(!error.message.includes('Financial Projections'));
 assert.equal(providerFailure({providerStatus:403}).failureKind,'authorization');
 assert.equal(providerFailure({providerStatus:429}).failureKind,'rate_limit');
 assert.equal(providerFailure({providerStatus:503}).failureKind,'transient');
 let executed=0;const fake=async(path,opt)=>{
  if(path==='/tool_router/session')return {session_id:'trs_qa'};
  if(path.endsWith('/execute')){executed++;return {result_type:'completed',data:{successful:false,error:'Unable to parse range: private worksheet'}}}
  return {};
 };
 await assert.rejects(()=>executeComposio(fake,'qa',batch,{spreadsheet_id,ranges:['invalid']},account),e=>e.failureKind==='invalid_range'&&!e.message.includes('private worksheet'));
 assert.equal(executed,1);
});

test('V2 retry policy: exact transient replay, grounded correction, bounded budgets, same-account refresh, and checkpoint resume',async()=>{
 const {recoverRead,executionError,classifyFailure,ungroundedFields,lookupCandidates,createExecutionQueue,makeWriteIntent,approvalMatches,restartDecision}=await import('./execution-engine.mjs');
 const account={id:'ca_test',provider:'composio',configKey:'pinterest',providerSlug:'pinterest'};
 let prepared=0,invoked=0,checkpoints=0;const state={account};
 const result=await recoverRead({state,prepare:async()=>{prepared++;return {limit:1}},invoke:async p=>{assert.deepEqual(p,{limit:1});if(++invoked<3)throw executionError(invoked===1?'transient':'rate_limit',{retryAfter:1});return {result:{verified:true}}},checkpoint:()=>{checkpoints++},sleep:async()=>{state.nextAt=0}});
 assert.equal(prepared,1);assert.equal(invoked,3);assert.ok(checkpoints>=7);assert.equal(state.phase,'confirmed');
 assert.deepEqual(await recoverRead({state,prepare:()=>assert.fail('confirmed read prepared twice'),invoke:()=>assert.fail('confirmed read executed twice')}),result);
 const correction={};let inputs=[];
 await recoverRead({state:correction,prepare:async recovery=>({query:recovery?'actual':'guessed'}),invoke:async p=>{inputs.push(p.query);if(p.query==='guessed')throw executionError('invalid_input');return {ok:true}}});
 assert.deepEqual(inputs,['guessed','actual']);
 const rejected={};let sent=0;
 await assert.rejects(()=>recoverRead({state:rejected,prepare:async()=>({query:'identical'}),invoke:async()=>{sent++;throw executionError('invalid_input')}}),e=>e.failureKind==='invalid_input');assert.equal(sent,1);
 const explicit={};let count=0;await assert.rejects(()=>recoverRead({state:explicit,explicit:true,prepare:async()=>({id:'typed'}),invoke:async()=>{count++;throw executionError('not_found')}}));assert.equal(count,1);
 const refresh={account};let calls=0;
 await recoverRead({state:refresh,prepare:async()=>({}),invoke:async()=>{if(++calls===1)throw executionError('authorization',{status:401});return {ok:true}},recheck:async()=>({...account})});assert.equal(calls,2);
 await assert.rejects(()=>recoverRead({state:{account},prepare:async()=>({}),invoke:async()=>{throw executionError('authorization',{status:401})},recheck:async()=>({...account,id:'other-user'})}),e=>e.failureKind==='connection_required');
 for(const [raw,kind] of [[{error:{code:403,message:'private scope'}},'authorization'],[{data:{successful:false,error:'Unable to parse range: private tab'}},'invalid_range'],[{providerStatus:503},'transient'],[{error:{code:429}},'rate_limit'],[{error:{code:404}},'not_found'],[{message:'Nango tool schema or approval classification changed'},'schema_changed']])assert.equal(classifyFailure(raw).failureKind,kind);
 const action={key:'PINTEREST_GET_BOARD',op:'get',slug:'pinterest',provider:'composio',configKey:'pinterest',fields:[{name:'board_id',required:true}],write:false};
 assert.deepEqual(ungroundedFields(action,{board_id:'invented'},['find board named marketing']),['board_id']);
 assert.deepEqual(ungroundedFields(action,{board_id:'real-123'},[{id:'real-123'}]),[]);
 assert.deepEqual(lookupCandidates(action,['board_id'],{good:{...action,key:'PINTEREST_LIST_BOARDS',op:'list'},wrong:{...action,key:'PINTEREST_LIST_BOARDS',op:'write',write:true},other:{...action,key:'PINTEREST_LIST_BOARDS',op:'other',slug:'other'}}).map(x=>x.op),['list']);
 const intent=makeWriteIntent({runId:'r',step:{id:'s',op:'write'},action:{op:'write'},account,payload:{title:'approved'}});
 assert.equal(restartDecision({status:'executing',writeIntent:intent}),'dispatch');
 assert.ok(approvalMatches(intent,{runId:'r',step:{id:'s',op:'write'},action:{op:'write'},account,payload:{title:'approved'}}));
 assert.ok(!approvalMatches(intent,{runId:'r',step:{id:'s',op:'write'},action:{op:'write'},account,payload:{title:'tampered'}}));
 intent.state='dispatched';assert.equal(restartDecision({status:'executing',writeIntent:intent}),'uncertain');
 const queue=createExecutionQueue({concurrency:3});let max=0,active=0,done=0;const owners=new Set();
 for(let i=0;i<24;i++){const owner='u'+i%6;assert.ok(queue.enqueue('j'+i,owner,async()=>{assert.ok(!owners.has(owner));owners.add(owner);active++;max=Math.max(max,active);await wait(5);active--;owners.delete(owner);done++}));assert.equal(queue.enqueue('j'+i,owner,()=>assert.fail('duplicate job')),false)}
 for(let i=0;i<100&&done<24;i++)await wait(10);assert.equal(done,24);assert.equal(max,3);
});

test('V2 real server workflow with three fault-injected connector adapters, persisted recovery, and no duplicate uncertain write after restart',async()=>{
 const {normalizeComposioTool}=await import('./composio.mjs');
 const {normalizeAction}=await import('./pipedream.mjs');
 const crypto=await import('node:crypto');
 const data=await mkdtemp(path.join(os.tmpdir(),'aura-v2-fault-')),stub=path.join(data,'provider-stub.mjs');
 const owner='u-'+'a'.repeat(64),enduser='astra-studio-'+owner,at=new Date().toISOString(),session=crypto.randomUUID();
 const cpAccount={provider:'composio',slug:'pinterest',providerSlug:'pinterest',configKey:'pinterest',name:'Pinterest',id:'ca_pin',authConfigId:'ac_pin'};
 const nangoAccount={provider:'nango',slug:'canva',providerSlug:'canva',configKey:'canva',name:'Canva',id:'ng_canva'};
 const pdAccount={provider:'pipedream',slug:'webflow',providerSlug:'webflow',configKey:'webflow',name:'Webflow',id:'pd_web'};
 const cpRaw={slug:'PINTEREST_GET_USER_ACCOUNT',human_name:'Get Pinterest account',toolkit:{slug:'pinterest'},tags:['readOnlyHint'],input_parameters:{type:'object',properties:{format:{type:'string'}},required:['format']}};
 const cpRead=normalizeComposioTool(cpRaw,cpAccount);
 const schema={type:'object',properties:{},required:[]};
 const nangoRead={op:'ng:canva-account',key:'get-user-profile',sessionName:'canva__get-user-profile',provider:'nango',configKey:'canva',slug:'canva',tool:'Canva',title:'Get Canva profile',description:'Get connected profile',schema,fields:[],type:'dynamic',write:false,transport:'catalog'};
 const pdRaw={key:'webflow-list-sites',name:'List Sites',version:'1.0.0',annotations:{readOnlyHint:true},configurable_props:[{name:'webflow',type:'app',app:'webflow'},{name:'limit',type:'integer'}]};
 const pdRead=normalizeAction(pdRaw,pdAccount);
 const pdWrite=normalizeAction({key:'webflow-create-item',name:'Create Item',version:'1.0.0',annotations:{readOnlyHint:false},configurable_props:[{name:'webflow',type:'app',app:'webflow'},{name:'title',type:'string'}]},pdAccount);
 const registry=Object.fromEntries([cpRead,nangoRead,pdRead,pdWrite].map(x=>[x.op,x]));
 const step=(a,c,i,status='pending')=>({id:String(i),op:a.op,title:a.title,instruction:a.title,slug:a.slug,tool:a.tool,provider:a.provider,connectionId:c.id,write:a.write,type:a.type,fields:a.fields,actionName:a.title,status,preview:null,output:null});
 const r={id:'v2-fault-run',live:true,prompt:'Check my Pinterest, Canva and Webflow account metadata, then prepare a fictional test item for review',name:'V2 fault test',status:'running',registry,steps:[step(cpRead,cpAccount,1,'working'),step(nangoRead,nangoAccount,2),step(pdRead,pdAccount,3),step(pdWrite,pdAccount,4)],log:[],createdAt:at,updatedAt:at};
 const needsInput={...r,id:'v2-input-run',name:'Read missing limit',status:'blocked',steps:[{...step(pdRead,pdAccount,1,'blocked'),inputDraft:{limit:''},failureKind:'invalid_input',error:'Enter the list limit.'}],log:[]};
 await writeFile(path.join(data,owner+'.json'),JSON.stringify({id:owner,live:true,user:{email:'qa@example.test',name:'QA',sub:'qa'},createdAt:at,runs:[r,needsInput]}));
 await writeFile(path.join(data,'auth-'+session+'.json'),JSON.stringify({workspaceId:owner,email:'qa@example.test',expiresAt:Date.now()+3600000}));
 await writeFile(stub,`
 import fs from 'node:fs';import assert from 'node:assert/strict';
 const dir=process.env.ASTRA_DATA_DIR,owner=${JSON.stringify(enduser)},original=globalThis.fetch,readSchema=${JSON.stringify(schema)},cpRaw=${JSON.stringify(cpRaw)},pdRaw=${JSON.stringify(pdRaw)};
 const respond=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json',...headers}});
 function record(route,p){const f=dir+'/calls';fs.appendFileSync(f,JSON.stringify({route,p})+'\\n');return fs.readFileSync(f,'utf8').trim().split('\\n').map(JSON.parse).filter(x=>x.route===route).length}
 globalThis.fetch=async(url,opt={})=>{const u=new URL(String(url)),p=opt.body?JSON.parse(opt.body):null;
 if(u.hostname==='api.openai.com'){const sys=p.messages[0].content,input=JSON.parse(p.messages[1].content);let result;
  if(sys.includes('preparing exact action parameters')){assert.notEqual(input.action,'Get Canva profile','No model parameter generation for a zero-input action');result={parameters:input.action==='Get Pinterest account'?{format:input.recovery?'valid':'rejected',unregistered:'ignored'}:input.action==='List Sites'?{limit:1}:input.action==='Create Item'?{title:'Fictional QA item'}:{}}}
  else if(sys.includes('independent execution-verification reviewer')){assert.equal(p.response_format.type,'json_schema');assert.ok(input.allowedPaths.length);result={verdict:'satisfied',reason:'matches_request',evidencePaths:input.allowedPaths.slice(0,1)}}
  else result={title:'Verified',body:'Verified read only'};
  return respond({choices:[{message:{content:JSON.stringify(result)}}]})}
 if(u.hostname==='backend.composio.dev'){
  if(u.pathname.endsWith('/connected_accounts'))return respond({items:[{user_id:owner,id:'ca_pin',status:'ACTIVE',toolkit:{slug:'pinterest'},auth_config:{id:'ac_pin'}}]});
  if(u.pathname.endsWith('/tools'))return respond({items:[cpRaw]});
  if(u.pathname.endsWith('/tool_router/session')){assert.equal(p.user_id,owner);assert.deepEqual(p.connected_accounts,{pinterest:['ca_pin']});return respond({session_id:'trs_test'})}
  if(u.pathname.endsWith('/execute')){assert.equal(p.account,'ca_pin');assert.equal(p.tool_slug,'PINTEREST_GET_USER_ACCOUNT');const n=record('composio-read',p.arguments);return n===1?respond({result_type:'completed',data:{successful:false,error:{code:400,message:'Invalid argument'}}}):respond({result_type:'completed',data:{successful:true,data:{id:'pinterest-owned',account_type:'business'}},log_id:'log_test'})}
  if(opt.method==='DELETE')return respond({});
 }
 if(u.hostname==='api.nango.dev'){
  if(u.pathname==='/connections')return respond({connections:[{connection_id:'ng_canva',provider:'canva',provider_config_key:'canva',tags:{end_user_id:owner}}]});
  if(u.pathname.includes('/integrations/canva/functions'))return respond({data:[{name:'get-user-profile',enabled:true,source:'tools-catalog'}]});
  if(u.pathname.includes('/catalog/canva/functions/get-user-profile'))return respond({data:{type:'tool',name:'get-user-profile',description:'Get connected profile',meta:{tags:{read_only_hint:'true'}},input_json_schema:readSchema}});
  if(u.pathname.includes('/connections/ng_canva/tools/get-user-profile/calls')){assert.equal(opt.headers['Provider-Config-Key'],'canva');const n=record('nango-read',p);return n===1?respond({error:{code:429,message:'rate limit'}},429):respond({id:'canva-owned',status:'active'})}
 }
 if(u.hostname==='api.pipedream.com'){
  if(u.pathname.endsWith('/oauth/token'))return respond({access_token:'mock',expires_in:3600});
  if(u.pathname.endsWith('/accounts'))return respond({data:[{id:'pd_web',healthy:true,external_id:owner,app:{name_slug:'webflow',name:'Webflow'}}]});
  if(u.pathname.endsWith('/actions'))return respond({data:[pdRaw,{key:'webflow-create-item',name:'Create Item',version:'1.0.0',annotations:{readOnlyHint:false},configurable_props:[{name:'webflow',type:'app',app:'webflow'},{name:'title',type:'string'}]}]});
  if(u.pathname.endsWith('/actions/run')){assert.equal(p.external_user_id,owner);assert.equal(p.configured_props.webflow.authProvisionId,'pd_web');if(p.id==='webflow-list-sites'){const n=record('pipedream-read',p.configured_props);return n===1?respond({error:{code:503,message:'temporary unavailable'}},503):respond({ret:[{id:'site-owned'}],exports:{}})}if(p.id==='webflow-create-item'){record('uncertain-write',p.configured_props);return respond({error:{code:503,message:'lost response after write'}},503)}}
 }
 throw Error('Unexpected test request hostname '+u.hostname+' path '+u.pathname);
 };
 `);
 const extra={GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock',COMPOSIO_API_KEY:'mock',NANGO_API_KEY:'mock',PIPEDREAM_CLIENT_ID:'mock',PIPEDREAM_CLIENT_SECRET:'mock',PIPEDREAM_PROJECT_ID:'mock'};
 const cookie='astra_session='+session+'.'+crypto.createHmac('sha256','test-secret').update(session).digest('base64url');
 let proc,base;
 const persisted=async()=>JSON.parse(await readFile(path.join(data,owner+'.json'),'utf8')).runs[0];
 const until=async status=>{for(let i=0;i<120;i++){const x=await persisted();if(x.status===status)return x;if(x.status==='blocked'&&status!=='blocked')throw Error('Unexpected block: '+JSON.stringify(x.steps.map(s=>({status:s.status,error:s.error,failure:s.failureKind}))));await wait(100)}throw Error('Timed out waiting for '+status)};
 const api=async(path,body)=>{const res=await fetch(base+path,{headers:{cookie,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});return {status:res.status,data:await res.json()}};
 try{
  ({proc,base}=await start(data,18981,extra,['--import',stub]));
  // No UI/API polling: the startup worker itself loads and advances the workflow.
  let result=await until('approval');
  assert.equal(result.steps[0].recovered,true);assert.equal(result.steps[1].recovered,true);assert.equal(result.steps[2].recovered,true);
  assert.ok(result.steps.slice(0,3).every(x=>x.output.verified===true&&x.status==='completed'));
  assert.deepEqual(result.steps[3].preview,{title:'Fictional QA item'});
  let calls=(await readFile(path.join(data,'calls'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(x=>x.route),['composio-read','composio-read','nango-read','nango-read','pipedream-read','pipedream-read']);
  assert.deepEqual(calls[0].p,{format:'rejected'});assert.deepEqual(calls[1].p,{format:'valid'});assert.deepEqual(calls[2].p,calls[3].p);assert.deepEqual(calls[4].p,calls[5].p);
  const publicRun=(await api('/api/runs/'+r.id)).data;assert.ok(!JSON.stringify(publicRun).includes('pinterest-owned'));assert.ok(!Object.hasOwn(publicRun.steps[0],'readCheckpoint'));
  const approved=await api('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{title:'Approved QA fixture'}});assert.equal(approved.status,200);
  result=await until('blocked');assert.equal(result.steps[3].status,'uncertain');assert.equal(result.steps[3].writeIntent.state,'uncertain');
  proc.kill();await wait(150);
  // Simulate a process termination exactly after the persisted dispatch
  // checkpoint, before the server could persist its uncertain response.
  const disk=JSON.parse(await readFile(path.join(data,owner+'.json'),'utf8'));disk.runs[0].status='running';disk.runs[0].steps[3].status='executing';disk.runs[0].steps[3].writeIntent.state='dispatched';
  await writeFile(path.join(data,owner+'.json'),JSON.stringify(disk));
  ({proc,base}=await start(data,18981,extra,['--import',stub]));
  result=await until('blocked');assert.equal(result.steps[3].status,'uncertain');
  assert.equal((await api('/api/runs/'+r.id+'/retry',{stepId:'4'})).status,400);
  calls=(await readFile(path.join(data,'calls'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(calls.filter(x=>x.route==='uncertain-write').length,1);
  assert.deepEqual(calls.at(-1).p,{title:'Approved QA fixture',webflow:{authProvisionId:'pd_web'}});
  const paused=(await api('/api/runs/'+needsInput.id)).data;assert.equal(paused.steps[0].review.schema.properties.limit.type,'integer');
  assert.equal((await api('/api/runs/'+needsInput.id+'/validate-input',{stepId:'1',payload:{limit:'3'}})).data.valid,false);
  assert.equal((await api('/api/runs/'+needsInput.id+'/validate-input',{stepId:'1',payload:{limit:3}})).data.valid,true);
  assert.equal((await readFile(path.join(data,'calls'),'utf8')).trim().split('\n').length,calls.length);
  assert.equal((await api('/api/runs/'+needsInput.id+'/provide-input',{stepId:'1',payload:{limit:3}})).status,200);
  let readResult;for(let i=0;i<80;i++){readResult=(await api('/api/runs/'+needsInput.id)).data;if(readResult.status==='completed')break;await wait(100)}
  assert.equal(readResult.status,'completed');assert.equal(readResult.steps[0].output.verified,true);
  const exactRead=(await readFile(path.join(data,'calls'),'utf8')).trim().split('\n').map(JSON.parse).at(-1);assert.equal(exactRead.route,'pipedream-read');assert.equal(exactRead.p.limit,3);

 }finally{proc?.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('Presentation review imports exactly one edited slide from completed work; no Canva mutation during repair, save or validation',async()=>{
 const crypto=await import('node:crypto'),{inflateRawSync}=await import('node:zlib'),{presentationAction,makePresentation,validatePresentation}=await import('./presentation-draft.mjs');
 const account={provider:'nango',slug:'canva',providerSlug:'canva',configKey:'canva',name:'Canva',id:'ng_review'};
 const a=presentationAction(account,1),sample={title:'Financial overview',slides:[{title:'Approved heading',points:['Revenue & costs: approved values','Actual user edit.']}]};
 assert.throws(()=>validatePresentation(a,{...sample,slides:[...sample.slides,...sample.slides]}),/exactly 1/);
 const unzip=b=>{const out={};for(let i=0;b.readUInt32LE(i)===0x04034b50;){const size=b.readUInt32LE(i+18),nameLen=b.readUInt16LE(i+26),extra=b.readUInt16LE(i+28),name=b.subarray(i+30,i+30+nameLen).toString(),start=i+30+nameLen+extra;out[name]=inflateRawSync(b.subarray(start,start+size)).toString();i=start+size}return out};
 const files=unzip(makePresentation(a,sample));
 assert.match(files['ppt/slides/slide1.xml'],/Revenue &amp; costs: approved values/);
 assert.equal(Object.keys(files).filter(x=>/^ppt\/slides\/slide\d+\.xml$/.test(x)).length,1);
 const data=await mkdtemp(path.join(os.tmpdir(),'aura-review-')),stub=path.join(data,'provider-stub.mjs'),owner='u-'+'b'.repeat(64),enduser='astra-studio-'+owner,at=new Date().toISOString(),session=crypto.randomUUID();
 const legacy={op:'ng:legacy-canva',key:'create-design',sessionName:'canva__create-design',provider:'nango',slug:'canva',configKey:'canva',tool:'Canva',title:'create design',write:true,type:'dynamic',schema:{type:'object',properties:{input:{type:'object',properties:{title:{type:'string'}},required:['title']},goal:{type:'string'},intent:{type:'string'}},required:['input','goal','intent']},fields:[{name:'input',label:'input',type:'object',required:true},{name:'goal',label:'goal',type:'string',description:'The overall task the user asked you to do',required:true},{name:'intent',label:'intent',type:'string',description:'How this call helps toward the goal',required:true}]};
 const run={id:'review-run',name:'Financial overview',prompt:'Create one-slide Canva presentation from financial analysis',live:true,status:'approval',registry:{[legacy.op]:legacy},steps:[{id:'1',op:'astra.analyze',title:'Analyze real results',tool:'AURA',status:'completed',write:false,output:{title:'Financial overview',body:'Revenue is 100 in the confirmed analysis.\nCosts are 40 in the confirmed analysis.'}},{id:'2',op:legacy.op,title:'Create One-Slide Canva Presentation',actionName:'create design',instruction:'Create the requested slide',tool:'Canva',slug:'canva',provider:'nango',connectionId:account.id,write:true,type:'dynamic',status:'approval',fields:legacy.fields,preview:{input:{title:'Wrong draft',slides:[{fabricated:'do not use'}]},goal:'Hidden metadata',intent:'Hidden metadata'}}],createdAt:at,updatedAt:at,log:[]};
 await writeFile(path.join(data,owner+'.json'),JSON.stringify({id:owner,live:true,user:{email:'review@example.test',name:'Review',sub:'review'},createdAt:at,runs:[run]}));
 await writeFile(path.join(data,'auth-'+session+'.json'),JSON.stringify({workspaceId:owner,email:'review@example.test',expiresAt:Date.now()+3600000}));
 await writeFile(stub,`
 import fs from 'node:fs';import assert from 'node:assert/strict';import {inflateRawSync} from 'node:zlib';
 const owner=${JSON.stringify(enduser)},dir=process.env.ASTRA_DATA_DIR;
 const body=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
 const create={name:'create-design-import-job',type:'tool',description:'Start a binary design import job',input_json_schema:{type:'object',properties:{title:{type:'string'},file_content:{type:'string'},mime_type:{type:'string'}},required:['title','file_content'],additionalProperties:false}};
 const poll={name:'get-design-import-job',type:'tool',description:'Retrieve design import job status',input_json_schema:{type:'object',properties:{jobId:{type:'string'}},required:['jobId'],additionalProperties:false}};
 globalThis.fetch=async(url,opt={})=>{const u=new URL(String(url));if(u.hostname==='api.nango.dev'){
  if(u.pathname==='/connections')return body({connections:[{connection_id:'ng_review',provider:'canva',provider_config_key:'canva',tags:{end_user_id:owner}}]});
  if(u.pathname==='/integrations/canva/functions')return body({data:[create,poll].map(x=>({name:x.name,enabled:true,source:'tools-catalog'}))});
  if(u.pathname.includes('/catalog/canva/functions/'))return body({data:u.pathname.endsWith(create.name)?create:poll});
  if(u.pathname==='/proxy/rest/v1/imports'){const p=JSON.parse(opt.headers['nango-proxy-Import-Metadata']);assert.equal(Buffer.from(p.title_base64,'base64').toString(),'Edited overview');assert.equal(p.mime_type,'application/vnd.openxmlformats-officedocument.presentationml.presentation');assert.equal(opt.headers['Content-Type'],'application/octet-stream');const b=Buffer.from(opt.body);let slides=0;for(let i=0;b.readUInt32LE(i)===0x04034b50;){const size=b.readUInt32LE(i+18),n=b.readUInt16LE(i+26),e=b.readUInt16LE(i+28),name=b.subarray(i+30,i+30+n).toString(),start=i+30+n+e;if(/^ppt\\/slides\\/slide\\d+\\.xml$/.test(name)){slides++;const xml=inflateRawSync(b.subarray(start,start+size)).toString();assert.match(xml,/Exact edited content &amp; verified/);assert.doesNotMatch(xml,/fabricated/)}i=start+size}assert.equal(slides,1);fs.appendFileSync(dir+'/mutations','import\\n');return body({job:{id:'job_qa',status:'in_progress'}})}
  if(u.pathname==='/proxy/rest/v1/designs'){assert.equal(opt.method,'GET');assert.equal(u.searchParams.get('ownership'),'owned');return body({items:[]})}
  if(u.pathname==='/proxy/rest/v1/designs/DA_qa'){assert.equal(opt.method,'GET');return body({design:{id:'DA_qa',title:'Edited overview',urls:{edit_url:'https://www.canva.com/design/DA_qa/edit'},page_count:1}})}
  if(u.pathname==='/proxy/rest/v1/imports/job_qa'){assert.equal(opt.method,'GET');return body({job:{id:'job_qa',status:'success',result:{designs:[{id:'DA_qa',urls:{edit_url:'https://www.canva.com/design/DA_qa/edit'}}]}}})}
 }
 throw Error('Unapproved request '+u.hostname+u.pathname);
 };
 `);
 const extra={GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock',NANGO_API_KEY:'mock'};
 const cookie='astra_session='+session+'.'+crypto.createHmac('sha256','test-secret').update(session).digest('base64url');let proc;
 try{
  const instance=await start(data,18982,extra,['--import',stub]);proc=instance.proc;const base=instance.base;
  const api=async(p,body)=>{const res=await fetch(base+'/api/runs/'+run.id+p,{headers:{cookie,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});return {status:res.status,data:await res.json()}};
  let r=(await api('')).data;assert.ok(!JSON.stringify(r).includes('fabricated'));await assert.rejects(readFile(path.join(data,'mutations')));
  for(let i=0;i<100;i++){r=(await api('')).data;if(r.status==='approval'&&r.steps[1].reviewKind==='presentation'||r.status==='blocked')break;await wait(100)}
  assert.equal(r.status,'approval');assert.equal(r.steps[0].status,'completed');assert.equal(r.steps[1].reviewKind,'presentation');assert.equal(r.steps[1].preview.slides.length,1);assert.ok(r.steps[1].preview.slides[0].points.some(x=>x.includes('100')));
  const edited={title:'Edited overview',slides:[{title:'Verified result',points:['Exact edited content & verified']}]};
  assert.equal((await api('/validate-preview',{stepId:'2',payload:{...edited,slides:[]}})).data.valid,false);
  assert.equal((await api('/validate-preview',{stepId:'2',payload:edited})).data.valid,true);
  assert.equal((await api('/save-preview',{stepId:'2',payload:edited})).data.valid,true);
  assert.deepEqual((await api('')).data.steps[1].preview,edited);await assert.rejects(readFile(path.join(data,'mutations')));
  assert.equal((await api('/approve',{stepId:'2',payload:edited})).status,200);
  for(let i=0;i<100;i++){r=(await api('')).data;if(r.status==='completed'||r.status==='blocked')break;await wait(100)}
  assert.equal(r.status,'completed');assert.equal(r.steps[1].output.verified,true);assert.deepEqual(r.steps[1].output.artifact.draft,edited);assert.equal(r.steps[1].output.artifact.link,'https://www.canva.com/design/DA_qa/edit');
  assert.equal((await readFile(path.join(data,'mutations'),'utf8')).trim(),'import');
 }finally{proc?.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('Universal review contract: 30 representative app actions across all three connector routes; exact values, semantic screen, no technical descriptions',async()=>{
 const {reviewContract,reviewIssue,reviewedResult}=await import('./review-contract.mjs');
 const string={type:'string'},number={type:'number'},boolean={type:'boolean'},list={type:'array',items:string},matrix={type:'array',items:{type:'array',items:{anyOf:[string,number,boolean,{type:'null'}]}}};
 const samples=[
  ['Gmail','send_email','email',{to:string,subject:string,body:string},{to:'qa@example.com',subject:'Review draft',body:'Actual message'}],
  ['Outlook','send_mail','email',{recipients:list,subject:string,body:string},{recipients:['qa@example.com'],subject:'Update',body:'Draft'}],
  ['Slack','post_message','message',{channel:string,text:string},{channel:'general',text:'Status update'}],
  ['Teams','send_message','message',{channel_id:string,message:string},{channel_id:'team-qa',message:'Draft'}],
  ['Discord','create_message','message',{channel_id:string,content:string},{channel_id:'qa',content:'Draft'}],
  ['Pinterest','create_pin','message',{board_id:string,title:string,description:string},{board_id:'board-qa',title:'Draft pin',description:'Caption'}],
  ['Instagram','publish_post','message',{caption:string,media_url:string},{caption:'Draft',media_url:'https://example.com/image.png'}],
  ['LinkedIn','create_post','message',{text:string,visibility:{type:'string',enum:['PRIVATE','PUBLIC']}},{text:'Draft',visibility:'PRIVATE'}],
  ['Google Calendar','create_event','event',{summary:string,start:string,end:string},{summary:'Meeting',start:'2026-12-29T10:00:00-06:00',end:'2026-12-29T10:30:00-06:00'}],
  ['Outlook Calendar','update_event','event',{title:string,start_time:string,end_time:string},{title:'Meeting',start_time:'2026-12-29T10:00:00-06:00',end_time:'2026-12-29T10:30:00-06:00'}],
  ['Google Sheets','append_rows','table',{spreadsheet_id:string,range:string,values:matrix},{spreadsheet_id:'test-sheet',range:'A1:C2',values:[['Item','Units','Active'],['QA',2,true],[null,0,false]]}],
  ['Airtable','create_records','table',{table:string,records:{type:'array',items:{type:'object',properties:{name:string,active:boolean},required:['name','active']}}},{table:'QA',records:[{name:'Record',active:false}]}],
  ['Excel','update_cells','table',{table:string,values:matrix},{table:'Sheet1',values:[[1,2,3]]}],
  ['Notion','create_page','document',{title:string,content:string,parent_id:string},{title:'QA notes',content:'Actual content',parent_id:'qa-page'}],
  ['Google Docs','create_document','document',{title:string,body:string},{title:'QA report',body:'Draft document'}],
  ['Confluence','update_page','document',{page_id:string,title:string,body:string},{page_id:'qa',title:'Updated',body:'Content'}],
  ['Canva','create_design','document',{title:string,design_type:{type:'object',properties:{type:{type:'string',enum:['preset']},name:string},required:['type','name']}},{title:'QA blank design',design_type:{type:'preset',name:'presentation'}}],
  ['Google Drive','move_file','file',{file_id:string,folder_id:string},{file_id:'qa-file',folder_id:'qa-folder'}],
  ['Dropbox','rename_file','file',{file_id:string,name:string},{file_id:'qa-file',name:'New title'}],
  ['Box','delete_file','remove',{file_id:string},{file_id:'qa-file'}],
  ['GitHub','create_issue','record',{title:string,body:string,labels:list},{title:'QA issue',body:'Details',labels:['qa']}],
  ['Linear','create_issue','record',{title:string,description:string,priority:{type:'integer'}},{title:'QA issue',description:'Details',priority:0}],
  ['Jira','create_issue','record',{title:string,description:string,project_id:string},{title:'QA issue',description:'Details',project_id:'QA'}],
  ['HubSpot','update_contact','record',{contact_id:string,first_name:string,opt_in:boolean},{contact_id:'qa-contact',first_name:'QA',opt_in:false}],
  ['Salesforce','create_record','record',{name:string,amount:number},{name:'QA deal',amount:0}],
  ['Trello','create_board','record',{name:string,visibility:{type:'string',enum:['private','public']}},{name:'QA',visibility:'private'}],
  ['Meta Ads','update_campaign','campaign',{campaign_id:string,budget:number,status:{type:'string',enum:['PAUSED','ACTIVE']}},{campaign_id:'qa-campaign',budget:20,status:'PAUSED'}],
  ['Google Ads','update_ad_set','campaign',{ad_set_id:string,budget:number},{ad_set_id:'qa',budget:12}],
  ['Stripe','create_invoice','transaction',{customer_id:string,amount:number,currency:string},{customer_id:'qa',amount:1,currency:'USD'}],
  ['Shopify','update_product','action',{title:string,price:number},{title:'QA product',price:19}]
 ];
 let count=0;
 for(const provider of ['composio','nango','pipedream'])for(const [tool,key,kind,properties,payload] of samples){
  const schema={type:'object',properties:Object.fromEntries(Object.entries(properties).map(([k,v])=>[k,{...v,description:'INTERNAL PROVIDER INSTRUCTIONS'}])),required:Object.keys(properties)};
  const a={provider,tool,key,op:key,title:key,write:true,type:'dynamic',schema,fields:Object.entries(properties).map(([name,v])=>({name,type:v.type,required:true,description:'INTERNAL PROVIDER INSTRUCTIONS'}))};
  const contract=reviewContract(a);
  assert.equal(contract.kind,kind,tool+' '+provider);assert.equal(reviewIssue(contract,payload),null,tool+' '+provider);
  assert.ok(!JSON.stringify(contract).includes('INTERNAL PROVIDER INSTRUCTIONS'));
  assert.ok(!JSON.stringify(contract).includes(provider));
  const shown=reviewedResult(contract,payload);assert.ok(shown.fields.length);assert.equal(shown.kind,kind);
  assert.match(reviewIssue(contract,{...payload,invented_field:'x'}),/unsupported field/i);
  count++;
 }
 assert.equal(count,90);
 // Real provider-agnostic fallback: an unregistered/opaque or binary field
 // never gets a green approval or a made-up editor.
 const pd={provider:'pipedream',type:'dynamic',title:'Create record',key:'create_record',fields:[{name:'details',type:'object',required:true}]};
 assert.match(reviewIssue(reviewContract(pd),{details:{name:'QA'}}),/does not describe/i);
 const binary={provider:'nango',type:'dynamic',key:'upload_file',fields:[{name:'file_content',type:'string',required:true}],schema:{type:'object',properties:{file_content:string},required:['file_content']}};
 assert.match(reviewIssue(reviewContract(binary),{file_content:'YWJjZA=='}),/encoded file/i);
 const typed=reviewContract({provider:'pipedream',type:'dynamic',key:'create_issue',fields:[{name:'priority',type:'integer',required:true},{name:'tags',type:'string[]',required:true}]});
 assert.match(reviewIssue(typed,{priority:'2',tags:['a']}),/valid value/);assert.match(reviewIssue(typed,{priority:2,tags:'["a"]'}),/valid value/);assert.equal(reviewIssue(typed,{priority:2,tags:['a']}),null);
});

test('Universal review supports optional, nullable and nested fields, exact off/zero values, metadata isolation, and privacy-safe completed receipts',async()=>{
 const {reviewContract,reviewIssue,reviewedResult,reviewPayload}=await import('./review-contract.mjs');
 const {nangoPayload}=await import('./nango-tools.mjs');const {publicRun}=await import('./workflow-results.mjs');
 const a={op:'ng:fixture',provider:'nango',key:'create-item',title:'Create item',tool:'Fixture',type:'dynamic',write:true,fields:[{name:'input',type:'object',required:true},{name:'goal',type:'string',required:true,description:'The overall task'}, {name:'intent',type:'string',required:true,description:'How this call helps'}],schema:{type:'object',properties:{goal:{type:'string'},intent:{type:'string'},input:{type:'object',properties:{name:{type:'string'},enabled:{type:'boolean'},price:{type:'number'},note:{type:['string','null']},details:{oneOf:[{type:'object',properties:{kind:{const:'text'},text:{type:'string'}},required:['kind','text']},{type:'object',properties:{kind:{const:'number'},number:{type:'number'}},required:['kind','number']}]}},required:['name','enabled','price','note','details']}},required:['input','goal','intent']}};
 const p={input:{name:'QA',enabled:false,price:0,note:null,details:{kind:'text',text:'Exact text'}},goal:'technical goal',intent:'technical intent'};
 const contract=reviewContract(a);const review=reviewPayload(p,contract.hidden);
 assert.deepEqual(contract.hidden,['goal','intent']);assert.ok(!Object.hasOwn(contract.schema.properties,'intent'));
 assert.equal(reviewIssue(contract,review),null);assert.equal(nangoPayload(a,p).input.note,null);assert.equal(nangoPayload(a,p).input.enabled,false);assert.equal(nangoPayload(a,p).input.price,0);
 const result=reviewedResult(contract,review);assert.ok(JSON.stringify(result).includes('Exact text'));assert.ok(!JSON.stringify(result).includes('technical'));
 const step={id:'1',op:a.op,type:'dynamic',write:true,status:'completed',preview:p,writeIntent:{state:'confirmed'},output:{verified:true,data:{id:'RAW_PROVIDER_IDENTIFIER',password:'DO_NOT_LEAK'}}};
 let run={live:true,prompt:'Create a record',registry:{[a.op]:a},steps:[step]};
 let pub=publicRun(run);assert.equal(pub.steps[0].preview,null);assert.ok(JSON.stringify(pub.steps[0].output.reviewed).includes('Exact text'));assert.ok(!JSON.stringify(pub.steps[0].output).includes('RAW_PROVIDER_IDENTIFIER'));assert.ok(!JSON.stringify(pub.steps[0].output).includes('DO_NOT_LEAK'));
 pub=publicRun({...run,prompt:'Create a record and give a privacy-friendly summary'});assert.equal(pub.steps[0].output?.reviewed,undefined);
 pub=publicRun({...run,steps:[{...step,writeIntent:{state:'uncertain'},status:'uncertain'}]});assert.equal(pub.steps[0].output?.reviewed,undefined);
});

test('Universal review renderer presents human-readable typed controls, spreadsheet table, and safe completed content instead of JSON',async()=>{
 const vm=await import('node:vm');const {reviewContract,reviewedResult}=await import('./review-contract.mjs');
 const html=await readFile(new URL('./index.html',import.meta.url),'utf8');
 // Run the exact frontend functions, not a separate renderer implementation.
 const src=html.slice(html.indexOf('function reviewLabel('),html.indexOf('function slideCard('))+html.slice(html.indexOf('function reviewedRows('),html.indexOf('function formatOutput('));
 const context=vm.createContext({e:v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),run:{qa:false},specFor:()=>null,approvalDrafts:new Map(),structuredClone});
 vm.runInContext(src,context);
 const action={type:'dynamic',provider:'composio',title:'Send Email',key:'GMAIL_SEND_EMAIL',fields:[{name:'to',type:'string'},{name:'subject',type:'string'},{name:'body',type:'string'}],schema:{type:'object',properties:{to:{type:'string'},subject:{type:'string'},body:{type:'string',description:'INTERNAL SCHEMA INSTRUCTION'},attachments:{type:'array',items:{type:'object',properties:{file_id:{type:'string'}},required:['file_id']}}},required:['to','subject','body']}};
 const payload={to:'qa@example.com',subject:'Test subject',body:'Actual draft <unsafe>',attachments:[{file_id:'file-qa'}]};
 const step={op:'qa',type:'dynamic',review:reviewContract(action)};
 const rendered=context.reviewGeneric(step,payload);
 assert.match(rendered,/Destination/);assert.match(rendered,/Content/);assert.match(rendered,/Attachments/);
 assert.match(rendered,/id="payload-subject"[^>]*value="Test subject"/);assert.match(rendered,/<textarea[^>]*>Actual draft &lt;unsafe&gt;<\/textarea>/);
 assert.match(rendered,/value="file-qa"/);assert.ok(!rendered.includes('INTERNAL SCHEMA INSTRUCTION'));assert.ok(!rendered.includes('[object Object]'));assert.ok(!rendered.includes('&quot;file_id&quot;:'));
 const sheets={type:'dynamic',provider:'nango',key:'append_rows',title:'Append rows',fields:[],schema:{type:'object',properties:{values:{type:'array',items:{type:'array',items:{type:'number'}}}},required:['values']}};
 assert.match(context.reviewGeneric({review:reviewContract(sheets)},{values:[[12,13],[14,15]]}),/review-data-table/);
 const emailResult=reviewedResult(step.review,payload);const receipt=context.reviewedRows(emailResult.fields);assert.match(receipt,/Actual draft &lt;unsafe&gt;/);assert.ok(!receipt.includes('<unsafe>'));
 const unsupported={type:'dynamic',provider:'pipedream',title:'Upload file',key:'upload_file',fields:[{name:'file_content',type:'string',required:true}]};
 assert.ok(!context.reviewGeneric({review:reviewContract(unsupported)},{file_content:'RAW_BINARY_DATA'}).includes('RAW_BINARY_DATA'));
});

test('Recovery scheduling honors daily reset, provider backoff and bounded attempts without replaying confirmed checkpoints',async()=>{
 const {executionError,classifyFailure,recoverySchedule,resumeCheckpoint}=await import('./execution-engine.mjs');
 const now=Date.UTC(2026,11,29,3,0),reset=Date.UTC(2026,11,30,0,0)+1000;
 const q=executionError('quota',{scope:'user_model',retryAt:reset});
 assert.equal(classifyFailure(q).scope,'user_model');
 const recovery=recoverySchedule(q,null,now);assert.equal(recovery.retryAt,reset);assert.equal(recovery.attempts,1);
 const rate=recoverySchedule(executionError('rate_limit',{retryAfter:120}),null,now);assert.equal(rate.retryAt,now+120000);
 assert.equal(recoverySchedule(executionError('authorization'),null,now),null);
 assert.equal(recoverySchedule(q,{attempts:6,startedAt:now},now),null);
 const confirmed={phase:'confirmed',data:{id:'real'}};resumeCheckpoint(confirmed);assert.deepEqual(confirmed,{phase:'confirmed',data:{id:'real'}});
 const pending={phase:'failed',calls:4,params:{id:'real'},transients:2,prepareAttempts:3};resumeCheckpoint(pending);assert.equal(pending.calls,0);assert.deepEqual(pending.params,{id:'real'});
});
test('Grounded handoff binds exact verified same-account IDs and requested PDF format, not ambiguous or foreign resources',async()=>{
 const {groundedHandoff}=await import('./execution-engine.mjs');
 const action={key:'create-design-export-job',write:true,fields:[{name:'designId',required:true},{name:'format',required:true}],schema:{properties:{format:{oneOf:[{type:'object',required:['type'],properties:{type:{const:'pdf'}}},{type:'object',required:['type'],properties:{type:{const:'png'}}}]}}}};
 const step={slug:'canva',provider:'nango',connectionId:'owner'};
 const prior={...step,status:'completed',output:{verified:true,data:{design:{id:'real-design'}}}};
 assert.deepEqual(groundedHandoff(action,[prior],step,'Export design as PDF'),{designId:'real-design',format:{type:'pdf'}});
 assert.equal(groundedHandoff(action,[{...prior,connectionId:'other'}],step,'Export as PDF'),null);
 assert.equal(groundedHandoff(action,[prior,{...prior,output:{verified:true,data:{design:{id:'different'}}}}],step,'Export PDF'),null);
 assert.equal(groundedHandoff(action,[prior],step,'Export PNG'),null);
 assert.equal(groundedHandoff({...action,key:'delete-design'},[prior],step,'Delete design'),null);
});
test('Durable scheduled workflow resumes after service restart without browser polling or replaying completed steps',async()=>{
 const crypto=await import('node:crypto');const data=await mkdtemp(path.join(os.tmpdir(),'astra-recovery-test-')),id=crypto.randomUUID(),rid=crypto.randomUUID();
 const at=new Date().toISOString();
 const run={id:rid,name:'Resume after wait',prompt:'Prepare a report',live:false,status:'waiting',createdAt:at,updatedAt:at,registry:{},log:[],steps:[
  {id:'1',op:'astra.compose',status:'completed',title:'Already completed',type:'document',tool:'AURA',write:false,output:{body:'Original saved result'}},
  {id:'2',op:'astra.analyze',status:'waiting',title:'Recover automatically',type:'document',tool:'AURA',write:false,recoveryState:{attempts:1,startedAt:Date.now(),retryAt:Date.now()+1500,kind:'rate_limit',scope:'app'}},
  {id:'3',op:'gmail.send',status:'pending',title:'Email review',type:'email',tool:'Gmail',write:true}
 ]};
 const file=path.join(data,id+'.json');await writeFile(file,JSON.stringify({id,live:false,runs:[run],createdAt:at}));
 const {proc}=await start(data,18991);
 try{
  let result;for(let i=0;i<60;i++){await wait(150);result=JSON.parse(await readFile(file,'utf8')).runs[0];if(result.status==='approval')break}
  assert.equal(result.status,'approval');assert.equal(result.steps[0].output.body,'Original saved result');assert.equal(result.steps[1].status,'completed');assert.equal(result.steps[1].recovered,true);
  assert.equal(result.steps[2].status,'approval');assert.equal(result.steps[2].writeIntent,undefined);assert.equal(result.steps[2].output,undefined);
  assert.ok(result.log.some(x=>x.detail.includes('Automatically resuming')));assert.equal(result.log.filter(x=>x.detail==='Started: Already completed').length,0);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('Workflow credits: isolate founder/public allowances, reserve shared capacity before starting, protect active runs and charge exactly once',async()=>{
 const {createCreditLedger,workflowQuote}=await import('./credits.mjs');
 const data=await mkdtemp(path.join(os.tmpdir(),'aura-credits-'));let time=Date.UTC(2026,11,28,23,55);
 const opts={file:path.join(data,'ledger.json'),legacyUsageFile:path.join(data,'legacy.json'),regularCredits:50,founderCredits:250,publicCapacity:40,founderCapacity:250,clock:()=>time};
 const steps=[{op:'dynamic.read',type:'dynamic',slug:'example',write:false,title:'Read',instruction:'Read data'}];
 const publicUser='public-user',other='other-user',founder='founder-user';
 try{
  let l=createCreditLedger(opts);assert.deepEqual(workflowQuote(steps),{credits:4,capacity:18});
  assert.equal(l.snapshot(publicUser,'public').available,50);assert.equal(l.snapshot(founder,'founder').available,250);
  const reserve=(owner,kind,runId)=>l.reserve({owner,kind,runId,steps});
  assert.equal(reserve(publicUser,'public','r1').charged,4);assert.equal(l.snapshot(publicUser,'public').available,46);
  assert.equal(reserve(publicUser,'public','r1').charged,4);assert.equal(l.snapshot(publicUser,'public').available,46);
  assert.throws(()=>reserve(other,'public','r1'),/ownership/);
  assert.equal(reserve(other,'public','r2').charged,4);
  assert.throws(()=>reserve(other,'public','r3'),/capacity/);assert.equal(l.snapshot(other,'public').available,46);
  // Planning cannot consume the 36 slots reserved to accepted workflows.
  for(let i=0;i<4;i++)l.consume({owner:other,kind:'public'});
  assert.throws(()=>l.consume({owner:other,kind:'public'}),/usage limit/);
  // Founder has a separate capacity pool, even after public reaches its limit.
  assert.equal(reserve(founder,'founder','rf').charged,4);
  assert.equal(l.snapshot(founder,'founder').available,246);
  // Reserve + consume are persisted across service restarts; no extra
  // customer debit on recovery, and both admitted users retain their slots.
  l=createCreditLedger(opts);
  for(let i=0;i<18;i++)l.consume({owner:publicUser,kind:'public',runId:'r1',steps});
  for(let i=0;i<18;i++)l.consume({owner:other,kind:'public',runId:'r2',steps});
  assert.equal(l.snapshot(publicUser,'public').available,46);assert.equal(l.snapshot(other,'public').available,46);
  assert.throws(()=>l.consume({owner:other,kind:'public',runId:'r2',steps}),/usage limit/);
  l.finish(publicUser,'r1');
  time+=10*60000;assert.equal(l.snapshot(other,'public').available,50);
  l.consume({owner:other,kind:'public',runId:'r2',steps}); // recovery after reset: no extra charge
  l.finish(other,'r2');assert.equal(l.snapshot(other,'public').available,50);
  assert.equal(l.snapshot(founder,'founder').available,250);
 }finally{await rm(data,{recursive:true,force:true})}
});
test('Credit ledger migrates prior public usage without blocking founder, reconciles a crash before plan commit and safely grandfathers prior runs',async()=>{
 const {createCreditLedger}=await import('./credits.mjs');const data=await mkdtemp(path.join(os.tmpdir(),'aura-credit-migrate-'));let time=Date.UTC(2026,11,29,2);
 const file=path.join(data,'ledger.json'),legacyUsageFile=path.join(data,'legacy-model.json');
 const steps=[{op:'astra.analyze',type:'document',write:false,title:'Analyze'}];
 try{
  await writeFile(legacyUsageFile,JSON.stringify({day:'2026-12-29',count:30}));
  let l=createCreditLedger({file,legacyUsageFile,publicCapacity:30,founderCapacity:250,clock:()=>time});
  assert.throws(()=>l.beginPlanning('regular','public'),/capacity/);
  l.beginPlanning('owner','founder');l.consume({owner:'owner',kind:'founder'});
  l.reserve({owner:'owner',kind:'founder',runId:'interrupted',steps});assert.equal(l.snapshot('owner','founder').available,246);
  l=createCreditLedger({file,legacyUsageFile,publicCapacity:30,founderCapacity:250,clock:()=>time});
  l.reconcile((_owner,id)=>id==='interrupted'?'plan':null);
  assert.equal(l.snapshot('owner','founder').available,250);
  l.consume({owner:'owner',kind:'founder',runId:'old-approved',steps});
  assert.equal(l.snapshot('owner','founder').available,250); // old plan not charged retroactively
  l.finish('owner','old-approved');
  assert.equal(JSON.parse(await readFile(file,'utf8')).runs['old-approved'].remaining,0);
 }finally{await rm(data,{recursive:true,force:true})}
});

test('Pilot capacity admission under 60 account requests is bounded: no credits charged for rejected starts; release unused reservations',async()=>{
 const {createCreditLedger}=await import('./credits.mjs');const data=await mkdtemp(path.join(os.tmpdir(),'aura-credit-load-'));
 const file=path.join(data,'ledger.json'),steps=[{op:'dynamic.read',type:'dynamic',write:false,slug:'app'}];
 try{
  const l=createCreditLedger({file,legacyUsageFile:path.join(data,'missing.json'),regularCredits:4,publicCapacity:300});
  const accepted=[],deferred=[];
  for(let i=0;i<60;i++){
   const owner='u'+i,runId='r'+i;
   try{l.reserve({owner,kind:'public',runId,steps});accepted.push({owner,runId});assert.equal(l.snapshot(owner,'public').available,0)}
   catch(e){assert.equal(e.status,429);deferred.push({owner,runId});assert.equal(l.snapshot(owner,'public').available,4)}
  }
  assert.equal(accepted.length,16);assert.equal(deferred.length,44);
  // New runs for a credit-exhausted account may not start while the accepted
  // run still completes using its reserved quota; the founder remains independent.
  const first=accepted[0];assert.throws(()=>l.reserve({owner:first.owner,kind:'public',runId:'unfunded',steps}),/credits/);
  l.consume({...first,kind:'public',steps});l.finish(first.owner,first.runId);
  l.reserve({...deferred[0],kind:'public',steps});assert.equal(l.snapshot(deferred[0].owner,'public').available,0);
  for(const admitted of accepted.slice(1))l.consume({...admitted,kind:'public',steps});
  assert.equal(JSON.parse(await readFile(file,'utf8')).daily.public,16);
 }finally{await rm(data,{recursive:true,force:true})}
});

test('verified export hands actual PDF bytes to the reviewed Gmail MIME, not a job ID or URL',async()=>{
 const {exportCanvaPdf,storePdf,loadPdf,gmailMime,confirmedMessage}=await import('./file-handoff.mjs');
 const {makeWriteIntent,approvalMatches}=await import('./execution-engine.mjs');
 const root=await mkdtemp(path.join(os.tmpdir(),'aura-file-test-'));const owner='u-'+'a'.repeat(64);
 const actual=Buffer.from('%PDF-1.4\nQA fixture\n%%EOF\n'),state={},calls=[];
 try{
  const bytes=await exportCanvaPdf({designId:'DA_test',state,wait:async()=>{},call:async(method,url,body)=>{calls.push({method,url,body});return {job:{id:'job_test',status:method==='POST'?'in_progress':'success',...(method==='GET'?{urls:['https://export-download.canva.com/qa.pdf']}:{})}}},download:async(url,opts)=>{assert.equal(url,'https://export-download.canva.com/qa.pdf');assert.equal(opts.redirect,'error');return new Response(actual,{headers:{'Content-Type':'application/pdf'}})}});
  assert.equal(calls.length,2);assert.equal(calls[0].body.design_id,'DA_test');assert.equal(calls[1].url,'/rest/v1/exports/job_test');assert.deepEqual(bytes,actual);
  const ref=storePdf(root,owner,bytes,'Financial Summary');const file=loadPdf(root,owner,ref);
  assert.throws(()=>loadPdf(root,'u-'+'b'.repeat(64),ref),/missing/);
  assert.throws(()=>loadPdf(root,owner,{...ref,size:99}),/changed/);
  const p={to:'qa@example.com',subject:'QA',body:'The PDF is attached.'};
  assert.throws(()=>gmailMime(p,[]),/no verified file/);
  const raw=Buffer.from(gmailMime(p,[file]),'base64url').toString();
  assert.match(raw,/multipart\/mixed/);assert.match(raw,/Content-Disposition: attachment; filename="Financial Summary.pdf"/);
  assert.ok(raw.includes(actual.toString('base64')));
  const step={id:'step-1',attachmentFiles:[ref]},action={op:'test'},account=null;
  const intent=makeWriteIntent({runId:'run-1',step,action,account,payload:p});
  assert.ok(approvalMatches(intent,{runId:'run-1',step,action,account,payload:p}));
  assert.equal(approvalMatches(intent,{runId:'run-1',step:{...step,attachmentFiles:[{...ref,name:'Changed.pdf'}]},action,account,payload:p}),false);
  assert.equal(confirmedMessage({data:{id:'message_123'}}),'message_123');assert.throws(()=>confirmedMessage({successful:true}));
 }finally{await rm(root,{recursive:true,force:true})}
});
test('pending exports resume existing job and reject fake or non-Canva file links',async()=>{
 const {exportCanvaPdf}=await import('./file-handoff.mjs');const actual=Buffer.from('%PDF-1.4\nqa\n%%EOF\n'),state={jobId:'verified_job',designId:'verified_design'};let calls=0;
 const call=async(method,url)=>{calls++;assert.equal(method,'GET');assert.equal(url,'/rest/v1/exports/verified_job');return {job:{id:'verified_job',status:'success',urls:['https://export-download.canva.com/file.pdf']}}};
 assert.deepEqual(await exportCanvaPdf({designId:'verified_design',state,call,download:async()=>new Response(actual)}),actual);assert.equal(calls,1);
 await assert.rejects(exportCanvaPdf({designId:'verified_design',state,call,download:async()=>new Response('not a PDF')}),/not a complete PDF/);
 await assert.rejects(exportCanvaPdf({designId:'verified_design',state,call:async()=>({job:{id:'verified_job',status:'success',urls:['https://example.com/file.pdf']}}),download:async()=>{assert.fail('untrusted URL fetched')}}),/address could not be verified/);
});
test('Gmail attachment readback verifies exact PDF bytes and detects silent stripping',async()=>{
 const {verifyGmailFiles,storePdf}=await import('./file-handoff.mjs');const root=await mkdtemp(path.join(os.tmpdir(),'aura-email-check-'));
 try{const bytes=Buffer.from('%PDF-1.4\nattachment check\n%%EOF\n'),f=storePdf(root,'u-'+'a'.repeat(64),bytes,'Demo');
 const part={filename:f.name,mimeType:'application/pdf',body:{size:f.size,attachmentId:'attachment1'}};
 let checked=0;const call=async(url)=>{checked++;return url.includes('/attachments/')?{data:bytes.toString('base64url'),size:bytes.length}:{payload:{parts:[part]}}};
 assert.equal(await verifyGmailFiles({messageId:'m1',files:[f],call}),true);assert.equal(checked,2);
 assert.equal(await verifyGmailFiles({messageId:'m1',files:[f],call:async()=>({payload:{parts:[]}})}),false);
 assert.equal(await verifyGmailFiles({messageId:'m1',files:[f],call:async(url)=>url.includes('/attachments/')?{data:'YQ'}:{payload:{parts:[part]}}}),false);
 }finally{await rm(root,{recursive:true,force:true})}
});

test('server workflow: export verified PDF, review actual download and edit email, send exactly once with Gmail readback',async()=>{
 const crypto=await import('node:crypto'),data=await mkdtemp(path.join(os.tmpdir(),'aura-pdf-flow-')),stub=path.join(data,'mock.mjs'),owner='u-'+'c'.repeat(64),enduser='astra-studio-'+owner,at=new Date().toISOString(),session=crypto.randomUUID();
 const pdf=Buffer.from('%PDF-1.4\nverified test bytes\n%%EOF\n'),file64=pdf.toString('base64url');
 const exportAction={op:'ng:export',key:'create-design-export-job',provider:'nango',slug:'canva',configKey:'canva',tool:'Canva',title:'Export design',write:false,type:'dynamic',fields:[],schema:{type:'object',properties:{}}};
 const mailAction={op:'cp:send',key:'GMAIL_SEND_EMAIL',provider:'composio',slug:'gmail',configKey:'gmail',tool:'Gmail',title:'Send email',write:true,type:'dynamic',fields:[],schema:{type:'object',properties:{}}};
 const run={id:'pdf-run',name:'PDF handoff',prompt:'Export the Canva slide as PDF and send me an email with the PDF attached',live:true,status:'running',registry:{[exportAction.op]:exportAction,[mailAction.op]:mailAction},steps:[{id:'1',op:'ng:import',title:'Create presentation',tool:'Canva',slug:'canva',provider:'nango',connectionId:'ng_canva',status:'completed',write:true,output:{verified:true,data:{design:{id:'DA_verified',title:'Report'}},artifact:{kind:'presentation',draft:{title:'Report',slides:[]}}}},{id:'2',op:exportAction.op,title:'Export Canva PDF',instruction:'Export as PDF',tool:'Canva',slug:'canva',provider:'nango',connectionId:'ng_canva',write:false,type:'dynamic',status:'pending'},{id:'3',op:mailAction.op,title:'Send email with PDF attachment',instruction:'Send to me',tool:'Gmail',slug:'gmail',provider:'composio',connectionId:'ca_gmail',write:true,type:'dynamic',status:'pending'}],createdAt:at,updatedAt:at,log:[]};
 const old=structuredClone(run);old.id='old-pdf-run';old.status='completed';old.steps[1].status='completed';old.steps[1].output={verified:true,data:{job:{id:'old_job'}}};old.steps[2].status='completed';old.steps[2].output={verified:true,receipt:'old_message'};
 await writeFile(path.join(data,owner+'.json'),JSON.stringify({id:owner,live:true,user:{email:'qa@example.test',name:'QA',sub:'qa'},createdAt:at,runs:[run,old]}));
 await writeFile(path.join(data,'auth-'+session+'.json'),JSON.stringify({workspaceId:owner,email:'qa@example.test',expiresAt:Date.now()+3600000}));
 await writeFile(stub,`
 import fs from 'node:fs';import assert from 'node:assert/strict';
 const owner=${JSON.stringify(enduser)},dir=process.env.ASTRA_DATA_DIR,bytes=Buffer.from(${JSON.stringify(file64)},'base64url'),reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});
 globalThis.fetch=async(url,opt={})=>{const u=new URL(String(url)),b=opt.body?JSON.parse(opt.body):{};
 if(u.hostname==='api.nango.dev'){
 if(u.pathname==='/connections')return reply({connections:[{connection_id:'ng_canva',provider:'canva',provider_config_key:'canva',tags:{end_user_id:owner}}]});
 if(u.pathname==='/proxy/rest/v1/exports'){assert.equal(b.design_id,'DA_verified');assert.equal(b.format.type,'pdf');fs.appendFileSync(dir+'/trace','export\\n');return reply({job:{id:'job1',status:'success',urls:['https://export-download.canva.com/report.pdf']}})}
 }
 if(u.hostname==='export-download.canva.com')return new Response(bytes);
 if(u.hostname==='api.openai.com')return reply({choices:[{message:{content:JSON.stringify({parameters:{to:'qa@example.test',subject:'Draft',body:'PDF attached.'}})}}]});
 if(u.hostname==='backend.composio.dev'){
 if(u.pathname.endsWith('/connected_accounts'))return reply({items:[{user_id:owner,id:'ca_gmail',status:'ACTIVE',toolkit:{slug:'gmail'},auth_config:{id:'ac_gmail'}}]});
 if(u.pathname.endsWith('/tools/execute/proxy')){
 assert.equal(b.connected_account_id,'ca_gmail');assert.equal(b.user_id,owner);
 if(b.endpoint.endsWith('/messages/send')){const raw=Buffer.from(b.body.raw,'base64url').toString();assert.match(raw,/multipart\\/mixed/);assert.ok(raw.includes(bytes.toString('base64')));assert.ok(raw.includes(Buffer.from('Edited subject').toString('base64')));fs.appendFileSync(dir+'/trace','send\\n');return reply({status:200,data:{id:'message1'}})}
 if(b.endpoint.includes('/attachments/'))return reply({status:200,data:{data:bytes.toString('base64url'),size:bytes.length}});
 if(b.endpoint.includes('/messages/message1?'))return reply({status:200,data:{payload:{parts:[{filename:'Report.pdf',mimeType:'application/pdf',body:{size:bytes.length,attachmentId:'att1'}}]}}});
 }}
 throw Error('Unexpected request '+u.hostname+u.pathname);
 };
 `);
 const extra={GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock',NANGO_API_KEY:'mock',COMPOSIO_API_KEY:'mock'};
 const cookie='astra_session='+session+'.'+crypto.createHmac('sha256','test-secret').update(session).digest('base64url');let proc;
 try{const instance=await start(data,18989,extra,['--import',stub]);proc=instance.proc;const base=instance.base;
 const api=async(p,body)=>{const res=await fetch(base+'/api/runs/'+run.id+p,{headers:{cookie,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});return {status:res.status,data:await res.json()}};
 let r;for(let i=0;i<100;i++){r=(await api('')).data;if(['approval','blocked'].includes(r.status))break;await wait(100)}
 assert.equal(r.status,'approval',JSON.stringify(r.steps.map(x=>({status:x.status,error:x.error}))));
 assert.equal(r.steps[1].output.artifact.file.name,'Report.pdf');assert.equal(r.steps[2].attachments[0].name,'Report.pdf');
 assert.equal((await readFile(path.join(data,'trace'),'utf8')).trim(),'export');
 const url=r.steps[2].attachments[0].download;assert.equal((await fetch(base+url)).status,401);
 const download=await fetch(base+url,{headers:{cookie}});assert.equal(download.status,200);assert.deepEqual(Buffer.from(await download.arrayBuffer()),pdf);
 assert.equal((await api('/approve',{stepId:'3',payload:{to:'bad',subject:'Draft',body:'PDF attached.'}})).status,400);
 const edited={to:'qa@example.test',subject:'Edited subject',body:'PDF attached.'};
 assert.equal((await api('/validate-preview',{stepId:'3',payload:edited})).data.valid,true);
 assert.equal((await api('/approve',{stepId:'3',payload:edited})).status,200);
 for(let i=0;i<100;i++){r=(await api('')).data;if(['completed','blocked'].includes(r.status))break;await wait(100)}
 assert.equal(r.status,'completed',JSON.stringify(r.steps.map(x=>({status:x.status,error:x.error}))));
 assert.match(r.steps[2].output.summary,/exact PDF attachment/);assert.equal((await readFile(path.join(data,'trace'),'utf8')).trim(),'export\nsend');
 const historical=await fetch(base+'/api/runs/old-pdf-run',{headers:{cookie}}).then(r=>r.json());assert.equal(historical.steps[1].output.recoverPdf,true);assert.match(historical.steps[2].output.summary,/no verified attachment/);
 const recover=()=>fetch(base+'/api/runs/old-pdf-run/recover-pdf',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify({stepId:'2'})}).then(r=>r.json());
 const recovered=await recover();assert.equal(recovered.steps[1].output.artifact.file.name,'Report.pdf');assert.match(recovered.steps[1].output.summary,/No email was resent/);
 assert.equal((await recover()).steps[1].output.artifact.kind,'pdf');assert.equal((await readFile(path.join(data,'trace'),'utf8')).trim(),'export\nsend\nexport');

 }finally{proc?.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('Search intent automatically replaces incorrect header mutation, never asks approval, and delivers document content',async()=>{
 const crypto=await import('node:crypto'),data=await mkdtemp(path.join(os.tmpdir(),'aura-doc-intent-')),stub=path.join(data,'mock.mjs'),owner='u-'+'d'.repeat(64),enduser='astra-studio-'+owner,at=new Date().toISOString(),session=crypto.randomUUID();
 const bad={op:'cp:header',key:'GOOGLEDOCS_CREATE_HEADER',provider:'composio',slug:'googledocs',configKey:'googledocs',tool:'Google Docs',title:'Create header',write:true,type:'dynamic',fields:[],schema:{type:'object',properties:{documentId:{type:'string'}},required:['documentId']}};
 const read={...bad,op:'cp:read',key:'GOOGLEDOCS_GET_DOCUMENT_BY_ID',title:'Read document',write:false};
 const run={id:'doc-run',name:'Find and read',prompt:'Find the document titled "Financial Report" and read the report',live:true,status:'approval',registry:{[bad.op]:bad,[read.op]:read},steps:[{id:'1',op:bad.op,title:'Search for Google Docs Report',instruction:'Find the document titled "Financial Report"',tool:'Google Docs',slug:'googledocs',provider:'composio',connectionId:'ca_docs',status:'approval',write:true,type:'dynamic',preview:{documentId:''}},{id:'2',op:read.op,title:'Read the report',instruction:'Read the report',tool:'Google Docs',slug:'googledocs',provider:'composio',connectionId:'ca_docs',status:'pending',write:false,type:'dynamic'}],createdAt:at,updatedAt:at,log:[]};
 await writeFile(path.join(data,owner+'.json'),JSON.stringify({id:owner,live:true,user:{email:'qa@example.test',name:'QA',sub:'qa'},createdAt:at,runs:[run]}));
 await writeFile(path.join(data,'auth-'+session+'.json'),JSON.stringify({workspaceId:owner,email:'qa@example.test',expiresAt:Date.now()+3600000}));
 await writeFile(stub,`
 import fs from 'node:fs';import assert from 'node:assert/strict';
 const owner=${JSON.stringify(enduser)},dir=process.env.ASTRA_DATA_DIR,reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});
 globalThis.fetch=async(url,opt={})=>{const u=new URL(String(url)),b=opt.body?JSON.parse(opt.body):{};
 if(u.hostname==='backend.composio.dev'){
  if(u.pathname.endsWith('/connected_accounts'))return reply({items:['googledrive','googledocs'].map((slug,i)=>({user_id:owner,id:i?'ca_docs':'ca_drive',status:'ACTIVE',toolkit:{slug},auth_config:{id:'ac_'+slug}}))});
  if(u.pathname.endsWith('/tools')&&u.searchParams.get('search')==='GOOGLEDOCS_GET_DOCUMENT_BY_ID')return reply({items:[{slug:'GOOGLEDOCS_GET_DOCUMENT_BY_ID',toolkit:{slug:'googledocs'},input_parameters:{type:'object',properties:{documentId:{type:'string'}},required:['documentId']}}]});
  if(u.pathname.endsWith('/tools')&&u.searchParams.get('toolkit_slug')==='googledrive')return reply({items:[{slug:'GOOGLEDRIVE_FIND_FILE',toolkit:{slug:'googledrive'},tags:['readOnlyHint'],input_parameters:{type:'object',properties:{q:{type:'string'},page_size:{type:'integer'},fields:{type:'string'}},required:['q']}}]});
  if(u.pathname.endsWith('/tool_router/session')&&b.connected_accounts.googledrive){assert.equal(b.connected_accounts.googledrive[0],'ca_drive');return reply({session_id:'session_drive'})}
  if(u.pathname.endsWith('/tool_router/session/session_drive/execute')){assert.equal(b.account,'ca_drive');assert.equal(b.tool_slug,'GOOGLEDRIVE_FIND_FILE');assert.match(b.arguments.q,/name = 'Financial Report'/);fs.appendFileSync(dir+'/trace','search\\n');return reply({result_type:'completed',data:{files:[{id:'verified_doc_12345',name:'Financial Report',mimeType:'application/vnd.google-apps.document'}]}})}
  if(u.pathname.endsWith('/tool_router/session/session_drive')&&opt.method==='DELETE')return reply({});
  if(u.pathname.endsWith('/tool_router/session')){assert.equal(b.connected_accounts.googledocs[0],'ca_docs');return reply({session_id:'session_docs'})}
  if(u.pathname.endsWith('/tool_router/session/session_docs/execute')){assert.equal(b.account,'ca_docs');assert.equal(b.arguments.documentId,'verified_doc_12345');fs.appendFileSync(dir+'/trace','read\\n');return reply({result_type:'completed',data:{documentId:'verified_doc_12345',title:'Financial Report',body:{content:[{paragraph:{elements:[{textRun:{content:'Revenue 100, costs 40.'}}]}}]}}})}
  if(u.pathname.endsWith('/tool_router/session/session_docs')&&opt.method==='DELETE')return reply({});
  if(u.pathname.endsWith('/tools/execute/proxy')){
   assert.equal(b.user_id,owner);assert.equal(b.method,'GET');const dest=new URL(b.endpoint);
   if(dest.pathname==='/drive/v3/files'){assert.equal(b.connected_account_id,'ca_drive');assert.match(dest.searchParams.get('q'),/name = 'Financial Report'/);fs.appendFileSync(dir+'/trace','search\\n');return reply({status:200,data:{files:[{id:'verified_doc_12345',name:'Financial Report',mimeType:'application/vnd.google-apps.document'}]}})}
   if(dest.pathname==='/v1/documents/verified_doc_12345'){assert.equal(b.connected_account_id,'ca_docs');fs.appendFileSync(dir+'/trace','read\\n');return reply({status:200,data:{documentId:'verified_doc_12345',title:'Financial Report',body:{content:[{paragraph:{elements:[{textRun:{content:'Revenue 100, costs 40.'}}]}}]}}})}
  }
 }
 if(u.hostname==='api.openai.com')return reply({choices:[{message:{content:JSON.stringify({title:'Report',body:'Revenue 100, costs 40.'})}}]});
 throw Error('Unexpected request '+u.hostname+u.pathname);
 };
 `);
 const extra={GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock',COMPOSIO_API_KEY:'mock'};
 const cookie='astra_session='+session+'.'+crypto.createHmac('sha256','test-secret').update(session).digest('base64url');let proc;
 try{const instance=await start(data,18990,extra,['--import',stub]);proc=instance.proc;let r;
 for(let i=0;i<100;i++){r=await fetch(instance.base+'/api/runs/'+run.id,{headers:{cookie}}).then(x=>x.json());assert.notEqual(r.status,'approval');if(['completed','blocked'].includes(r.status))break;await wait(100)}
 assert.equal(r.status,'completed',JSON.stringify(r.steps.map(x=>({status:x.status,error:x.error}))));
 assert.equal(r.steps[0].write,false);assert.equal(r.steps[1].write,false);assert.equal(r.steps[1].output.body,'Revenue 100, costs 40.');assert.equal(r.steps[1].output.artifact.link,'https://docs.google.com/document/d/verified_doc_12345/edit');assert.equal((await readFile(path.join(data,'trace'),'utf8')).trim(),'search\nread');
 }finally{proc?.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});
test('No repair or attachment claim for a link-only email with optional empty attachments',async()=>{
 const {attachmentGoal,needsDraftRepair}=await import('./workflow-intent.mjs');
 const a={slug:'gmail',key:'GMAIL_SEND_EMAIL',write:true,reviewKind:'email_draft'};const s={title:'Send executive summary email',instruction:'Send the summary with a link to the report',status:'approval',preview:{to:'qa@example.test',body:'Here is the report link.',attachments:[]}};
 const r={live:true,prompt:'Send me a summary and link to the Google Docs report'};
 assert.equal(attachmentGoal(r,s),false);assert.equal(needsDraftRepair(r,s,a),false);
 assert.equal(needsDraftRepair({...r,prompt:'Email me the report as an attachment'},s,a),true);
});

test('Result screen contains only final verified deliverable and clear navigation, not the monitor or preparation controls',async()=>{
 const vm=await import('node:vm'),html=await readFile(new URL('./index.html',import.meta.url),'utf8');
 const run={name:'Analysis',live:true,status:'completed',steps:[{id:'1',status:'completed',title:'Search the source',output:{artifact:{kind:'document_link',link:'https://docs.google.com/document/d/source/edit'},body:'Source found'}},{id:'2',status:'completed',title:'Read and analyze',output:{artifact:{kind:'document_link',link:'https://docs.google.com/document/d/source/edit',title:'Report',text:'Actual completed analysis',verifiedAt:'2026-12-29',editable:false},body:'Actual completed analysis'}}]};
 const context=vm.createContext({run,e:x=>String(x??''),badge:()=>'',button:(id,label)=>'<button id="'+id+'">'+label+'</button>',icon:()=>'',friendlyNotice:x=>x});
 vm.runInContext(html.slice(html.indexOf('function formatOutput('),html.indexOf('function execution(')),context);
 const out=context.finalResult();assert.match(out,/Actual completed analysis/);assert.match(out,/Open in Google Docs/);assert.doesNotMatch(out,/Source found|Search the source|Workflow progress|Activity log|Preview · Review|Prepare the actual attachment/);
 assert.equal((out.match(/Open in Google Docs/g)||[]).length,1);
 assert.doesNotMatch(html.slice(html.indexOf('function approvalPanel('),html.indexOf('let reviewValidationTimer')),/App action:|Prepare verified attachment|Prepare editable preview/);
});

test('Saved link-only Gmail draft automatically becomes a real three-field email; no file or send before approval',async()=>{
 const crypto=await import('node:crypto'),data=await mkdtemp(path.join(os.tmpdir(),'aura-plain-mail-')),stub=path.join(data,'mock.mjs'),owner='u-'+'e'.repeat(64),enduser='astra-studio-'+owner,at=new Date().toISOString(),session=crypto.randomUUID();
 const action={op:'cp:send',key:'GMAIL_SEND_EMAIL',provider:'composio',slug:'gmail',configKey:'gmail',tool:'Gmail',title:'Send email',write:true,type:'dynamic',fields:[],schema:{type:'object',properties:{}}};
 const run={id:'mail-run',name:'Email link',prompt:'Send me an email with a link to the report',live:true,status:'approval',registry:{[action.op]:action},steps:[{id:'1',op:action.op,title:'Send executive summary email',instruction:'Send me the summary and link',tool:'Gmail',slug:'gmail',provider:'composio',connectionId:'ca_gmail',write:true,type:'dynamic',status:'approval',preview:{to:['me'],subject:'Report',body:'Here is the real report link: https://docs.google.com/document/d/verified_doc_12345/edit',attachment_filename:'attachment.txt',attachments:[]}}],createdAt:at,updatedAt:at,log:[]};
 await writeFile(path.join(data,owner+'.json'),JSON.stringify({id:owner,live:true,user:{email:'qa@example.test',name:'QA',sub:'qa'},createdAt:at,runs:[run]}));
 await writeFile(path.join(data,'auth-'+session+'.json'),JSON.stringify({workspaceId:owner,email:'qa@example.test',expiresAt:Date.now()+3600000}));
 await writeFile(stub,`
 import fs from 'node:fs';import assert from 'node:assert/strict';
 const owner=${JSON.stringify(enduser)},dir=process.env.ASTRA_DATA_DIR,reply=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});
 globalThis.fetch=async(url,opt={})=>{const u=new URL(String(url)),b=opt.body?JSON.parse(opt.body):{};
 if(u.hostname==='backend.composio.dev'){
  if(u.pathname.endsWith('/connected_accounts'))return reply({items:[{user_id:owner,id:'ca_gmail',status:'ACTIVE',toolkit:{slug:'gmail'},auth_config:{id:'ac_gmail'}}]});
  if(u.pathname.endsWith('/tools/execute/proxy')){assert.equal(b.connected_account_id,'ca_gmail');assert.equal(b.user_id,owner);assert.equal(b.method,'POST');assert.match(b.endpoint,/messages\/send$/);const raw=Buffer.from(b.body.raw,'base64url').toString();assert.match(raw,/To: qa@example.test/);assert.doesNotMatch(raw,/multipart|attachment.txt/);assert.ok(raw.includes(Buffer.from('Edited body').toString('base64')));fs.appendFileSync(dir+'/trace','send');return reply({status:200,data:{id:'message1'}})}
 }
 throw Error('Unexpected request '+u.hostname+u.pathname);
 };
 `.replace('messages/send$/','messages\\/send$/'));
 const extra={GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock',COMPOSIO_API_KEY:'mock'};
 const cookie='astra_session='+session+'.'+crypto.createHmac('sha256','test-secret').update(session).digest('base64url');let proc;
 try{const instance=await start(data,18991,extra,['--import',stub]);proc=instance.proc;const api=async(p,body)=>fetch(instance.base+'/api/runs/'+run.id+p,{headers:{cookie,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})}).then(x=>x.json());let r;
 for(let i=0;i<100;i++){r=await api('');if(r.steps[0].reviewKind==='email_draft'&&r.status==='approval'||r.status==='blocked')break;await wait(100)}
 assert.equal(r.status,'approval',JSON.stringify(r.steps.map(x=>({status:x.status,error:x.error}))));
 assert.deepEqual(r.steps[0].preview,{to:'qa@example.test',subject:'Report',body:run.steps[0].preview.body});assert.deepEqual(Object.keys(r.steps[0].review.schema.properties),['to','subject','body']);
 await assert.rejects(readFile(path.join(data,'trace')));
 assert.equal((await api('/validate-preview',{stepId:'1',payload:{to:'me',subject:'Report',body:'Edited body'}})).valid,false);
 await api('/approve',{stepId:'1',payload:{to:'qa@example.test',subject:'Report',body:'Edited body'}});
 for(let i=0;i<100;i++){r=await api('');if(['completed','blocked'].includes(r.status))break;await wait(100)}
 assert.equal(r.status,'completed',JSON.stringify(r.steps.map(x=>({status:x.status,error:x.error}))));assert.equal(await readFile(path.join(data,'trace'),'utf8'),'send');
 }finally{proc?.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});

test('Artifact proof: a create receipt alone is insufficient; exact Google Doc content and revision-based edits are read back, and Canva must return a real design link',async()=>{
 const {createVerifiedDoc,editVerifiedDoc,readCanva,providerCanva}=await import('./artifact-verification.mjs');
 const id='doc_qa',url='https://docs.googleapis.com/v1/documents/'+id;let body='\n',revision=1;const trace=[];
 const call=async(method,u,p)=>{trace.push(method+' '+u);if(method==='POST'&&u==='https://docs.googleapis.com/v1/documents')return {documentId:id};if(method==='GET'&&u===url)return {documentId:id,title:'Real report',revisionId:String(revision),body:{content:[{endIndex:body.length+1,paragraph:{elements:[{textRun:{content:body}}]}}]}};if(method==='POST'&&u===url+':batchUpdate'){assert.equal(p.writeControl.requiredRevisionId,String(revision));for(const r of p.requests){if(r.deleteContentRange){const {startIndex,endIndex}=r.deleteContentRange.range;body=body.slice(0,startIndex-1)+body.slice(endIndex-1)}if(r.insertText){const i=r.insertText.location.index-1;body=body.slice(0,i)+r.insertText.text+body.slice(i)}}revision++;return {documentId:id}}throw Error('unexpected '+method+' '+u)};
 const d=await createVerifiedDoc(call,{title:'Real report',body:'Original content.'});assert.equal(d.content,'Original content.\n');assert.equal(d.editable,true);assert.equal(d.revisionId,'2');assert.equal(trace.filter(x=>x.startsWith('GET')).length,2);
 const edit=await editVerifiedDoc(call,id,d.revisionId,'Approved edited content.');assert.equal(edit.content,'Approved edited content.\n');
 await assert.rejects(editVerifiedDoc(call,id,d.revisionId,'stale'),/changed/);
 await assert.rejects(createVerifiedDoc(async()=>({documentId:id}),{title:'Real report',body:'Report'}),/did not return the saved document/);
 await assert.rejects(readCanva(async()=>({job:{id:'job',status:'success'}}),'DA_real'),/usable link/);
 const c=await readCanva(async(method,u)=>{assert.equal(method,'GET');assert.match(u,/DA_real$/);return {design:{id:'DA_real',title:'Real slide',urls:{edit_url:'https://www.canva.com/design/DA_real/edit'},page_count:1}}},'DA_real');assert.equal(c.link,'https://www.canva.com/design/DA_real/edit');assert.equal(c.pageCount,1);
 const listing={id:'DA_real',title:'Real slide',page_count:1};
 assert.throws(()=>providerCanva(listing,'DA_real','https://www.canva.com/design/DA_other/edit'),/usable link/);
 assert.throws(()=>providerCanva({},'DA_real','https://www.canva.com/design/DA_real/edit'),/usable link/);
 assert.equal(providerCanva(listing,'DA_real','https://www.canva.com/design/DA_real/view-id/edit').linkSource,'confirmed_native_link');
});

test('fixed managed Docs route uses only registered operations and the original private account, without native proxy permissions',async()=>{
 const {fixedDocsTool}=await import('./composio.mjs');
 const calls=[],account={provider:'composio',providerSlug:'googledocs',slug:'googledocs',configKey:'googledocs',id:'ca_qa',authConfigId:'ac_qa'};
 const cp=async(url,opt={})=>{calls.push([url,opt.body?JSON.parse(opt.body):null]);if(url.startsWith('/tools?'))return {items:[{slug:'GOOGLEDOCS_CREATE_DOCUMENT',toolkit:{slug:'googledocs'},input_parameters:{type:'object',properties:{title:{type:'string'},text:{type:'string'}},required:['title','text']}}]};if(url==='/tool_router/session')return {session_id:'session_qa'};if(url.endsWith('/execute'))return {result_type:'completed',data:{documentId:'test-doc'}};return {}};
 const result=await fixedDocsTool(cp,'user_qa',account,'GOOGLEDOCS_CREATE_DOCUMENT',()=>({title:'QA',text:'approved'}));
 assert.equal(result.documentId,'test-doc');assert.equal(calls[1][1].connected_accounts.googledocs[0],'ca_qa');assert.equal(calls[2][1].account,'ca_qa');assert.equal(calls[2][1].arguments.text,'approved');
 await assert.rejects(fixedDocsTool(cp,'user_qa',account,'GOOGLEDOCS_DELETE_DOCUMENT',()=>({})));
 await assert.rejects(fixedDocsTool(cp,'user_qa',account,'GOOGLEDOCS_CREATE_DOCUMENT',()=>({title:'QA',text:'approved',unexpected:'bad'})));
});

test('saved-artifact review renders in the execution screen, not the plan screen',async()=>{
 const source=await readFile(new URL('./index.html',import.meta.url),'utf8');
 const plan=source.slice(source.indexOf('function plan(){'),source.indexOf('function statusBadge('));
 const execution=source.slice(source.indexOf('function execution(){'),source.indexOf('async function decision('));
 assert.ok(!plan.includes("run.status==='artifact_review'"));
 assert.ok(execution.includes("run.status==='artifact_review'")&&execution.includes('actualArtifact(step)')&&execution.includes('Continue workflow'));
});

test('Artifact recovery checks a unique same-account Canva design, accepts wrapped readback, and never trusts an unrelated native link',async()=>{
 const {ownedCanvaMatch,providerCanva,readCanva}=await import('./artifact-verification.mjs');
 const {importJob,canvaResult}=await import('./presentation-draft.mjs');
 const at=Date.now(),item={id:'DA_real',title:'Approved slide',created_at:new Date(at+2000).toISOString(),page_count:1};
 const read={content:[{type:'text',text:JSON.stringify({design:item})}]};
 const native='https://www.canva.com/design/DA_real/view-id/edit';
 assert.equal((await readCanva(async()=>read,'DA_real',native)).link,native);
 const job=importJob({content:[{text:JSON.stringify({job:{id:'job_qa',status:'success',result:{designs:[{id:item.id,urls:{editUrl:native}}]}}})}]});
 assert.equal(canvaResult(job,{title:item.title,slides:[]}).artifact.link,native);
 assert.throws(()=>providerCanva(read,'DA_real','https://www.canva.com/design/DA_wrong/edit'));
 const wrapped={data:{body:JSON.stringify({items:[item,{...item,id:'DA_old',created_at:at-86400000}]})}};
 assert.deepEqual(ownedCanvaMatch(wrapped,{title:item.title,dispatchedAt:at}),item);
 assert.throws(()=>ownedCanvaMatch({items:[item,{...item,id:'DA_other'}]},{title:item.title,dispatchedAt:at}));
 assert.throws(()=>ownedCanvaMatch({items:[item],continuation:'next'},{title:item.title,dispatchedAt:at}));
 assert.throws(()=>ownedCanvaMatch(wrapped,{title:item.title,dispatchedAt:at,id:'DA_wrong'}));
 const source=await readFile(new URL('./server.mjs',import.meta.url),'utf8');
 const dispatch=source.slice(source.indexOf('async function dispatchApproved'),source.indexOf('async function workRun'));
 assert.ok(dispatch.includes('await reconcileDispatchedArtifact(s,r,step)'));
 const reconcile=source.slice(source.indexOf('async function reconcileDispatchedArtifact'),source.indexOf('async function dispatchApproved'));
 assert.ok(!reconcile.includes('executeWrite(')&&!reconcile.includes('docCreate('));
});

test('Founder unrestricted and public queue admission are durable; actual metered public calls remain bounded',async()=>{
 const {createCreditLedger}=await import('./credits.mjs');const data=await mkdtemp(path.join(os.tmpdir(),'aura-queue-credits-'));
 try{
  const opts={file:path.join(data,'ledger.json'),legacyUsageFile:path.join(data,'missing.json'),publicCapacity:3,founderCapacity:1,founderCredits:1,regularCredits:4,queueAdmission:true,founderUnlimited:true};let l=createCreditLedger(opts);
  const steps=[{op:'read',type:'dynamic',write:false}];
  for(let i=0;i<60;i++){l.beginPlanning('founder','founder');l.consume({owner:'founder',kind:'founder'});assert.equal(l.reserve({owner:'founder',kind:'founder',runId:'f'+i,steps}).charged,0);l.consume({owner:'founder',kind:'founder',runId:'f'+i,steps});assert.equal(l.reserve({owner:'public'+i,kind:'public',runId:'p'+i,steps}).charged,4)}
  assert.equal(l.snapshot('founder','founder').unlimited,true);
  for(let i=0;i<3;i++)l.consume({owner:'public'+i,kind:'public',runId:'p'+i,steps});
  assert.throws(()=>l.consume({owner:'public3',kind:'public',runId:'p3',steps}),/usage limit/);
  l=createCreditLedger(opts);assert.equal(l.reserve({owner:'public3',kind:'public',runId:'p3',steps}).charged,4);assert.equal(l.snapshot('public3','public').available,0);
  assert.equal(l.reserve({owner:'public60',kind:'public',runId:'p60',steps}).charged,4);
 }finally{await rm(data,{recursive:true,force:true})}
});
test('Planner uses short exact choices, rejects unknown IDs, and maps only available actions',async()=>{
 const {planChoices}=await import('./plan-selection.mjs'),p=planChoices([{op:'cp:123456789abcdef',title:'Read'},{op:'astra.compose',title:'Summarize'}]);
 assert.equal(p.choices[0].op,'A1');assert.equal(p.resolve([{op:'A1'}])[0].op,'cp:123456789abcdef');assert.equal(p.resolve([{op:'cp:123456789abcde'}]),null);assert.equal(p.resolve([{op:'A9'}]),null);
});
test('Canva preview falls back to authentic first-page image export and rejects non-Canva URLs',async()=>{
 const {canvaPreview}=await import('./canva-preview.mjs'),calls=[],bytes=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
 const result=await canvaPreview({designId:'design123',thumbnail:'https://evil.example/preview',wait:async()=>{},call:async(method,url,body)=>{calls.push({method,url,body});return {job:{id:'job123',status:'success',urls:['https://export-download.canva.com/final.png']}}},download:async url=>{assert.equal(new URL(url).hostname,'export-download.canva.com');return new Response(bytes,{headers:{'Content-Type':'image/png'}})}});
 assert.equal(result.source,'png_export');assert.deepEqual(result.bytes,bytes);assert.deepEqual(calls[0].body,{design_id:'design123',format:{type:'png',pages:[1]}});
});

test('Canva native original edit uses real element IDs, commits only approved text, verifies same design, rejects stale edits',async()=>{
 const {readCanvaEditable,saveCanvaEditable}=await import('./canva-native-editor.mjs');
 let text='Original';let draft=text;const calls=[],states=[];
 const call=async(n,a)=>{
  calls.push([n,a]);
  if(n==='start-editing-transaction'){assert.equal(a.design_id,'same-design');draft=text;return {transaction:{status:'open',transaction_id:'txn'},pages:[{page_number:1,is_responsive:false,is_editable:true}],richtexts:[{page_index:1,element_id:'element1',regions:[{type:'character',text}]}]}}
  if(n==='cancel-editing-transaction')return {transaction:{status:'cancelled'}};
  if(n==='perform-editing-operations'){assert.equal(a.transaction_id,'txn');assert.equal(a.page_index,1);assert.deepEqual(a.operations,[{type:'replace_text',element_id:'element1',text:'Edited'}]);draft=a.operations[0].text;return {edit_operation_results:[{status:'success',operation_info:{element_id:'element1'}}]}}
  if(n==='commit-editing-transaction'){text=draft;return {transaction:{status:'committed'}}}
  throw Error('unexpected tool');
 };
 const snapshot=await readCanvaEditable(call,'same-design');assert.equal(snapshot.fields[0].text,'Original');
 await assert.rejects(()=>saveCanvaEditable(call,'same-design','stale',[{id:'element1',page:1,text:'Edited'}]),/changed since/);
 const result=await saveCanvaEditable(call,'same-design',snapshot.revision,[{id:'element1',page:1,text:'Edited'}],s=>states.push(s));assert.equal(result.fields[0].text,'Edited');assert.deepEqual(states,['dispatching','confirmed']);assert.equal(calls.filter(x=>x[0]==='commit-editing-transaction').length,1);
});
test('Canva editor never replays or reports a lost commit response',async()=>{
 const {readCanvaEditable,saveCanvaEditable}=await import('./canva-native-editor.mjs'),states=[];let commits=0;
 const call=async(n)=>{if(n==='start-editing-transaction')return {transaction:{status:'open',transaction_id:'txn'},pages:[{page_number:1,is_responsive:false,is_editable:true}],richtexts:[{element_id:'element1',page_index:1,regions:[{text:'Original'}]}]};if(n==='cancel-editing-transaction')return {};if(n==='perform-editing-operations')return {edit_operation_results:[{status:'success',operation_info:{element_id:'element1'}}]};if(n==='commit-editing-transaction'){commits++;throw Error('lost commit')};throw Error('unexpected')};
 const d=await readCanvaEditable(call,'design');await assert.rejects(()=>saveCanvaEditable(call,'design',d.revision,[{id:'element1',page:1,text:'Changed'}],s=>states.push(s)),/did not confirm the save/);assert.equal(commits,1);assert.deepEqual(states,['dispatching','uncertain']);
});
test('Canva editing RPC pins the authorized account, advertised tool/schema and fixed provider endpoint',async()=>{
 const {createCanvaEditorClient,readCanvaEditable}=await import('./canva-native-editor.mjs');
 const methods=[],names=['start-editing-transaction','perform-editing-operations','commit-editing-transaction','cancel-editing-transaction'];
 const fetcher=async(url,opt)=>{assert.equal(url,'https://api.nango.dev/proxy/mcp');assert.equal(opt.headers['Connection-Id'],'canva-qa');assert.equal(opt.headers['Provider-Config-Key'],'canva-mcp');const q=JSON.parse(opt.body);methods.push(q.method);
  if(q.method==='notifications/initialized')return new Response(null,{status:202});
  let result;
  if(q.method==='initialize')result={protocolVersion:'2024-11-05'};
  if(q.method==='tools/list')result={tools:names.map(n=>({name:n,inputSchema:{properties:n.startsWith('start')?{design_id:{type:'string'}}:{transaction_id:{type:'string'}},required:[n.startsWith('start')?'design_id':'transaction_id']}}))};
  if(q.method==='tools/call'){assert.ok(names.includes(q.params.name));result={structuredContent:q.params.name.startsWith('start')?{transaction:{status:'open',transaction_id:'txn'},pages:[{page_number:1,is_responsive:false,is_editable:true}],richtexts:[{element_id:'element',page_index:1,regions:[{text:'Live text'}]}]}:{transaction:{status:'cancelled'}}}}
  return new Response('data: '+JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\n\n',{headers:{'Content-Type':'text/event-stream','mcp-session-id':'sid'}});
 };
 const call=await createCanvaEditorClient({account:{provider:'nango',providerSlug:'canva-mcp',id:'canva-qa',configKey:'canva-mcp'},apiKey:'mock-secret',fetcher});assert.equal((await readCanvaEditable(call,'verified-design')).fields[0].text,'Live text');assert.deepEqual(methods,['initialize','notifications/initialized','tools/list','tools/call','tools/call']);await assert.rejects(()=>call('arbitrary-write',{}));
});

test('native Canva binary transport dispatches one upload and resumes only same import job on pending and terminal failures',async()=>{
 const {nativeCanvaTransport,importApprovedCanva,waitForCanvaImport}=await import('./canva-import.mjs');
 const {presentationAction}=await import('./presentation-draft.mjs');
 const c={provider:'nango',providerSlug:'canva',configKey:'canva',id:'qa'},a=presentationAction(c,1),d={title:'Recovery test',slides:[{title:'Verified content',points:['One actual point']} ]};
 const calls=[],states=[];const transport=nativeCanvaTransport(async (uri,opt)=>{calls.push({uri,opt});if(uri==='/proxy/rest/v1/imports'){assert.equal(opt.headers['Content-Type'],'application/octet-stream');assert.equal(JSON.parse(opt.headers['nango-proxy-Import-Metadata']).title_base64,Buffer.from(d.title).toString('base64'));assert.ok(Buffer.isBuffer(opt.body));return {job:{id:'job_1',status:'in_progress'}}}return {job:{id:'job_1',status:'success',result:{designs:[{id:'DA_actual',urls:{edit_url:'https://www.canva.com/design/DA_actual/edit'}}]}}}},c);
 const result=await importApprovedCanva({transport,action:a,draft:d,checkpoint:j=>states.push(j.status),wait:async()=>{}});
 assert.equal(result.imported.data.design.id,'DA_actual');assert.deepEqual(states,['in_progress','success']);assert.equal(calls.filter(x=>x.opt.method==='POST').length,1);
 const failed=await waitForCanvaImport({poll:async()=>({id:'job_2',status:'failed'})},{id:'job_2',status:'in_progress'},j=>states.push(j.status),async()=>{});
 assert.equal(failed.status,'failed');assert.equal(calls.filter(x=>x.opt.method==='POST').length,1);
 await assert.rejects(waitForCanvaImport({poll:async()=>({id:'wrong',status:'success'})},{id:'job_2',status:'in_progress'},()=>{},async()=>{}),/confirm/);
});

test('final email preview with a verified PDF recovers a raw Gmail draft action only for explicit delivery intent',async()=>{
 const {emailSend}=await import('./file-handoff.mjs');
 const {attachmentGoal,needsDraftRepair}=await import('./workflow-intent.mjs');
 const a={slug:'gmail',write:true,key:'GMAIL_CREATE_DRAFT',title:'Create draft',type:'dynamic'},step={title:'Preview the email with the verified PDF',instruction:'Prepare the exact email for approval',status:'approval',preview:{input:{raw:''}}};
 const r={live:true,prompt:'Analyze the data and send me an email with the PDF attached.'};
 assert.equal(emailSend(a,step,r.prompt),true);
 assert.equal(attachmentGoal(r,step),true);
 assert.equal(needsDraftRepair(r,step,a),true);
 assert.equal(emailSend(a,step,'Prepare a draft only, do not send.'),false);
 assert.equal(emailSend(a,{...step,title:'Confirm the delivery address'},r.prompt),false);
});

test('Canva reconciliation collects bounded pages and unwraps catalog design lists without duplicating IDs',async()=>{
 const {completeCanvaListing,ownedCanvaMatch}=await import('./artifact-verification.mjs');
 const at=Date.now(),match={id:'DA_exact',title:'Approved slide',created_at:at};
 const calls=[];
 const result=await completeCanvaListing(async token=>{calls.push(token);return token?{structuredContent:{designs:[match]}}:{data:{items:[{id:'DA_other',title:'Other',created_at:at}],continuation:'page2'}}});
 assert.deepEqual(calls,[null,'page2']);
 assert.deepEqual(ownedCanvaMatch(result,{title:match.title,dispatchedAt:at}),match);
 await assert.rejects(completeCanvaListing(async()=>({items:[],continuation:'repeat'}),{maxPages:3}));
});

test('Canva checks complete owned titles before any import; only a known exact prior artifact can be reused',async()=>{const {canvaReuseCandidate,exactCanvaCandidates}=await import('./artifact-verification.mjs');const item={id:'DA_existing',title:'Exact presentation',page_count:1};assert.equal(canvaReuseCandidate({items:[]},item.title,[]).kind,'absent');assert.equal(canvaReuseCandidate({items:[item]},item.title,[]).kind,'conflict');assert.equal(canvaReuseCandidate({items:[item]},item.title,['DA_existing']).kind,'verified_prior');assert.equal(canvaReuseCandidate({items:[item,{id:'DA_other',title:item.title}]},item.title,['DA_existing']).kind,'conflict');assert.throws(()=>exactCanvaCandidates({items:[],continuation:'next'},item.title),/incomplete list/);assert.equal(exactCanvaCandidates({items:[{...item,title:'exact presentation'}]},item.title).length,1)});
test('Preview composition keeps editable email fields and verified file download in the same surface; other app actions use named content surfaces',async()=>{const html=await readFile(new URL('./index.html',import.meta.url),'utf8');assert.match(html,/function emailCompose\(s,draft\)/);assert.match(html,/email-compose-content/);assert.match(html,/fileChips\(s.attachments\)/);assert.match(html,/data-review-path/);assert.match(html,/function actionSurface\(s,draft\)/);assert.match(html,/Create a new key and copy it once/);assert.match(html,/function emailReceipt\(o\)/)});

test('subscription spreadsheet read uses real values and reuses one verified workbook ID, not metadata',async()=>{
 const {spreadsheetContentIntent,matchingSpreadsheetValueAction,spreadsheetHandoff,spreadsheetBroadRead}=await import('./composio.mjs');
 const route={provider:'composio',slug:'googlesheets',configKey:'googlesheets',write:false};
 const meta={...route,key:'GOOGLESHEETS_GET_SPREADSHEET_INFO',op:'meta'};
 const single={...route,key:'GOOGLESHEETS_VALUES_GET',op:'single',schema:{properties:{spreadsheet_id:{type:'string'},range:{type:'string'}},required:['spreadsheet_id','range']}};
 const batch={...route,key:'GOOGLESHEETS_GET_BATCH_VALUES',op:'batch',schema:{properties:{spreadsheet_id:{type:'string'},ranges:{type:'array'}},required:['spreadsheet_id','ranges']}};
 const step={...route,title:'Read the subscription model',instruction:'Read the subscription pricing and financial assumptions',connectionId:'ca_owner'};
 assert.equal(spreadsheetContentIntent(meta,step),true);
 assert.equal(matchingSpreadsheetValueAction(meta,step,[{...batch,configKey:'other'},single,batch]),batch);
 for(const title of ['Identify worksheet names','Read spreadsheet metadata','Read and update the subscription model','Find the subscription model'])assert.equal(spreadsheetContentIntent(meta,{...step,title}),false);
 assert.equal(matchingSpreadsheetValueAction(meta,step,[{...batch,write:true},{...batch,slug:'googledrive'},{...batch,configKey:'other'}]),null);
 assert.equal(spreadsheetBroadRead('Read the subscription model'),true);
 assert.equal(spreadsheetBroadRead('Read cells A1:B4'),false);
 const book='verified-spreadsheet-id-12345',other='other-spreadsheet-id-98765';
 const completed={...route,connectionId:'ca_owner',status:'completed',output:{verified:true,data:{files:[{id:book,mimeType:'application/vnd.google-apps.spreadsheet',name:'Subscription model'}]}}};
 assert.deepEqual(spreadsheetHandoff([completed,step],step),{spreadsheet_id:book});
 assert.equal(spreadsheetHandoff([{...completed,connectionId:'other-account'},step],step),null);
 assert.equal(spreadsheetHandoff([{...completed,output:{...completed.output,verified:false}},step],step),null);
 const folder={slug:'googledrive',status:'completed',output:{verified:true,data:{folderManifest:{complete:true,membershipVerified:true,files:[{id:book,mimeType:'application/vnd.google-apps.spreadsheet',name:'Subscription model'},{id:other,mimeType:'application/vnd.google-apps.spreadsheet',name:'Sales report'}]}}}};
 assert.deepEqual(spreadsheetHandoff([folder,step],step),{spreadsheet_id:book});
 const ambiguous={...step,title:'Read workbook',instruction:'Read all data'};assert.equal(spreadsheetHandoff([folder,ambiguous],ambiguous),null);
 const {recoverySchedule,executionError}=await import('./execution-engine.mjs');
 assert.match(recoverySchedule(executionError('quota',{scope:'model_billing'})).reason,/billing limit/);
 const {publicRun}=await import('./workflow-results.mjs');
 assert.ok(!JSON.stringify(publicRun({live:true,steps:[{status:'waiting',folderReadCheckpoint:{files:{secret:'PRIVATE_CONTENT'}}}]})).includes('PRIVATE_CONTENT'));
});


test('shared model billing guard avoids repeated calls until cooldown, not user quota or normal rate limit',async()=>{
 const {createModelBillingGuard,executionError}=await import('./execution-engine.mjs');
 let now=100000;const guard=createModelBillingGuard({clock:()=>now,cooldown:60000});
 guard.check();guard.failure(executionError('rate_limit',{scope:'model_rate'}));guard.check();
 guard.failure(executionError('quota',{scope:'user_model'}));guard.check();
 guard.failure(executionError('quota',{scope:'model_billing'}));assert.throws(()=>guard.check(),e=>e.failureKind==='quota'&&e.scope==='model_billing'&&e.retryAt===160000);
 now=160000;guard.check();guard.failure(executionError('quota',{scope:'model_billing'}));guard.success();guard.check();
});

test('Billing recovery checks within one minute, preserves provider cooldown and safely migrates only non-dispatched legacy waits',async()=>{
 const {executionError,recoverySchedule,migrateBillingRecovery,canRetryBilling}=await import('./execution-engine.mjs');
 const now=1700000000000;
 const error=executionError('quota',{scope:'model_billing'});
 const fresh=recoverySchedule(error,null,now);
 assert.equal(fresh.retryAt,now+60000);
 assert.equal(fresh.manualRetryAt,now+60000);
 assert.equal(fresh.billingScheduleVersion,2);
 const second=recoverySchedule(error,fresh,now+60000);
 assert.equal(second.retryAt,now+180000);assert.equal(second.manualRetryAt,now+120000);
 const step={status:'waiting',recoveryState:second};
 assert.equal(canRetryBilling(step,now+119999),false);
 assert.equal(canRetryBilling(step,now+120000),true);
 assert.equal(canRetryBilling({...step,writeIntent:{state:'queued'}},now+120000),false);
 assert.equal(canRetryBilling({...step,status:'completed'},now+120000),false);
 const upstream=recoverySchedule(executionError('quota',{scope:'model_billing',retryAfter:180}),null,now);
 assert.equal(upstream.manualRetryAt,now+180000);assert.equal(upstream.retryAt,now+180000);
 const legacy={status:'waiting',recoveryState:{scope:'model_billing',attempts:1,startedAt:now,retryAt:now+900000}};
 assert.equal(migrateBillingRecovery(legacy,now+90000),true);
 assert.equal(legacy.recoveryState.retryAt,now+90000);assert.equal(migrateBillingRecovery(legacy,now+91000),false);
 const held={status:'waiting',recoveryState:{scope:'model_billing',attempts:1,startedAt:now,retryAt:now+2000000}};
 assert.equal(migrateBillingRecovery(held,now+90000),true);assert.equal(held.recoveryState.retryAt,now+2000000);
 const approved={status:'waiting',writeIntent:{state:'queued'},recoveryState:{scope:'model_billing',attempts:1,startedAt:now,retryAt:now+900000}};
 assert.equal(migrateBillingRecovery(approved,now+90000),false);
 const daily=recoverySchedule(executionError('quota',{scope:'user_model'}),null,now);
 assert.equal(daily.retryAt,now+900000);assert.equal(daily.manualRetryAt,undefined);
});

test('Canva verifies real ID-bound opaque shortlinks without trusting arbitrary user URLs',async()=>{
 const {providerCanva,canvaDesignLink}=await import('./artifact-verification.mjs');
 const {canvaResult}=await import('./presentation-draft.mjs');
 const id='DA_real',short='https://www.canva.com/d/opaque_token_19',title='AURA pilot',d={id,title,page_count:5,urls:{edit_url:short}};
 assert.equal(providerCanva({design:d},id).link,short);
 assert.equal(providerCanva({data:{design:d}},id).pageCount,5);
 assert.equal(canvaResult({id:'job1',status:'success',result:{designs:[d]}},{title,slides:[]}).artifact.link,short);
 assert.equal(canvaDesignLink(short,id),null);
 assert.throws(()=>providerCanva({design:{id,title}},id,short),/usable link/);
 assert.throws(()=>providerCanva({design:{...d,id:'DA_other'}},id),/usable link/);
 assert.throws(()=>providerCanva({design:{...d,urls:{edit_url:'https://www.canva.com/design/DA_other/edit'}}},id),/usable link/);
 assert.equal(canvaDesignLink('https://www.canva.com.evil.test/d/opaque_token_19',id,{provider:true}),null);
 assert.equal(canvaDesignLink('https://www.canva.com:444/d/opaque_token_19',id,{provider:true}),null);
 const src=await readFile(new URL('./server.mjs',import.meta.url),'utf8');
 assert.match(src,/candidate\.artifactRecoveryVersion!==CANVA_IMPORT_VERSION&&candidate\.writeResource\?\.jobStatus==='success'/);
});


test('Canva exact ID metadata remains verified even when provider edit link is unusable',async()=>{
 const {providerCanva,canvaOutput}=await import('./artifact-verification.mjs');
 const d={id:'DA_exact',title:'Real deck',page_count:5,thumbnail:{url:'https://media-public.canva.com/x'},urls:{edit_url:'https://www.canva.com/design/DA_wrong/edit'}};
 const checked=providerCanva({design:d},'DA_exact',null,{allowMissingLink:true});
 assert.equal(checked.id,'DA_exact');assert.equal(checked.pageCount,5);assert.equal(checked.link,null);assert.equal(checked.linkSource,'unavailable');
 assert.equal(canvaOutput(checked,null,'nango').artifact.kind,'presentation');
 assert.throws(()=>providerCanva({design:{...d,id:'DA_other'}},'DA_exact',null,{allowMissingLink:true}));
});

test('PDF delivery uses actual bytes, verified destination readback, and does not replay a completed upload',async()=>{
 const {saveDrivePdf,drivePdfRequested,completeDeliveryPlan}=await import('./drive-delivery.mjs'),crypto=await import('node:crypto');
 assert.equal(drivePdfRequested('Export as PDF and save it in Google Drive'),true);
 assert.equal(drivePdfRequested('Read the PDF from Google Drive and create a Canva presentation'),false);
 const registry={create:{op:'create',slug:'canva',reviewKind:'presentation'},export:{op:'export',slug:'canva',title:'Export design'},save:{op:'save',nativeKind:'drive_pdf_save'}};
 assert.deepEqual(completeDeliveryPlan([{op:'create'},{op:'export',title:'Export PDF'}],registry,'Export PDF and save it in Google Drive').map(s=>s.op),['create','export','save']);
 const bytes=Buffer.from('%PDF-1.7\nabc\n%%EOF'),file={bytes,id:crypto.createHash('sha256').update(bytes).digest('hex'),size:bytes.length},state={};let writes=0;
 const opts={file,destination:{name:'Report.pdf',folderId:'root'},state,checkpoint:()=>{},stage:async(f)=>{assert.deepEqual(f.bytes,bytes);return 'staged'},create:async()=>{writes++;return {id:'drive_file_1234'}},read:async()=>bytes};
 const saved=await saveDrivePdf(opts);assert.equal(saved.kind,'drive_pdf');assert.equal(saved.link,'https://drive.google.com/file/d/drive_file_1234/view');await saveDrivePdf(opts);assert.equal(writes,1);
 await assert.rejects(saveDrivePdf({...opts,read:async()=>Buffer.from('wrong')}));assert.equal(writes,1);
 await assert.rejects(saveDrivePdf({...opts,state:{dispatched:true}}));assert.equal(writes,1);
});
test('Canva preview exports the requested actual page rather than the first page',async()=>{
 const {canvaPreview}=await import('./canva-preview.mjs');const bytes=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);let request;
 await canvaPreview({designId:'design123',page:3,thumbnail:'https://media-public.canva.com/thumbnail.png',call:async(m,u,b)=>{request=b;return {job:{id:'job123',status:'success',urls:['https://export-download.canva.com/page.png']}}},download:async()=>new Response(bytes,{headers:{'content-type':'image/png'}})});
 assert.deepEqual(request.format.pages,[3]);
});
test('PDF workflow hides source Google Docs and identifies unsaved Drive delivery',async()=>{
 const {publicRun}=await import('./workflow-results.mjs');
 const r=publicRun({id:'qa',live:true,status:'completed',prompt:'Create a Canva presentation, export it as PDF and save it in Google Drive',steps:[{id:'1',status:'completed',slug:'googledocs',write:false,output:{verified:true,verificationLevel:'readback',body:'Private source text',artifact:{kind:'document_link',title:'Source',link:'https://docs.google.com/document/d/source',verifiedAt:'today'}}},{id:'2',status:'completed',slug:'canva',output:{verified:true,artifact:{kind:'pdf',file:{name:'Report.pdf',mime:'application/pdf',size:100}}}}]});
 assert.equal(r.steps[0].output.artifact,undefined);assert.equal(r.steps[0].output.body,undefined);assert.equal(r.steps[1].output.driveSaveRequired,true);
});

test('Drive delivery adopts a matching independently verified existing PDF and never uploads a duplicate',async()=>{
 const {saveDrivePdf}=await import('./drive-delivery.mjs'),crypto=await import('node:crypto'),bytes=Buffer.from('%PDF-1.7\nexisting\n%%EOF');
 const state={},file={bytes,id:crypto.createHash('sha256').update(bytes).digest('hex'),size:bytes.length};let writes=0;
 const opts={file,destination:{name:'Report.pdf',folderId:'root'},state,checkpoint:()=>{},findExisting:async()=>['existing_file_1234'],read:async()=>bytes,stage:async()=>{writes++;throw Error('must not stage')},create:async()=>{writes++;throw Error('must not create')}};
 const output=await saveDrivePdf(opts);assert.equal(output.link,'https://drive.google.com/file/d/existing_file_1234/view');assert.equal(writes,0);
 await assert.rejects(saveDrivePdf({...opts,state:{},read:async()=>Buffer.from('other file')}));assert.equal(writes,0);
});

test('presentation PDF delivery uses one native export bound to the creating Canva account',async()=>{
 const {completeDeliveryPlan}=await import('./drive-delivery.mjs');
 const registry={create:{op:'create',slug:'canva',provider:'nango',configKey:'a',reviewKind:'presentation'},find:{op:'find',slug:'canva',title:'Find design'},review:{op:'review',slug:'canva_mcp',key:'READ_DESIGN'},check:{op:'check',slug:'canva_mcp',key:'GET_EXPORT_FORMATS'},mcpExport:{op:'mcpExport',slug:'canva_mcp',key:'EXPORT_DESIGN'},nativeExport:{op:'nativeExport',slug:'canva',nativeKind:'canva_pdf_export',provider:'nango',configKey:'a'},save:{op:'save',nativeKind:'drive_pdf_save'}};
 const steps=[{op:'create',title:'Create design'},{op:'find',title:'Verify editable design link'},{op:'review',title:'Show the saved slide for review'},{op:'check',title:'Confirm PDF export support'},{op:'mcpExport',title:'Export PDF'}];
 assert.deepEqual(completeDeliveryPlan(steps,registry,'Create a Canva slide, export PDF and save in My Drive').map(s=>s.op),['create','nativeExport','save']);
});
test('Composio Canva readback accepts ordered editable pages with native locator IDs',async()=>{
 const {composioCanvaEditorClient}=await import('./canva-composio-editor.mjs');
 const {readCanvaEditable}=await import('./canva-native-editor.mjs');
 let cancelled=false;
 const client=composioCanvaEditorClient(async(key,args)=>{
  if(key==='CANVA_MCP_READ_DESIGN')return {design_content:{pages:[{id:'p1',isEditable:true,locator_id:'page_locator',type:'page',elements:[{locator_id:'e1',textContents:[{textRegions:[{characters:'Initial '},{characters:'text'}]}]}]},{id:'p2',isEditable:true,locator_id:'page2',type:'page',elements:[{locator_id:'e2',text:{regions:[{text:'Second'},{text:' slide'}]}}]}]},transaction:{transaction_id:'txn'}};
  assert.equal(args.finalize,'cancel');cancelled=true;return {};
 });
 const snapshot=await readCanvaEditable(client,'design123');
 assert.deepEqual(snapshot.fields,[{id:'e1',page:1,text:'Initial text'},{id:'e2',page:2,text:'Second slide'}]);assert.ok(cancelled);
});
test('Canva edit adapter confirms the exact draft on the returned native page even with alternate status vocabulary',async()=>{
 const {composioCanvaEditorClient}=await import('./canva-composio-editor.mjs');
 const adapter=composioCanvaEditorClient(async(k,a)=>({status:'updated',document:{page_index:1,page:{isEditable:true,elements:[{locator_id:'target',textContents:[{textRegions:[{characters:'changed'}]}]}]}},edit_operation_results:[{status:'applied',operation_info:{element_id:'target'}}]}));
 const result=await adapter('perform-editing-operations',{transaction_id:'tx',page_index:1,operations:[{type:'replace_text',element_id:'target',text:'changed'}]});
 assert.equal(result.edit_operation_results[0].status,'success');
 await assert.rejects(adapter('perform-editing-operations',{transaction_id:'tx',page_index:1,operations:[{type:'replace_text',element_id:'target',text:'not changed'}]}));
});
test('Drive session uploads exact multipart PDF bytes to the pinned account with preallocated resource ID',async()=>{
 const {fixedDrivePdfSession}=await import('./composio.mjs');
 const id='reserved_file_12345',bytes=Buffer.from('%PDF-1.7\nTest\n%%EOF');let sent=0;
 const cp=async(route,opt)=>{
  const b=opt.body?JSON.parse(opt.body):null;
  if(route==='/tool_router/session'){assert.deepEqual(b.connected_accounts,{googledrive:['account_test']});assert.equal(b.proxy_execute.enable,true);assert.equal(b.tools,undefined);assert.equal(b.manage_connections.enable,false);assert.equal(b.workbench.enable,false);return {session_id:'session_test'}}
  if(opt.method==='DELETE')return {};
  assert.equal(route,'/tool_router/session/session_test/proxy_execute');
  assert.equal(b.toolkit_slug,'googledrive');
  if(b.method==='GET')return {status:200,data:{ids:[id]}};
  assert.equal(b.endpoint.split('?')[0],'https://www.googleapis.com/upload/drive/v3/files');
  const payload=Buffer.from(b.binary_body.base64,'base64');assert.ok(payload.includes(bytes));assert.ok(payload.includes(id));assert.ok(payload.includes('Report.pdf'));assert.ok(b.binary_body.content_type.startsWith('multipart/related; boundary='));
  sent++;return {status:200,data:{id}};
 };
 const route=await fixedDrivePdfSession(cp,'user_test',{provider:'composio',providerSlug:'googledrive',id:'account_test'});
 const reserved=await route.reserve();assert.deepEqual(await route.create({bytes},{name:'Report.pdf',folderId:'root'},reserved),{id});assert.equal(sent,1);await route.close();
});

test('workbook creation readback uses the true spreadsheet ID and can recover a lost receipt without recreating or adopting old files',async()=>{
 const {workbookReceipt,workbookSpec,confirmWorkbookCreate}=await import('./composio.mjs');
 const account={provider:'composio',providerSlug:'googlesheets',configKey:'googlesheets',id:'qa-account'};
 const action={provider:'composio',slug:'googlesheets',configKey:'googlesheets',key:'GOOGLESHEETS_CREATE_GOOGLE_SHEET1',write:true};
 const id='real-spreadsheet-id-01234567890',old='old-spreadsheet-id-1234567890',now=Date.now(),title='Approved test workbook';
 const schema=(key,properties)=>({...action,key,write:false,schema:{properties}});
 const tools=[schema('GOOGLESHEETS_GET_SPREADSHEET_INFO',{spreadsheet_id:{type:'string'},fields:{type:'string'},include_grid_data:{type:'boolean'}}),schema('GOOGLESHEETS_SEARCH_SPREADSHEETS',{query:{type:'string'},created_after:{type:'string'},search_type:{type:'string'},max_results:{type:'integer'}})];
 const raw={data:{spreadsheetId:id,properties:{title},sheets:[{properties:{sheetId:0,title:'Sheet1'}}]}};
 assert.equal(workbookReceipt(raw),id);assert.equal(workbookReceipt({sheetId:123}),null);assert.equal(workbookSpec({title,folder_id:'other-folder'}),null);
 let calls=[],duplicate=false;
 const execute=async (tool,args,conn)=>{assert.equal(conn,account);assert.equal(tool.write,false);calls.push(tool.key);
  if(tool.key===tools[0].key){assert.equal(args.spreadsheet_id,id);return raw}
  assert.equal(args.query,title);assert.equal(args.search_type,'name');
  return {spreadsheets:[{id:old,name:title,createdTime:new Date(now-86400000).toISOString()},{id,name:title,createdTime:new Date(now+2000).toISOString()},...(duplicate?[{id:'second-spreadsheet-id-1234567890',name:title,createdTime:new Date(now+4000).toISOString()}]:[])]};
 };
 const base={action,account,payload:{title},dispatchedAt:now,discover:async()=>tools,execute};
 assert.equal((await confirmWorkbookCreate({...base,receiptId:id})).spreadsheetId,id);assert.deepEqual(calls,[tools[0].key]);
 calls=[];assert.equal((await confirmWorkbookCreate(base)).spreadsheetId,id);assert.deepEqual(calls,[tools[1].key,tools[0].key]);
 duplicate=true;await assert.rejects(confirmWorkbookCreate(base));assert.equal(calls.filter(x=>x===tools[0].key).length,1);
 await assert.rejects(confirmWorkbookCreate({...base,account:{...account,providerSlug:'googledrive'}}));
});
test('metadata read uses verified workbook ID and preserves localized worksheet names and zero sheet ID',async()=>{
 const {workbookMetadataIntent,confirmWorkbookMetadata}=await import('./composio.mjs');
 const account={provider:'composio',providerSlug:'googlesheets',configKey:'googlesheets',id:'qa'};
 const a={provider:'composio',slug:'googlesheets',configKey:'googlesheets',key:'GOOGLESHEETS_GET_SHEET_NAMES',write:false};
 const spreadsheetId='verified-workbook-id-0123456789';
 const meta={...a,key:'GOOGLESHEETS_GET_SPREADSHEET_INFO',schema:{properties:{spreadsheet_id:{type:'string'},fields:{type:'string'}}}};
 const raw={data:{spreadsheetId,properties:{title:'Dashboard'},sheets:[{properties:{sheetId:0,title:'Лист1',gridProperties:{rowCount:1000,columnCount:26}}}]}};
 let calls=0;const opts={action:a,account,spreadsheetId,discover:async()=>[meta],execute:async(t,p,c)=>{calls++;assert.equal(t,meta);assert.equal(c,account);assert.equal(p.spreadsheet_id,spreadsheetId);return raw}};
 assert.equal(workbookMetadataIntent(a,{title:'Identify the dashboard worksheet'}),true);
 assert.equal(workbookMetadataIntent(a,{title:'Read the worksheet values'}),false);
 assert.equal(workbookMetadataIntent({...a,write:true},{title:'Identify the dashboard worksheet'}),false);
 assert.equal((await confirmWorkbookMetadata(opts)).sheets[0].properties.title,'Лист1');assert.equal(calls,1);
 await assert.rejects(confirmWorkbookMetadata({...opts,spreadsheetId:'another-real-spreadsheet-id-98765',execute:async()=>raw}));
});
test('Sheets value write readback verifies only the approved cells and formulas on the same account',async()=>{
 const {workbookValueSpec,confirmWorkbookValues}=await import('./composio.mjs');
 const a={provider:'composio',slug:'googlesheets',configKey:'googlesheets',key:'GOOGLESHEETS_VALUES_UPDATE',write:true};
 const account={provider:'composio',providerSlug:'googlesheets',configKey:'googlesheets',id:'qa'};
 const spreadsheetId='verified-workbook-id-0123456789';
 const meta={...a,key:'GOOGLESHEETS_GET_SPREADSHEET_INFO',write:false,schema:{properties:{spreadsheet_id:{type:'string'}}}};
 const get={...a,key:'GOOGLESHEETS_VALUES_GET',write:false,schema:{properties:{spreadsheet_id:{type:'string'},range:{type:'string'},value_render_option:{type:'string'}}}};
 const p={spreadsheet_id:spreadsheetId,range:"'Лист1'!B3:D4",values:[['KPI','Actual',''],['Sales',23,'=C4*2']],value_input_option:'USER_ENTERED'};
 let incorrect=false,wrongTab=false;
 const opts={action:a,account,payload:p,discover:async()=>[get,meta],execute:async(t,args,c)=>{assert.equal(c,account);assert.equal(t.write,false);assert.equal(args.spreadsheet_id,spreadsheetId);if(t===meta)return {spreadsheetId,properties:{title:'Dashboard'},sheets:[{properties:{sheetId:0,title:'Лист1'}}]};assert.equal(args.value_render_option,'FORMULA');assert.equal(args.range,p.range);return {data:{range:wrongTab?'Sheet1!B3:D4':p.range,majorDimension:'ROWS',values:[['KPI','Actual'],['Sales',incorrect?24:23,'=C4*2']]}}}};
 assert.equal(workbookValueSpec(a,p).ranges[0].range,p.range);
 assert.equal((await confirmWorkbookValues(opts)).spreadsheetResults[0].values[1][1],23);
 incorrect=true;await assert.rejects(confirmWorkbookValues(opts));incorrect=false;wrongTab=true;await assert.rejects(confirmWorkbookValues(opts));
 assert.equal(workbookValueSpec(a,{...p,range:'Sheet1!A1:B1'}),null);
 assert.equal(workbookValueSpec(a,{...p,range:'A1'}),null);
});
