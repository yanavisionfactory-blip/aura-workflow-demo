import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composioCanvaEditorClient} from './canva-composio-editor.mjs';
import {readCanvaEditable,saveCanvaEditable} from './canva-native-editor.mjs';
import {openExactComposioLink,fixedCanvaMcpTool} from './composio.mjs';

test('isolated DCR auth link contains intended user and exact auth config',async()=>{
 const result=await openExactComposioLink(async(path,req)=>{
  assert.equal(path,'/connected_accounts/link');
  assert.deepEqual(JSON.parse(req.body),{auth_config_id:'ac_test',user_id:'test-user',callback_url:'https://studio.example/return'});
  return {redirect_url:'https://connect.composio.dev/test',connected_account_id:'ca_test'};
 },'test-user','canva_mcp','ac_test','https://studio.example/return');
 assert.equal(result.accountId,'ca_test');
});
test('adapter uses returned locator, commits once, reads back edited original',async()=>{
 let content='Before',draft=content,commits=0;
 const call=composioCanvaEditorClient(async(key,args)=>{
  if(key==='CANVA_MCP_READ_DESIGN'){assert.equal(args.design_id,'existing-design');assert.equal(args.open_transaction,true);draft=content;return {transaction_id:'tx',design_content:{pages:[{page_index:1,isEditable:true,elements:[{locator_id:'real-locator',text:content}]}]}}}
  if(args.finalize==='cancel')return {status:'cancelled'};
  if(args.finalize==='keep_open'){assert.equal(args.page_index,1);assert.deepEqual(args.operations,[{type:'replace_text',locator_id:'real-locator',text:'After'}]);draft=args.operations[0].text;return {edit_operation_results:[{status:'success'}]}}
  assert.equal(args.finalize,'commit');commits++;content=draft;return {status:'committed'};
 });
 const initial=await readCanvaEditable(call,'existing-design');
 assert.equal(initial.fields[0].text,'Before');
 const result=await saveCanvaEditable(call,'existing-design',initial.revision,[{id:'real-locator',page:1,text:'After'}]);
 assert.equal(result.fields[0].text,'After');assert.equal(commits,1);
});
test('fixed adapter pins exact toolkit, conditional auth configuration and account',async()=>{
 const c={provider:'composio',providerSlug:'canva_mcp',authConfigId:'ac_test',id:'ca_test'};
 const output=await fixedCanvaMcpTool(async(path,req)=>{
  if(path.startsWith('/tools?'))return {items:[{slug:'CANVA_MCP_READ_DESIGN',toolkit:{slug:'canva_mcp'},input_parameters:{type:'object',properties:{design_id:{type:'string'}},required:['design_id']}}]};
  if(path==='/tool_router/session'){const b=JSON.parse(req.body);assert.equal(b.user_id,'user_test');assert.deepEqual(b.auth_configs,{canva_mcp:'ac_test'});assert.deepEqual(b.connected_accounts,{canva_mcp:['ca_test']});return {session_id:'session_test'}}
  if(path.endsWith('/execute')){assert.equal(JSON.parse(req.body).account,'ca_test');return {result_type:'completed',data:{transaction_id:'test_tx'}}}
  if(req.method==='DELETE')return {};
  throw Error('Unexpected path');
 },'user_test',c,'CANVA_MCP_READ_DESIGN',{design_id:'test-design'});
 assert.equal(output.transaction_id,'test_tx');
 await assert.rejects(()=>fixedCanvaMcpTool(()=>{throw Error('must not invoke')},'user_test',c,'CANVA_MCP_DELETE_DESIGN',{}));
});
