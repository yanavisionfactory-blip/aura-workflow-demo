import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('demo: plan approval, just-in-time preview, edited payload, no live write',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-test-'));
 const port=18973;
 const proc=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),env:{...process.env,ASTRA_DATA_DIR:data,PORT:String(port),ASTRA_SESSION_SECRET:'test-secret',OPENAI_API_KEY:'',ASTRA_ACCESS_CODE:''},stdio:'ignore'});
 try{
  const base='http://127.0.0.1:'+port;for(let i=0;i<30;i++){try{if((await fetch(base+'/health')).ok)break}catch{}await wait(100)}
  let cookie='';async function call(p,body){const r=await fetch(base+p,{headers:{cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return {status:r.status,data:await r.json()}}
  assert.equal((await call('/api/state')).data.live,false);
  const cat=await call('/api/catalog');assert.ok(cat.data.entries.length>=70);
  let {data:r}=await call('/api/runs',{prompt:'Send an email to alex@example.com about the project'});
  assert.equal(r.status,'plan');assert.equal(r.steps[0].preview,null);
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'alex@example.com'}})).status,400);
  r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;
  for(let i=0;i<30&&r.status!=='approval';i++){await wait(100);r=(await call('/api/runs/'+r.id)).data}
  assert.equal(r.status,'approval');assert.equal(r.steps[0].preview.to,'alex@example.com');assert.equal(r.steps[1].status,'pending');
  r=(await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'edited@example.com',subject:'Edited subject',body:'Edited body'}})).data;
  for(let i=0;i<30&&r.status!=='completed';i++){await wait(100);r=(await call('/api/runs/'+r.id)).data}
  assert.equal(r.status,'completed');assert.equal(r.steps[0].preview.subject,'Edited subject');assert.equal(r.steps[0].output.simulated,true);
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{}})).status,400);
  assert.equal((await call('/api/state')).data.runs[0].id,r.id);
 }finally{proc.kill();await wait(150);await rm(data,{recursive:true,force:true})}
});

test('live mocked providers: exact edited email is sent only after the second approval',async()=>{
 const data=await mkdtemp(path.join(os.tmpdir(),'astra-live-test-'));const fs=await import('node:fs/promises');
 const stub=path.join(data,'mock.mjs');
 await fs.writeFile(stub,`
 import fs from 'node:fs';
 const orig=globalThis.fetch;let models=0;
 globalThis.fetch=async (url,opt={})=>{
  const u=String(url);const respond=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
  if(u.includes('api.openai.com')){
   let content=[{name:'Send email',interpretation:'Send an email',steps:[{op:'gmail.send',title:'Send email',instruction:'Send requested email'}]},{to:'initial@example.com',subject:'Draft subject',body:'Draft body'}][models++];
   return respond({choices:[{message:{content:JSON.stringify(content)}}]});
  }
  if(u.includes('/oauth/token'))return respond({access_token:'mock',expires_in:3600});
  if(u.includes('/accounts'))return respond({data:[{id:'apn_mock',healthy:true,app:{name_slug:'gmail',name:'Gmail'}}]});
  if(u.includes('/proxy/')){
   const payload=JSON.parse(opt.body);
   fs.writeFileSync(process.env.ASTRA_DATA_DIR+'/sent.txt',Buffer.from(payload.raw,'base64url').toString('utf8'));
   return respond({id:'mock-receipt'});
  }
  return orig(url,opt);
 };
 `);
 const port=18974;const proc=spawn(process.execPath,['--import',stub,'server.mjs'],{cwd:new URL('.',import.meta.url),env:{...process.env,ASTRA_DATA_DIR:data,PORT:String(port),ASTRA_SESSION_SECRET:'test-secret',OPENAI_API_KEY:'mock-key',ASTRA_ACCESS_CODE:'test-code',PIPEDREAM_CLIENT_ID:'mock-id',PIPEDREAM_CLIENT_SECRET:'mock-secret',PIPEDREAM_PROJECT_ID:'mock-project',NANGO_API_KEY:''},stdio:'ignore'});
 try{
  const base='http://127.0.0.1:'+port;for(let i=0;i<30;i++){try{if((await fetch(base+'/health')).ok)break}catch{}await wait(100)}
  let cookie='';async function call(p,body){const r=await fetch(base+p,{headers:{cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return {status:r.status,data:await r.json()}}
  assert.equal((await call('/api/unlock',{code:'bad'})).status,403);
  assert.equal((await call('/api/unlock',{code:'test-code'})).data.live,true);
  let {data:r}=await call('/api/runs',{prompt:'Send email to a contact'});
  assert.equal(r.status,'plan');await assert.rejects(fs.stat(path.join(data,'sent.txt')));
  r=(await call('/api/runs/'+r.id+'/approve-plan',{steps:r.steps})).data;
  for(let i=0;i<35&&r.status!=='approval';i++){await wait(100);r=(await call('/api/runs/'+r.id)).data}
  assert.equal(r.status,'approval');assert.equal(r.steps[0].preview.to,'initial@example.com');await assert.rejects(fs.stat(path.join(data,'sent.txt')));
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'invalid',subject:'subject',body:'body'}})).status,400);
  r=(await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{to:'approved@example.com',subject:'Approved subject',body:'Approved body'}})).data;
  for(let i=0;i<35&&r.status!=='completed';i++){await wait(100);r=(await call('/api/runs/'+r.id)).data}
  assert.equal(r.status,'completed');assert.equal(r.steps[0].output.receipt,'mock-receipt');
  const msg=await fs.readFile(path.join(data,'sent.txt'),'utf8');assert.match(msg,/To: approved@example.com/);
  assert.match(msg,new RegExp(Buffer.from('Approved subject').toString('base64')));
  assert.equal((await call('/api/runs/'+r.id+'/approve',{stepId:'1',payload:{}})).status,400);
 }finally{proc.kill();await wait(150);await rm(data,{recursive:true,force:true})}
});
