import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {assistants} from './assistants.mjs';
import {composioAccounts} from './composio.mjs';

test('Studio assistant sign-in, callback binding, isolated reads, rotation and revocation',async t=>{
 const data=fs.mkdtempSync(path.join(os.tmpdir(),'studio-mcp-'));
 let time=Date.now();
 const users=Object.fromEntries(['alice','bob'].map(id=>[id,{id,user:{email:id+'@example.org',clerkId:'user_'+id},runs:[{name:id+' report',status:'plan',secret:'never'}]}]));
 const requests=[];
 const cp=async route=>{
  requests.push(new URL(route,'https://example.org').searchParams.get('user_ids'));
  return {items:Object.keys(users).map(id=>({status:'ACTIVE',id:'ca_'+id,user_id:'astra-studio-'+id,toolkit:{slug:id+'app'}}))};
 };
 const origin='https://studio.example.org';
 const json=(res,status,obj)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(obj))};
 const options={data,origin,json,ready:true,eligible:()=>true,now:()=>time,workspace:id=>users[id],
  apps:async s=>(await composioAccounts(cp,'astra-studio-'+s.id)).map(x=>x.providerSlug)};
 let bridge=assistants(options);
 const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,origin),id=req.headers['test-user'];
  if(bridge.matches(u.pathname))return bridge.handle(req,res,u);
  return bridge.account(req,res,{authenticated:!!users[id],s:users[id]});
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.close();fs.rmSync(data,{force:true,recursive:true})});
 const call=async(route,params,headers={})=>{
  const form=route==='/oauth/token';
  const r=await fetch('http://127.0.0.1:'+server.address().port+route,{redirect:'manual',
   headers:{origin,'content-type':form?'application/x-www-form-urlencoded':'application/json',...headers},
   ...(params?{method:'POST',body:form?new URLSearchParams(params):JSON.stringify(params)}:{})});
  if(r.status===302)return new URL(r.headers.get('location'));
  return {status:r.status,...await r.json()};
 };
 const manage=(id,b)=>call('/api/assistants',b,{'test-user':id});
 const rpc=(token,method,params={})=>call('/mcp',{id:1,jsonrpc:'2.0',method,params},{authorization:'Bearer '+token});
 const run=(token,name,args={})=>rpc(token,'tools/call',{name,arguments:args});
 assert.equal((await call('/api/assistants')).status,401);
 assert.equal((await rpc('none','tools/list')).status,401);
 assert.deepEqual((await call('/.well-known/oauth-protected-resource/mcp')).authorization_servers,[origin]);
 assert.equal((await call('/.well-known/oauth-authorization-server')).issuer,origin);
 assert.equal((await call('/oauth/register',{redirect_uris:['https://claude.ai.evil.test/api/mcp/auth_callback']})).status,400);
 async function authorize(id,provider){
  const redirect_uri=provider==='claude'?'https://claude.ai/api/mcp/auth_callback':'https://chatgpt.com/connector_platform_oauth_redirect';
  const {client_id}=await call('/oauth/register',{redirect_uris:[redirect_uri]});
  const code_verifier=randomBytes(32).toString('base64url');
  const q={client_id,redirect_uri,state:'test',response_type:'code',resource:origin+'/mcp',code_challenge_method:'S256',code_challenge:createHash('sha256').update(code_verifier).digest('base64url')};
  const auth=extra=>call('/oauth/authorize?'+new URLSearchParams({...q,...extra}));
  assert.equal((await auth({resource:'https://wrong.example'})).status,400);
  assert.equal((await auth({code_challenge_method:'plain'})).status,400);
  const request=(await auth()).searchParams.get('assistant_request');
  const {nonce}=await manage(id,{action:'review',request});
  const decision={action:'allow',request,nonce};
  assert.equal((await manage(id==='alice'?'bob':'alice',decision)).status,403);
  const result=new URL((await manage(id,decision)).redirect);
  assert.equal(result.searchParams.get('iss'),origin);
  assert.equal((await manage(id,decision)).status,400);
  const b={client_id,redirect_uri,grant_type:'authorization_code',code:result.searchParams.get('code'),code_verifier};
  assert.equal((await call('/oauth/token',{...b,code_verifier:'x'.repeat(43)})).status,400);
  const tok=await call('/oauth/token',b);assert.equal(tok.status,200);
  assert.equal((await call('/oauth/token',b)).status,400);
  return {...tok,client_id};
 }
 const a=await authorize('alice','claude'),b=await authorize('bob','chatgpt'),other=await authorize('alice','chatgpt');
 bridge=assistants(options);
 assert.equal((await rpc(a.access_token,'initialize')).result.serverInfo.name,'AURA Studio');
 assert.equal((await rpc(b.access_token,'tools/list')).result.tools.length,3);
 assert.equal((await run(a.access_token,'studio_apps',{user_id:'bob'})).error.code,-32602);
 assert.equal((await run(a.access_token,'execute')).error.code,-32602);
 for(const [id,token] of [['alice',a.access_token],['bob',b.access_token]]){
  assert.deepEqual(JSON.parse((await run(token,'studio_apps')).result.content[0].text),[id+'app']);
  assert.deepEqual(JSON.parse((await run(token,'studio_workflows')).result.content[0].text),[{name:id+' report',status:'plan'}]);
 }
 assert.deepEqual(requests,['astra-studio-alice','astra-studio-bob']);
 const refresh={grant_type:'refresh_token',client_id:a.client_id,refresh_token:a.refresh_token};
 const next=await call('/oauth/token',refresh);
 assert.equal(next.status,200);
 assert.equal((await call('/oauth/token',refresh)).status,400);
 assert.equal((await run(a.access_token,'studio_status')).status,401);
 assert.equal((await run(next.access_token,'studio_status')).status,200);
 await manage('alice',{action:'disconnect',provider:'claude'});
 assert.equal((await run(next.access_token,'studio_status')).status,401);
 assert.equal((await call('/oauth/token',{...refresh,refresh_token:next.refresh_token})).status,400);
 assert.deepEqual((await manage('alice')).connected,['chatgpt']);
 for(const x of [b,other])assert.equal((await run(x.access_token,'studio_status')).status,200);
 time+=31*86400000;assert.deepEqual((await manage('bob')).connected,[]);
});

