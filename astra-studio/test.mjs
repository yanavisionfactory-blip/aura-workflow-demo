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
test('Google OIDC signature/state/PKCE, account isolation and both provider approval gates (mock providers)',async()=>{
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
  if(u.includes('api.openai.com')){const request=JSON.parse(opt.body);const sys=request.messages[0].content;const content=sys.includes('workflow planner')?{name:'Test Gmail',interpretation:'Send verification email',steps:[{op:'gmail.send',title:'Test email',instruction:'Compose a test email'}]}:{to:'test@example.com',subject:'Astra generated subject',body:'Astra generated actual draft text'};
   return respond({choices:[{message:{content:JSON.stringify(content)}}]})}
  if(u.includes('pipedream.com/v1/oauth/token'))return respond({access_token:'mock',expires_in:3600});
  if(u.includes('/accounts'))return respond({data:[{id:'apn_mock',healthy:true,app:{name_slug:'gmail',name:'Gmail'}}]});
  if(u.includes('api.nango.dev/connections?')){const id=new URL(u).searchParams.get('tags[end_user_id]');return respond({connections:[{connection_id:'ng-mock',provider:'gmail',provider_config_key:'gmail',tags:{end_user_id:id}},{connection_id:'unowned',provider:'gmail',provider_config_key:'gmail',tags:{end_user_id:'someone-else'}}]})}
  if(u.includes('api.nango.dev/connect/sessions'))return respond({data:{connect_link:'https://connect.nango.dev/test-link'}});
  if(u.includes('/tokens'))return respond({connect_link_url:'https://pipedream.com/_static/connect?token=test'});
  if(u.includes('/proxy/')){const payload=JSON.parse(opt.body);const provider=u.includes('api.nango.dev')?'nango':'pipedream';fs.appendFileSync(process.env.ASTRA_DATA_DIR+'/sent.log',JSON.stringify({provider,raw:Buffer.from(payload.raw,'base64url').toString()})+'\\n');return respond({id:provider+'-receipt'});}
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
  const accounts=(await call('/api/connections')).data.list;assert.equal(accounts.length,2);assert.ok(accounts.some(x=>x.provider==='nango'));
  assert.match((await call('/api/connect',{provider:'pipedream',slug:'gmail'})).data.url,/pipedream.com/);assert.match((await call('/api/connect',{provider:'nango',slug:'gmail',integration:'gmail'})).data.url,/nango.dev/);
  for(const provider of ['pipedream','nango']){
   const connectionId=provider==='pipedream'?'apn_mock':'ng-mock';let r=(await call('/api/qa-test',{provider,connectionId})).data;
   assert.equal(r.status,'plan');assert.equal(r.steps[0].preview,null);assert.equal(r.qa.provider,provider);
   assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{}})).status,400);
   r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;r=await poll(call,r,'approval');
   assert.equal(r.steps[0].preview.to,'tester@example.com');assert.equal(r.steps[0].preview.subject,'Astra generated subject');
   assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'other@example.com',subject:'Wrong recipient',body:'Do not send'}})).status,400);
   r=(await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'tester@example.com',subject:'Edited '+provider,body:'Verified test '+provider}})).data;r=await poll(call,r,'completed');assert.equal(r.steps[0].output.provider,provider);assert.equal(r.steps[0].output.receipt,provider+'-receipt');assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{}})).status,400);
   const report=(await call('/api/qa-report',{runId:r.id})).data;const result=(await call(new URL(report.url).pathname)).data;assert.equal(result.receiptVerified,true);assert.equal(result.actionProvider,provider);assert.ok(!JSON.stringify(result).includes('tester@example.com'));
  }
  const sent=(await readFile(path.join(data,'sent.log'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(sent.length,2);assert.deepEqual(sent.map(x=>x.provider),['pipedream','nango']);
  const other=client(base);assert.equal((await login(other,'user-two','other@example.com')).runs.length,0);
  assert.equal((await call('/api/auth/logout',{})).data.live,false);assert.equal((await call('/api/state')).data.live,false);
  assert.equal((await login(call,'user-one','tester@example.com')).runs.length,2);
 }finally{proc.kill();await wait(100);await rm(data,{recursive:true,force:true})}
});
