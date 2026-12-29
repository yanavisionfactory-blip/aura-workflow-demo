import test from 'node:test';
import assert from 'node:assert/strict';
import {captureEvidence,inspectRead,acceptVerdict,evidencePaths,alternatives,safeRead,receiptIdentity,verificationParams,checkWriteEvidence,approvedFingerprint,recoveryEligible,continuationParams,approvalMarker,readHandoffProof} from './adaptive-execution.mjs';
import {recoverRead,executionError} from './execution-engine.mjs';
const target={title:'Read the PDF content',instruction:'Extract full text from the document'};
const route=(provider,key,over={})=>({provider,slug:'example',configKey:'example-live',op:provider+':'+key,key,title:key.replace(/_/g,' '),fields:[],write:false,...over});
for(const provider of ['composio','nango','pipedream']){
 test(provider+' evidence refuses metadata, empty receipts and silent truncation',()=>{
  assert.equal(inspectRead(captureEvidence({result:{success:true}}),target).ok,false);
  assert.equal(inspectRead(captureEvidence({result:{id:'x',name:'source.pdf',mimeType:'application/pdf',downloadUrl:'https://example.com/file'}}),target).code,'metadata_only');
  assert.equal(inspectRead(captureEvidence({result:{text:'the actual PDF text'}}),target).ok,true);
  assert.equal(inspectRead(captureEvidence({result:{text:'x'.repeat(3000)}},{max:1000}),target).code,'truncated');
  assert.equal(inspectRead(captureEvidence({data:{items:[],nextPageToken:'next'}}),{title:'List all items'}).code,'pagination');
  assert.equal(inspectRead(captureEvidence({data:{items:[]}}),{title:'List items'}).ok,true);
 });
 test(provider+' recovery can select same-entity read, never mutation or different account config',()=>{
  const a=route(provider,'GET_BOARD'), good=route(provider,'LIST_BOARDS'), write=route(provider,'CREATE_BOARD',{write:true}), mistaken=route(provider,'DELETE_BOARD'), foreign=route(provider,'SEARCH_BOARDS',{configKey:'other'}), unrelated=route(provider,'GET_PROFILE');
  assert.deepEqual(alternatives(a,{title:'Find board'},[good,write,mistaken,foreign,unrelated]),[good]);assert.equal(safeRead(mistaken),false);
  assert.deepEqual(alternatives(a,{title:'Find board'},[good],[good.op]),[]);
 });
 test(provider+' independently read original approved resource, rejects wrong or changed content',()=>{
  const a=route(provider,'CREATE_BOARD',{write:true}), get=route(provider,'GET_BOARD',{fields:[{name:'board_id',required:true,type:'string'}]}), p={name:'AURA QA',privacy:'SECRET'};
  const r=receiptIdentity({data:{id:'board1',name:'AURA QA'}},p,a);
  assert.deepEqual(verificationParams(get,r,p),{board_id:'board1'});
  assert.equal(checkWriteEvidence({result:{id:'board1',name:'AURA QA',privacy:'SECRET'}},r,p,a).ok,true);
  assert.equal(checkWriteEvidence({result:{id:'another',name:'AURA QA',privacy:'SECRET'}},r,p,a).ok,false);
  assert.equal(checkWriteEvidence({result:{id:'board1',name:'AURA QA',privacy:'PUBLIC'}},r,p,a).ok,false);
  assert.equal(checkWriteEvidence({result:{id:'board1',name:'AURA QA'}},r,p,a).ok,false);
  assert.equal(receiptIdentity({success:true},{parent_id:'old'},a),null);
  assert.notEqual(approvedFingerprint(a,p,{id:'one'}),approvedFingerprint(a,p,{id:'two'}));
 });
}
test('critic cannot certify with invented evidence or a success claim without evidence',()=>{
 const e=captureEvidence({data:{items:[],authorization:'secret',private_key:'private',text:'https://example.com/x?sig=123'}});
 assert.ok(!JSON.stringify(e).includes('private_key'));assert.ok(!JSON.stringify(e).includes('sig=123'));
 const paths=evidencePaths(e.data);assert.ok(paths.includes('data/items'));
 assert.equal(acceptVerdict({verdict:'satisfied',reason:'matches_request',evidencePaths:['invented']},paths),false);
 assert.equal(acceptVerdict({verdict:'satisfied',reason:'matches_request',evidencePaths:['data/items']},paths),true);
 assert.equal(acceptVerdict({verdict:'incomplete',reason:'missing_content',evidencePaths:['data/items']},paths),false);
});
test('evidence failure triggers bounded corrective read; failed input is never replayed',async()=>{
 const state={};const calls=[];const out=await recoverRead({state,prepare:async repair=>({mode:repair?'full':'metadata'}),invoke:async p=>{calls.push(p.mode);if(p.mode==='metadata')throw executionError('evidence_incomplete');return {data:'verified actual content'}},sleep:async()=>{}});
 assert.equal(out.data,'verified actual content');assert.deepEqual(calls,['metadata','full']);
 assert.equal(state.phase,'confirmed');assert.equal(recoveryEligible('authorization'),false);assert.equal(recoveryEligible('evidence_incomplete'),true);
});

test('pagination only follows exact returned tokens with matching registered fields',()=>{const a=route('composio','LIST_ITEMS',{fields:[{name:'page_token',type:'string'}]});assert.deepEqual(continuationParams(captureEvidence({nextPageToken:'next',items:[]}),a,{filter:'same'}),{filter:'same',page_token:'next'});assert.equal(continuationParams(captureEvidence({nextPageToken:'https://evil.example/x'}),a,{}),null);assert.equal(continuationParams(captureEvidence({nextPageToken:'next'}),a,{page_token:'next'}),null)});

test('live Pinterest profile metadata is not mistaken for file content',()=>{const e=captureEvidence({data:{username:'private',account_type:'business'}});assert.equal(inspectRead(e,{title:'Check Pinterest access',instruction:'Read the connected Pinterest profile. Record only whether the authenticated request succeeded; omit profile values and content counts.'}).ok,true);assert.equal(inspectRead(captureEvidence({id:'file',title:'report'}),{title:'Read actual PDF contents',instruction:'Extract full text, omit unrelated values.'}).ok,false)});

test('redundant approval marker advances only to the real write review, never counts as consent',()=>{const marker={title:'Pause for approval',instruction:'Wait for explicit approval',write:false};assert.equal(approvalMarker(marker,{write:true}),true);assert.equal(approvalMarker(marker,{write:false}),false);assert.equal(approvalMarker({...marker,slug:'gmail'},{write:true}),false);assert.equal(approvalMarker({...marker,title:'Analyze data'},{write:true}),false)});

test('cross-step verifier binds exact previously verified ID from the same account',()=>{const step={slug:'pinterest',provider:'composio',connectionId:'owner-one'},actions=route('composio','GET_BOARD'),prior={...step,status:'completed',title:'Create secret board',output:{verified:true,verificationLevel:'resource_readback',data:{id:'real-board',privacy:'SECRET'}}};const p={board_id:'real-board'};assert.deepEqual(readHandoffProof(actions,p,{id:'real-board',name:'QA',privacy:'SECRET'},[prior],step),{field:'board_id',requested:'real-board',returned:'real-board',matched:true,priorVerified:true});assert.equal(readHandoffProof(actions,p,{id:'wrong-board'},[prior],step).matched,false);assert.equal(readHandoffProof(actions,p,{id:'real-board'},[{...prior,connectionId:'someone-else'}],step).priorVerified,false)});
