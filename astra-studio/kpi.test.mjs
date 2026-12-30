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
  assert.equal(route,'/tool_router/session/s_abc/execute');
  assert.equal(b.account,account);
  const ok=data=>({result_type:'completed',data});
  const args=b.arguments,doc=build(input).payload;
  if(b.tool_slug==='GOOGLESHEETS_SEARCH_SPREADSHEETS')return ok({spreadsheets:[],total_found:0});
  if(b.tool_slug==='GOOGLESHEETS_CREATE_GOOGLE_SHEET1'){
   writes++;assert.deepEqual(args,{title:doc.properties.title});
   return ok({data:{spreadsheetId:sid,properties:doc.properties,sheets:[{properties:{sheetId:0}}]}});
  }
  assert.equal(args.spreadsheet_id??args.spreadsheetId,sid);
  if(b.tool_slug==='GOOGLESHEETS_VALUES_UPDATE'){
   assert.match(args.values[4][5],/^=IF/);cp.grid=args.values;
  }
  if(b.tool_slug==='GOOGLESHEETS_VALUES_GET'){
   reads++;assert.equal(args.value_render_option,'FORMULA');
   return ok({values:broken?[]:cp.grid});
  }
  return ok({success:true});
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
 assert.equal(results.filter(x=>x.value?.status==='Template verified. No measured KPIs yet.').length,1);
 assert.equal((await approve()).status,'Template verified. No measured KPIs yet.');assert.equal(writes,1);assert.equal(reads,1);
 id=prepare();assert.match((await act('review')).status,/blocked/);account='ca_new';review=await act('review');await act('cancel');await assert.rejects(approve());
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
test('Fresh ChatGPT reviews reuse a verified dashboard, including after a lost receipt',async t=>{
 const data=fs.mkdtempSync(path.join(os.tmpdir(),'studio-kpi-'));t.after(()=>fs.rmSync(data,{recursive:true,force:true}));
 const u={id:'u',user:{sub:'u'}},g={owner:'u',subject:'u',provider:'chatgpt'};
 let visible=false,writes=0,fail=false;
 const sid='sheet_123456789';
 const cp=async(route,o)=>{
  if(route.startsWith('/connected_accounts?'))return {items:[{id:'ca_a',toolkit:{slug:'googlesheets'},status:'ACTIVE',user_id:'u'}]};
  if(o.method==='DELETE')return {};
  if(route==='/tool_router/session')return {session_id:'s_abc'};
  const b=JSON.parse(o.body);
  if(b.tool_slug==='GOOGLESHEETS_SEARCH_SPREADSHEETS'){
   if(fail)throw Error();
   return {result_type:'completed',data:{total_found:+visible,spreadsheets:visible?[{name:'Plantea Skin Nourishing Serum KPI Dashboard September 2026',id:sid}]:[]}};
  }
  if(b.tool_slug==='GOOGLESHEETS_VALUES_GET'){
   const values=[['Plantea Skin Nourishing Serum'],['September 1–30, 2026'],[],['Category','KPI','Unit','Target','Actual','','Dermalogica','BskincareTX'],['Sales','Revenue']];
   return {result_type:'completed',data:{values}};
  }
  assert.equal(b.tool_slug,'GOOGLESHEETS_CREATE_GOOGLE_SHEET1');
  writes++;throw Error('timeout');
 };
 const fresh=()=>{
  const f=kpiWorkflow({data,origin:'https://example.org',cp,user:s=>s.id});
  const id=new URL(f.prepare(u,g,input).reviewUrl).searchParams.get('kpi');
  return (nonce)=>f.decide(u,{id,action:nonce?'approve':'review',nonce},()=>true);
 };
 const a=fresh(),b=fresh(),x=await a(),y=await b();
 await Promise.all([a(x.nonce),b(y.nonce)]);
 assert.equal(writes,1);assert.match((await fresh()()).status,/blocked/);
 fail=true;assert.match((await fresh()()).status,/blocked/);
 fail=false;visible=true;
 for(let i=0;i<2;i++)assert.ok((await fresh()()).link.includes(sid));
 assert.equal(writes,1);
});
import {inspect,scenario,marker} from './scenario.mjs';
test('Model only an empty block with sourced assumptions and independently verify calculations',()=>{
 const rows=Array.from({length:30},()=>[]);
 rows[23]=[marker];
 [70,69,41.99,.023,.026,1000].forEach((n,i)=>rows[24+i]=['label',n,'source','https://example.org']);
 assert.ok(inspect(rows).ready);
 rows[14]=['manual value'];assert.ok(!inspect(rows).ready);
 rows.splice(14,5,...scenario());
 assert.equal(inspect(rows).verified,false);
 const values=structuredClone(rows);
 [1610,1587,965.77,1820].forEach((n,i)=>values[15+i]=['',0,0,0,i===3?26:23,i===3?26:23,n]);
 assert.ok(inspect(rows,values).verified);
 values[16][6]=0;assert.ok(!inspect(rows,values).verified);
});
test('Scenario approval pins the exact file, inputs and empty range, then verifies once',async t=>{
 const data=fs.mkdtempSync(path.join(os.tmpdir(),'studio-kpi-'));t.after(()=>fs.rmSync(data,{recursive:true,force:true}));
 const u={id:'u',user:{sub:'u'}},g={owner:'u',subject:'u',provider:'chatgpt'};
 const rows=Array.from({length:30},()=>[]),sid='sheet_123456789';
 rows[0]=['Plantea Skin Nourishing Serum September 2026'];
 rows[3]=['Category','KPI','Unit','Target','Actual','','Dermalogica','BskincareTX'];rows[4]=['Sales','Revenue'];
 rows[23]=[marker];
 [70,69,41.99,.023,.026,1000].forEach((n,i)=>rows[24+i]=['label',n,'source','https://example.org']);
 let count=0;
 const cp=async(route,o)=>{
  if(route.startsWith('/connected_accounts?'))return {items:[{id:'ca_a',toolkit:{slug:'googlesheets'},status:'ACTIVE',user_id:'u'}]};
  if(o.method==='DELETE')return {};
  if(route==='/tool_router/session')return {session_id:'s_abc'};
  const {tool_slug,arguments:a}=JSON.parse(o.body);
  const ok=data=>({result_type:'completed',data});
  if(tool_slug==='GOOGLESHEETS_SEARCH_SPREADSHEETS')return ok({total_found:1,spreadsheets:[{id:sid,name:build(input).info.title}]});
  assert.equal(a.spreadsheet_id,sid);
  if(tool_slug==='GOOGLESHEETS_VALUES_GET'){
   const values=structuredClone(rows);
   if(a.value_render_option==='UNFORMATTED_VALUE')[1610,1587,965.77,1820].forEach((n,i)=>values[15+i]=['',0,0,0,i===3?26:23,i===3?26:23,n]);
   return ok({values});
  }
  assert.equal(tool_slug,'GOOGLESHEETS_VALUES_UPDATE');assert.equal(a.range,'Dashboard!A15:H19');
  count++;rows.splice(14,5,...a.values);return ok({success:true});
 };
 const flow=kpiWorkflow({data,origin:'https://example.org',cp,user:s=>s.id});
 const id=new URL(flow.prepare(u,g,input).reviewUrl).searchParams.get('kpi');
 const act=nonce=>flow.decide(u,{id,action:nonce?'approve':'review',nonce},()=>true);
 const r=await act();assert.equal(r.status,'estimate');
 rows[24][1]=71;await assert.rejects(act(r.nonce));assert.equal(count,0);rows[24][1]=70;
 assert.match((await act(r.nonce)).status,/estimates verified/);await act(r.nonce);assert.equal(count,1);
});
