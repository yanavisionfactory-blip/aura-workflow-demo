import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const cwd=new URL('.',import.meta.url);
async function start(data,port,extra={},args=[]){
 const proc=spawn(process.execPath,[...args,'server.mjs'],{cwd,env:{...process.env,ASTRA_DATA_DIR:data,PORT:String(port),ASTRA_SESSION_SECRET:'test-secret',OPENAI_API_KEY:'',GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:'',ASTRA_PUBLIC_ORIGIN:'',ASTRA_ALLOW_PUBLIC_SIGNIN:'false',...extra},stdio:'ignore'});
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
  assert.equal((await call('/api/unlock',{code:'obsolete'})).status,410);assert.equal((await call('/api/connect',{provider:'pipedream',slug:'gmail'})).status,400);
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
 await writeFile(stub,`
 import crypto from 'node:crypto';import fs from 'node:fs';
 const pair=crypto.generateKeyPairSync('rsa',{modulusLength:2048});const pub=pair.publicKey.export({format:'jwk'});pub.kid='test-key';pub.alg='RS256';
 const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const original=globalThis.fetch;
 const respond=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
 globalThis.fetch=async (url,opt={})=>{
  const u=String(url);
  if(u.includes('oauth2.googleapis.com/token')){const p=opt.body;const code=JSON.parse(Buffer.from(p.get('code'),'base64url').toString());const n=Math.floor(Date.now()/1000);
   if(!p.get('code_verifier')||p.get('client_id')!=='google-test')throw Error('Missing PKCE');
   const body={sub:code.user||'user-one',email:code.email||'tester@example.com',email_verified:!code.unverified,name:'Test Owner',iss:'https://accounts.google.com',aud:'google-test',iat:n,exp:n+600,nonce:code.nonce};
   const header=b({alg:'RS256',kid:'test-key'}),payload=b(body),sig=crypto.sign('RSA-SHA256',Buffer.from(header+'.'+payload),pair.privateKey).toString('base64url');return respond({id_token:header+'.'+payload+'.'+sig});
  }
  if(u.includes('googleapis.com/oauth2/v3/certs'))return respond({keys:[pub]});
  if(u.includes('api.openai.com')){const request=JSON.parse(opt.body);const sys=request.messages[0].content,input=JSON.parse(request.messages[1].content);const content=sys.includes('workflow planner')?{name:'Workspace verification',interpretation:'Verify two tools, summarize and post only after approval',steps:[{op:'gmail.profile',title:'Check Gmail',instruction:'Verify profile without messages'},{op:'github.profile',title:'Check GitHub',instruction:'Verify account'},{op:'astra.compose',title:'Summarize',instruction:'Combine the checks'},{op:'slack.post',title:'Post as approved',instruction:'Post verification to test channel' }]}:sys.includes('proposed action')?{channel:'C_TEST',text:'Approved test summary'}:{title:'Read result',body:'Verified '+(input.data?.login||input.data?.verified||'summary')};
   return respond({choices:[{message:{content:JSON.stringify(content)}}]})}
  if(u.includes('pipedream.com/v1/oauth/token'))return respond({access_token:'mock',expires_in:3600});
  if(u.includes('/accounts'))return respond({data:[{id:'apn_mock',healthy:true,app:{name_slug:'gmail',name:'Gmail'}},{id:'github-pd',healthy:true,app:{name_slug:'github',name:'GitHub'}}]});
  if(u.includes('api.nango.dev/connections?')){const id=new URL(u).searchParams.get('tags[end_user_id]');return respond({connections:[{connection_id:'ng-mock',provider:'google-mail',provider_config_key:'google-mail',tags:{end_user_id:id}},{connection_id:'slack-ng',provider:'slack',provider_config_key:'slack',tags:{end_user_id:id}},{connection_id:'unowned',provider:'gmail',provider_config_key:'gmail',tags:{end_user_id:'someone-else'}}]})}
  if(u.endsWith('api.nango.dev/integrations'))return respond({data:[{unique_key:'google-mail',provider:'google-mail',display_name:'Gmail'},{unique_key:'slack',provider:'slack'}]});
  if(u.includes('api.nango.dev/connect/sessions'))return respond({data:{connect_link:'https://connect.nango.dev/test-link'}});
  if(u.includes('/tokens'))return respond({connect_link_url:'https://pipedream.com/_static/connect?token=test'});
  if(u.includes('/proxy/')){const provider=u.includes('api.nango.dev')?'nango':'pipedream';if(opt.method==='POST'){const payload=JSON.parse(opt.body);fs.appendFileSync(process.env.ASTRA_DATA_DIR+'/writes.log',JSON.stringify({provider,payload})+'\\n');return respond({ok:true,ts:'mock-receipt'});}if(u.includes('gmail/v1/users/me/profile'))return respond({messagesTotal:12,threadsTotal:10});if(provider==='pipedream')return respond({login:'mock-user'});throw Error('Unexpected mocked endpoint: '+u);}
  return original(url,opt);
 };
 `);
 const {proc,base}=await start(data,18974,{GOOGLE_CLIENT_ID:'google-test',GOOGLE_CLIENT_SECRET:'google-secret',ASTRA_PUBLIC_ORIGIN:'https://astra.example.com',ASTRA_ALLOW_PUBLIC_SIGNIN:'true',OPENAI_API_KEY:'mock-openai',PIPEDREAM_CLIENT_ID:'pd-id',PIPEDREAM_CLIENT_SECRET:'pd-secret',PIPEDREAM_PROJECT_ID:'pd-prj',NANGO_API_KEY:'ng-key'},['--import',stub]);
 try{
  const call=client(base);let state=(await call('/api/state')).data;assert.equal(state.liveReady,true);assert.equal(state.live,false);
  const start=await call('/api/auth/google/start');assert.equal(start.status,303);let u=new URL(start.location);assert.equal(u.hostname,'accounts.google.com');assert.equal(u.searchParams.get('code_challenge_method'),'S256');assert.ok(u.searchParams.get('nonce'));assert.equal(u.searchParams.get('scope'),'openid email profile');
  assert.match((await call('/api/auth/google/callback?state=bad&code=bad')).location,/auth_error/);assert.equal((await call('/api/state')).data.live,false);
  async function login(c,user,email){const init=await c('/api/auth/google/start'),q=new URL(init.location).searchParams;const code=Buffer.from(JSON.stringify({nonce:q.get('nonce'),user,email})).toString('base64url');const cb=await c('/api/auth/google/callback?'+new URLSearchParams({state:q.get('state'),code}));assert.equal(cb.location,'/');return (await c('/api/state')).data}
  state=await login(call,'user-one','tester@example.com');assert.equal(state.live,true);assert.equal(state.user.email,'tester@example.com');
  const accounts=(await call('/api/connections')).data.list;assert.equal(accounts.length,4);assert.equal(accounts[0].provider,'nango');assert.ok(accounts.some(x=>x.slug==='gmail'&&x.configKey==='google-mail'));assert.ok(!accounts.some(x=>x.id==='unowned'));
  const catalog=(await call('/api/catalog')).data.entries;assert.equal(catalog.find(x=>x.slug==='gmail').nangoIntegrations[0].key,'google-mail');
  assert.match((await call('/api/connect',{provider:'pipedream',slug:'gmail'})).data.url,/pipedream.com/);assert.match((await call('/api/connect',{provider:'nango',slug:'gmail'})).data.url,/nango.dev/);assert.equal((await call('/api/connect',{provider:'nango',slug:'gmail',integration:'slack'})).status,400);
  assert.equal((await call('/api/qa-test',{provider:'nango'})).status,410);
  let r=(await call('/api/runs',{prompt:'Check Gmail and GitHub, summarize, then post to Slack after approval'})).data;
  assert.equal(r.status,'plan');assert.equal(r.steps[0].provider,'nango');assert.equal(r.steps[1].provider,'pipedream');assert.equal(r.steps[3].provider,'nango');assert.ok(r.steps.every(x=>x.preview===null));
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{}})).status,400);
  r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;assert.equal(r.status,'running');r=await poll(call,r,'approval');assert.equal(r.status,'approval');
  assert.deepEqual(r.steps.map(x=>x.status),['completed','completed','completed','approval']);assert.equal(r.steps[0].output.provider,'nango');assert.equal(r.steps[1].output.provider,'pipedream');assert.equal(r.steps[3].preview.channel,'C_TEST');
  await assert.rejects(readFile(path.join(data,'writes.log'),'utf8'));
  r=(await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{channel:'C_TEST',text:'Edited approved report'}})).data;r=await poll(call,r,'completed');assert.equal(r.steps[3].output.provider,'nango');assert.equal(r.steps[3].output.receipt,'mock-receipt');
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'4',payload:{}})).status,400);
  const writes=(await readFile(path.join(data,'writes.log'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(writes.length,1);assert.equal(writes[0].provider,'nango');assert.equal(writes[0].payload.text,'Edited approved report');
  const other=client(base);assert.equal((await login(other,'user-two','other@example.com')).runs.length,0);
  assert.equal((await call('/api/auth/logout',{})).data.live,false);assert.equal((await call('/api/state')).data.live,false);
  assert.equal((await login(call,'user-one','tester@example.com')).runs.length,1);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});
