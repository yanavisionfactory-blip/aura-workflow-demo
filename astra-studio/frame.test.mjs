import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileComposio,openComposio,frameConfig,frameRoute} from './composio.mjs';
import {buildSearchIndex} from './catalog-audit.mjs';
const slug='frame_io_v4',row={slug,managed:false,name:'Frame.io V4',tools:21};
const config={toolkit:{slug},id:'ac_frame',name:'AURA Studio - Frame.io V4',auth_scheme:'OAUTH2',is_composio_managed:false,status:'ENABLED'};
test('Frame.io search and narrow custom allowlist',()=>{
 const {extras,matched}=reconcileComposio([],{rows:[row,{slug:'other',managed:false}]});
 assert.equal(extras.length,1);
 const ix=buildSearchIndex({coverage:{all:{complete:true}},rows:extras});
 for(const q of ['Frame.io','frameio','Frame','frame_io_v4'])assert.equal(ix.search(q).entries[0].name,row.name);
 assert.ok(frameRoute(matched.get(extras[0].slug)));
 assert.equal(reconcileComposio(extras,{rows:[row]}).extras.length,0);
});
test('Only the active project-specific OAuth2 config can open a per-user link',async()=>{
 const route=reconcileComposio([],{rows:[row]}).matched.get('composio_'+slug);
 for(const items of [[],[config,config],...[{toolkit:{slug:'wrong'}},{name:'other'},{is_disabled:true},{status:'DISABLED'},{auth_scheme:'API_KEY'},{is_composio_managed:true}].map(x=>[{...config,...x}])]){
  const cp=async path=>{assert.ok(path.startsWith('/auth_configs?'));return {items}};
  assert.equal(await frameConfig(cp),null);
  await assert.rejects(openComposio(cp,'owner',route,'return'),/Adobe OAuth/);
 }
 const cp=async(path,opt)=>{
  if(path.startsWith('/auth_configs?'))return {items:[config]};
  assert.equal(path,'/connected_accounts/link');assert.deepEqual(JSON.parse(opt.body),{auth_config_id:'ac_frame',user_id:'owner',callback_url:'return'});
  return {redirect_url:'https://connect.composio.dev/link',connected_account_id:'ca_frame'};
 };
 assert.equal((await openComposio(cp,'owner',route,'return')).toolkit,slug);
});
import {testFrameConnection} from './composio.mjs';
test('Private connection test reads only the signed-in owner’s first account and projects',async()=>{
 const calls=[];
 const cp=async(path,opt)=>{
  if(path.startsWith('/connected_accounts?'))return {items:['owner','other'].map(user_id=>({user_id,status:'ACTIVE',toolkit:{slug},id:'ca_'+user_id,auth_config:config}))};
  if(path.startsWith('/auth_configs?'))return {items:[config]};
  if(opt.method==='DELETE'){calls.push('closed');return {}}
  const b=JSON.parse(opt.body);
  if(path==='/tool_router/session'){
   assert.deepEqual(b.connected_accounts,{frame_io_v4:['ca_owner']});assert.equal(b.user_id,'owner');assert.equal(b.instant,false);
   return {session_id:'session_test'};
  }
  assert.equal(b.account,'ca_owner');calls.push(b.tool_slug);
  if(calls.length===2)assert.equal(b.arguments.account_id,'acc123');
  return {result_type:'completed',data:{data:{items:[calls.length===1?{id:'acc123',display_name:'Team'}:{id:'proj',name:'Review'}],total_count:1}}};
 };
 await assert.rejects(testFrameConnection(cp,'owner','ca_other'));
 assert.deepEqual(await testFrameConnection(cp,'owner','ca_owner'),{account:'Team',projects:['Review'],total:1});
 assert.deepEqual(calls,['FRAME_IO_V4_LIST_ACCOUNTS','FRAME_IO_V4_LIST_PROJECTS','closed']);
});
