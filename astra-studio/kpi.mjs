import {randomBytes,createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {composioAccounts,fixedSheetCreate,findDashboard,writeScenario,kpiKey,sheetIssue} from './composio.mjs';

export const definition={
 name:'studio_prepare_kpi',
 description:'Prepare a Google Sheets KPI comparison. On existing AURA dashboards use the user-authorized Sheets connector for verified actuals and cited research in A25:D29 (name, numeric value, basis, source URL: three prices in brand order, conversion and target rates as fractions), B30 sessions. Never overwrite user entries. Studio can populate an empty A15:H19 scenario after review. Return reviewUrl to the user for approval in Studio. No file is created until they approve. Use a YYYY-MM period and two competitor domains. Do not invent actuals.',
 inputSchema:{type:'object',additionalProperties:false,required:['business','product','period','competitors'],properties:{
  business:{type:'string',maxLength:55},product:{type:'string',maxLength:70},period:{type:'string',pattern:'^[0-9]{4}-[0-9]{2}$'},
  competitors:{type:'array',minItems:2,maxItems:2,items:{type:'string',maxLength:70}}
 }},annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true}
};
const metrics=[
 ['Sales','Revenue','USD'],['Sales','Orders','count'],['Sales','Average order value','USD'],
 ['Marketing','Sessions','count'],['Marketing','Conversion rate','%'],['Marketing','Conversions','count'],
 ['Operations','Orders shipped on time','%']
];
const random=()=>randomBytes(24).toString('base64url');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function spec(input){
 const {business,product,period,competitors}=input;
 const domain=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;
 if(Object.keys(input).length!==4||![business,product].every(x=>typeof x==='string'&&/^[\p{L}\p{N}][\p{L}\p{N} .'&(),+%-]*$/u.test(x))||
  business.length>55||product.length>70||typeof period!=='string'||!/^20\d\d-(0[1-9]|1[0-2])$/.test(period)||
  !Array.isArray(competitors)||competitors.length!==2||!competitors.every(x=>typeof x==='string'&&x.length<=70&&domain.test(x))||
  competitors[0].toLowerCase()===competitors[1].toLowerCase())throw Error('Invalid comparison');
 const month=new Date(period+'-01T00:00:00Z').toLocaleDateString('en-US',{month:'long',year:'numeric',timeZone:'UTC'});
 return {business,product,month,competitors,title:business+' · '+product+' | KPI comparison · '+month};
}
const color=h=>({red:parseInt(h.slice(0,2),16)/255,green:parseInt(h.slice(2,4),16)/255,blue:parseInt(h.slice(4),16)/255});
export function build(input){
 const info=spec(input),{business,product,month,competitors}=info;
 const grid=[
  ['KPI DASHBOARD     /     '+month.toUpperCase()],
  [business+'   ·   '+product],
  ['Enter targets and actuals in blue cells. Use the same reporting period for both competitors.'],
  ['Category','Metric','Unit','Target','Actual','vs. target',...competitors],
  ...metrics.map(([group,label,unit],i)=>{
   const r=i+5;
   return [group,label,unit,null,null,{formulaValue:'=IF(COUNT(D'+r+':E'+r+')<2,"",IF(E'+r+'>=D'+r+',"✓ Met","↓ Below"))'},null,null];
  }),
  ['Use USD for monetary figures and enter rates as percentages. Blank cells mean no data supplied.'],
  ['Competitor columns are for verified actuals only. All seven KPIs use higher-is-better targets.']
 ];
 const rows=grid.map((row,i)=>({values:row.map((v,j)=>{
  const inputCell=i>=4&&i<11&&[3,4,6,7].includes(j);
  const bg=i===0?'123939':i===1?'195653':i===3?'24736A':inputCell?'E7F4FC':i%2?'F0F6F3':'FAFCFA';
  const ink=[0,1,3].includes(i)?'FFFFFF':inputCell?'145B89':j===5?'116459':'183F40';
  const fmt={backgroundColor:color(bg),verticalAlignment:'MIDDLE',wrapStrategy:'WRAP',
   textFormat:{fontFamily:'Arial',fontSize:i===1?16:i===0?11:10,bold:[0,1,3].includes(i)||j===5||j===1,foregroundColor:color(ink)}};
  if(inputCell)fmt.numberFormat=row[2]==='%'?{type:'PERCENT',pattern:'0.0%'}:row[2]==='USD'?{type:'CURRENCY',pattern:'"$"#,##0.00'}:{type:'NUMBER',pattern:'#,##0'};
  return {userEnteredFormat:fmt,...(v===null?{}:{userEnteredValue:typeof v==='string'?{stringValue:v}:v})};
 })}));
 const payload={properties:{title:info.title,locale:'en_US'},sheets:[{properties:{sheetId:0,title:'Dashboard',gridProperties:{rowCount:25,columnCount:8,frozenRowCount:4,hideGridlines:true}},
  merges:[0,1,2,11,12].map(i=>({sheetId:0,startRowIndex:i,endRowIndex:i+1,startColumnIndex:0,endColumnIndex:8})),
  data:[{rowData:rows,columnMetadata:[115,194,76,113,113,113,190,190].map(pixelSize=>({pixelSize})),rowMetadata:rows.map((_,i)=>({pixelSize:i===1?50:i===3?52:35}))}]
 }]};
 return {info,payload};
}

export function kpiWorkflow({data,origin,cp,user,now=Date.now}){
 const pending=new Map();
 const receiptPath=(s,id)=>path.join(data,'kpi-'+hash([s.id,id])+'.json');
 function read(file){return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null}
 function record(file,x){fs.writeFileSync(file+'.tmp',JSON.stringify(x),{mode:0o600});fs.renameSync(file+'.tmp',file)}
 const active=(s,g)=>s.id===g.owner&&(s.user.clerkId||s.user.sub)===g.subject;
 function prepare(s,g,args){
  const {info,payload}=build(args);
  for(const [id,x] of pending)if(x.until<=now())pending.delete(id);
  if(pending.size>=500||!active(s,g))throw Error();
  const id=random();
  pending.set(id,{info,payload,owner:g.owner,subject:g.subject,provider:g.provider,grant:g.expiry,until:now()+1800000});
  return {title:info.title,reviewUrl:origin+'/?kpi='+id,status:'Awaiting Studio approval',modelCalls:0};
 }
 async function decide(s,b,authorized){
  const {id,action}=b;
  if(typeof id!=='string'||!/^[-\w]{32}$/.test(id))throw Error();
  const file=receiptPath(s,id),prior=read(file);
  if(prior)return prior;
  const t=pending.get(id);
  const valid=()=>t&&active(s,t)&&t.until>now()&&pending.get(id)===t&&authorized(t);
  if(!valid())throw Error();
  if(action==='cancel'){pending.delete(id);return {status:'Cancelled'}}
  const accounts=(await composioAccounts(cp,user(s))).filter(a=>a.providerSlug==='googlesheets');
  if(!valid())throw Error();
  if(!accounts.length)return {status:'Connect Google Sheets in Connections, then reopen this review link.'};
  const review=action==='review';
  const account=review?(accounts.length===1?accounts[0]:accounts.find(a=>hash(a.id)===b.selection)):accounts.find(a=>a.id===t.account);
  if(review&&!account)return {status:'choose',accounts:accounts.map(a=>({key:hash(a.id),suffix:a.id.slice(-6)}))};
  const approved=()=>action==='approve'&&account&&t.nonce&&b.nonce===t.nonce&&hash([account,t.payload])===t.binding;
  if(!review&&!approved())throw Error();
  const lock=path.join(data,'kpi-intent-'+hash([s.id,account.id,kpiKey(t.info.title)])+'.json');
  let existing;
  try{existing=await findDashboard(cp,user(s),account,t.info)}
  catch(e){
   return {status:e.message==='mismatch'?'Similar spreadsheet found. Creation blocked because its contents differ.':'Could not verify existing spreadsheets ('+sheetIssue(e)+'). Creation blocked.'};
  }
  if(!valid()||(!review&&!approved()))throw Error();
  if(existing?.plan){
   const {plan,...summary}=existing;
   const binding=hash([account,t.payload,plan]);
   if(review){
    t.account=account.id;t.nonce=random();t.binding=hash([account,t.payload]);t.update=binding;
    return {...summary,status:'estimate',labels:plan.labels,inputs:plan.inputs,nonce:t.nonce};
   }
   if(t.update!==binding)throw Error();
   pending.delete(id);
   const result={...summary,status:'Update pending. Check this sheet before retrying.'};
   fs.writeFileSync(file,JSON.stringify(result),{mode:0o600,flag:'wx'});
   try{
    await writeScenario(cp,user(s),account,plan.sid,plan.rows,()=>authorized(t)&&now()<t.until);
    result.status='Scenario formulas and estimates verified. Actuals unchanged. No new file created.';
   }catch(e){result.status='Could not confirm scenario ('+sheetIssue(e)+'). Check the existing sheet.'}
   record(file,result);return result;
  }
  if(existing){delete existing.plan;pending.delete(id);record(file,existing);return existing}
  if(!review&&t.update)throw Error();
  delete t.update;
  if(fs.existsSync(lock))return {status:'Already requested. Another creation is blocked. Check Google Sheets.'};
  if(review){
   t.account=account.id;t.nonce=random();t.binding=hash([account,t.payload]);
   return {status:'review',...t.info,metrics,provider:t.provider,account:account.id.slice(-6),nonce:t.nonce};
  }
  // Reserve the same dashboard across links, concurrent requests and restarts.
  pending.delete(id);
  const result={title:t.info.title,status:'Creation requested. Check Google Sheets before trying again.'};
  fs.writeFileSync(lock,JSON.stringify({id:hash(id)}),{mode:0o600,flag:'wx'});
  fs.writeFileSync(file,JSON.stringify(result),{mode:0o600,flag:'wx'});
  try{
   const sheetId=await fixedSheetCreate(cp,user(s),account,t.payload,()=>authorized(t)&&now()<t.until,sheetId=>{
    result.link='https://docs.google.com/spreadsheets/d/'+sheetId+'/edit';result.status='Created. Verification pending.';record(file,result);
   });
   result.status='Template verified. No measured KPIs yet.';result.link='https://docs.google.com/spreadsheets/d/'+sheetId+'/edit';
  }catch(err){
   if(err.message==='preflight'){
    fs.unlinkSync(lock);
    result.status='No file created. Check the Google Sheets connection and prepare a new comparison.';
   }else if(err.message==='formatting')result.status='Dashboard values and formulas verified. Some formatting could not be applied.';
   else if(result.link)result.status='Spreadsheet created. Setup incomplete ('+sheetIssue(err)+'). Check the file manually.';
   else {
    result.status='Missing Sheets receipt ('+sheetIssue(err)+'). Repeat creation blocked.';
    try{
     const found=await findDashboard(cp,user(s),account,t.info);
     if(found&&authorized(t))Object.assign(result,{title:found.title,link:found.link},{status:'Dashboard found and verified after a missing receipt. No retry sent.'});
    }catch{}
   }
  }
  record(file,result);return result;
 }
 return {prepare,decide};
}