test('Connections renders verified status, guides both assistants and revokes only the selected grant',async()=>{
 const vm=await import('node:vm');
 const html=fs.readFileSync(new URL('index.html',import.meta.url),'utf8');
 const src=html.slice(html.indexOf('const assistantNames='),html.indexOf('function market(){'));
 const nodes={},events={},requests=[];
 const ctx={window:{},state:{user:{email:'test@example.org'}},app:{},e:s=>s,
  $:s=>nodes[s]??={isConnected:true},handle:(id,fn)=>events[id]=fn,
  modal:(title,body)=>{nodes.modal={title,body}},closeModal(){},api:async(path,body)=>{
   assert.equal(path,'/assistants');
   if(body){requests.push(body);return {provider:'claude',nonce:'test'}}
   return {connected:['chatgpt'],url:'https://studio.example.org/mcp'};
  }};
 vm.runInNewContext(src,ctx);
 await ctx.refreshAssistants();
 assert.match(nodes['#assistant-list'].innerHTML,/Connect Claude/);
 assert.match(nodes['#assistant-list'].innerHTML,/Disconnect/);
 events['link-claude']();assert.match(nodes.modal.body,/claude.ai\/customize\/connectors/);
 ctx.assistantStart('chatgpt','https://studio.example.org/mcp');assert.match(nodes.modal.body,/chatgpt.com\/plugins/);
 events['link-chatgpt']();await events['revoke-assistant']();
 assert.equal(requests[0].provider,'chatgpt');assert.equal(requests[0].action,'disconnect');
 await ctx.assistantConsent('ticket');
 assert.match(nodes['#approval-panel'].innerHTML,/Allow Claude/);
 assert.equal(requests[1].action,'review');assert.equal(requests.length,2);
});
