import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {build,kpiWorkflow} from './kpi.mjs';
const input={business:'Plantea Skin',product:'Nourishing Serum',period:'2026-09',competitors:['dermalogica.com','bskincaretx.com']};
test('KPI template validates inputs, keeps figures empty, limits formulas to fixed status checks',()=>{
 const {info,payload}=build(input);
 assert.equal(info.month,'September 2026');
 const rows=payload.sheets[0].data[0].rowData;
 for(let i=4;i<=10;i++){
  for(const col of [3,4,6,7])assert.equal(rows[i].values[col].userEnteredValue,undefined);
  assert.ok(rows[i].values[5].userEnteredValue.formulaValue.includes('COUNT(D'+(i+1)+':E'+(i+1)+')'));
 }
 for(const bad of [{business:'=IMPORTXML()'},{period:'2026-13'},{competitors:['a.b','a.b']},{url:'bad'}])assert.throws(()=>build({...input,...bad}));
});
test('One approved private Sheets create, correct account and independent readback, no AI or replay',async t=>{
 const data=fs.mkdtempSync(path.join(os.tmpdir(),'studio-kpi-'));t.after(()=>fs.rmSync(data,{recursive:true,force:true}));
 let writes=0,reads=0,clock=1,account='ca_a',broken=false;
 const sid='sheet_123456789',user={id:'u',user:{clerkId:'alice'}},grant={owner:'u',subject:'alice',provider:'chatgpt',expiry:10000};
 const cp=async(route,opts)=>{
  if(route.startsWith('/connected_accounts?'))return {items:[{id:account,toolkit:{slug:'googlesheets'},status:'ACTIVE',user_id:'u'},{id:'ca_other',toolkit:{slug:'googlesheets'},status:'ACTIVE',user_id:'b'}]};
  if(opts.method==='DELETE')return {};
  const b=JSON.parse(opts.body);
  if(route==='/tool_router/session'){
   assert.equal(b.user_id,'u');assert.equal(b.instant,false);assert.deepEqual(b.connected_accounts,{googlesheets:[account]});return {session_id:'s_abc'};
  }
  assert.equal(route,'/tool_router/session/s_abc/proxy_execute');
  assert.equal(b.toolkit_slug,'googlesheets');
  if(b.method==='POST'){
   assert.equal(b.endpoint,'https://sheets.googleapis.com/v4/spreadsheets');writes++;
   assert.deepEqual(b.body,build(input).payload);
   return {data:{spreadsheetId:sid}};
  }
  reads++;assert.equal(b.method,'GET');assert.ok(b.endpoint.includes(sid));
  return {data:{spreadsheetId:sid,...(broken?{}:build(input).payload)}};
 };
 const flow=kpiWorkflow({data,origin:'https://example.org',cp,user:s=>s.id,now:()=>clock});
 const prepare=()=>new URL(flow.prepare(user,grant,input).reviewUrl).searchParams.get('kpi');
 let id=prepare();
 const act=(action,nonce,allowed=true)=>flow.decide(user,{id,action,nonce},()=>allowed);
 await assert.rejects(flow.decide({...user,id:'other'},{id,action:'review'},()=>true));
 await assert.rejects(act('approve'));
 let review=await act('review');
 await assert.rejects(act('approve','forged'));await assert.rejects(act('approve',review.nonce,false));
 account='ca_changed';await assert.rejects(act('approve',review.nonce));
 assert.equal(writes,0);review=await act('review');
 const approve=()=>act('approve',review.nonce);
 const results=await Promise.allSettled([approve(),approve()]);
 assert.equal(results.filter(x=>x.value?.status==='Verified').length,1);
 assert.equal((await approve()).status,'Verified');assert.equal(writes,1);assert.equal(reads,1);
 id=prepare();review=await act('review');await act('cancel');await assert.rejects(approve());
 id=prepare();review=await act('review');clock+=1800001;await assert.rejects(approve());assert.equal(writes,1);
 id=prepare();review=await act('review');broken=true;assert.match((await approve()).status,/manually/);await approve();assert.equal(writes,2);
});
test('Review links survive Clerk sign-in without forwarding tracking arguments',async()=>{
 const vm=await import('node:vm');
 const html=fs.readFileSync(new URL('index.html',import.meta.url),'utf8');
 const src=html.slice(html.indexOf(' const kpi=q.get('),html.indexOf(' const ticket=q.get('));
 const pending=new Map(),key='a'.repeat(32);
 const ctx={URLSearchParams,location:{search:'?kpi='+key+'&utm_source=chatgpt.com'},state:{user:null},render(){},sessionStorage:{
  getItem:k=>pending.get(k),setItem:(k,v)=>pending.set(k,v),removeItem:k=>pending.delete(k)
 }};
 const run=()=>vm.runInNewContext('(async()=>{const q=new URLSearchParams(location.search);'+src+'})()',ctx);
 await run();assert.equal(pending.get('studioReview'),'?kpi='+key);
 ctx.state.user={};ctx.location.search='';let next;ctx.location.replace=x=>next=x;
 await run();assert.equal(next,'/?kpi='+key);assert.equal(pending.size,0);
});
