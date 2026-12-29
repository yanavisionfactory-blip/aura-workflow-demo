// One provider-neutral contract for every reviewable workflow operation.
// The registered action, not the model's prose, determines layout and fields.
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const norm=k=>String(k||'').replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase().replace(/[^a-z0-9]+/g,'_');
const deny=/(?:password|secret|access.?token|refresh.?token|api.?key|authorization|auth.?provision.?id|private.?key|credential|__proto__|constructor|prototype)/i;
const binary=/^(?:raw|raw_message|file_content|file_bytes|file_data|base64|binary|encoded_content|mime_message|attachment_bytes|data_url)$/i;
const names={to:'To',recipient:'Recipient',recipients:'Recipients',cc:'CC',bcc:'BCC',subject:'Subject',body:'Message',email_body:'Message',message:'Message',text:'Message',channel:'Channel',channel_id:'Channel',content:'Content',summary:'Title',description:'Description',start:'Start',end:'End',start_time:'Start time',end_time:'End time',date_time:'Date and time',spreadsheet_id:'Spreadsheet',range:'Cell range',rows:'Rows',values:'Values',file_name:'File name',file_id:'File',document_id:'Document',page_id:'Page',board_id:'Board',amount:'Amount',currency:'Currency',privacy:'Privacy',visibility:'Visibility',url:'URL',title:'Title',name:'Name'};
export function fieldLabel(k){const n=norm(k);return names[n]||String(k).replace(/[_-]+/g,' ').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/^./,x=>x.toUpperCase())}
export function reviewMetadataFields(a){return a?.provider==='nango'&&a.fields?.some(f=>f.name==='input'&&f.type==='object')&&a.fields?.some(f=>f.name==='goal'&&/overall task/i.test(f.description||''))&&a.fields?.some(f=>f.name==='intent'&&/call helps/i.test(f.description||''))?['goal','intent']:[]}
const builtin={
 email:{kind:'email',fields:{to:'To',subject:'Subject',body:'Email body'},required:['to','subject','body']},
 message:{kind:'message',fields:{channel:'Channel',text:'Message'},required:['channel','text']},
 event:{kind:'event',fields:{summary:'Event title',start:'Start (with time zone)',end:'End (with time zone)',description:'Description'},required:['summary','start','end']},
 table:{kind:'table',fields:{spreadsheetId:'Spreadsheet',range:'Cell range',rows:'Rows (CSV)'},required:['spreadsheetId','range','rows']}
};
const copyKeys=['type','enum','const','minimum','maximum','exclusiveMinimum','exclusiveMaximum','minLength','maxLength','minItems','maxItems','format','pattern','multipleOf'];
// Copy only presentation-relevant schema elements; descriptions, defaults,
// examples, internal prompts, provider names and runtime data are not UI.
function uiSchema(sc,depth=0){
 if(!obj(sc)||depth>9)return {unsupported:true};
 const out={};
 for(const k of copyKeys)if(Object.hasOwn(sc,k))out[k]=sc[k];
 if(sc.type==='object'||sc.properties){out.type='object';out.properties={};for(const [k,v] of Object.entries(sc.properties||{})){if(deny.test(k))continue;out.properties[k]={...uiSchema(v,depth+1),title:fieldLabel(k)}}out.required=(sc.required||[]).filter(k=>Object.hasOwn(out.properties,k));if(!sc.properties)out.opaque=true}
 if(sc.items)out.items=uiSchema(sc.items,depth+1);
 for(const k of ['anyOf','oneOf'])if(Array.isArray(sc[k]))out[k]=sc[k].map(v=>uiSchema(v,depth+1));
 if(Array.isArray(sc.type)){delete out.type;out.anyOf=sc.type.map(t=>uiSchema({...sc,type:t},depth+1))}
 if(!out.type&&!out.anyOf&&!out.oneOf&&!out.enum&&!Object.hasOwn(out,'const'))out.opaque=true;
 if(out.type==='array'&&!out.items)out.opaque=true;
 return out;
}
function fromFields(fields){
 const properties={};const required=[];
 for(const f of fields||[]){
  const type=f.type.endsWith('[]')?'array':f.type;
  properties[f.name]={type,title:fieldLabel(f.name),...(f.type.endsWith('[]')?{items:{type:f.type.slice(0,-2)}}:{}),...(f.options?.length?{enum:f.options.map(x=>x.value),optionLabels:f.options.map(x=>({value:x.value,label:String(x.label).slice(0,120)}))}:{}),...(f.remoteOptions&&f.suggestions?.length?{suggestions:f.suggestions}: {})};
  if(f.required)required.push(f.name);
 }
 return {type:'object',properties,required};
}
function leafNames(sc,out=[],depth=0){if(!sc||depth>9)return out;for(const [k,v] of Object.entries(sc.properties||{})){out.push(norm(k));leafNames(v,out,depth+1)}for(const x of sc.anyOf||sc.oneOf||[])leafNames(x,out,depth+1);if(sc.items)leafNames(sc.items,out,depth+1);return out}
function classify(a,sc) {
 if(a.reviewKind==='presentation')return 'presentation';
 const action=norm(a.key||a.op||a.title),keys=new Set(leafNames(sc)),has=(...k)=>k.some(x=>keys.has(x));
 if(/(?:^|_)(?:delete|remove|trash|archive|revoke|cancel|purge|destroy)(?:_|$)/.test(action))return 'remove';
 if(a.type==='email'||(/(?:mail|email|gmail|outlook)/.test(action)&&has('to','recipient','recipients','subject','email_body'))||has('subject')&&has('to','recipients','recipient'))return 'email';
 if(a.type==='event'||has('start','start_time','start_date','start_datetime','start_date_time')&&has('end','end_time','end_date','end_datetime','end_date_time')||/calendar.*(?:event|appointment)|(?:create|update)_event/.test(action))return 'event';
 if(a.type==='table'||has('values','rows','cells','records')&&/sheet|spreadsheet|table|row|cell|record|csv/.test(action))return 'table';
 if(/(?:payment|invoice|charge|refund|purchase|checkout|transfer|payout)/.test(action)&&has('amount','currency','total','price','customer_id','invoice_id'))return 'transaction';
 if(/(?:campaign|ad_set|adset|adgroup|advertisement|creative|ads_)/.test(action))return 'campaign';
 if(/(?:post|tweet|pin|publish|comment|message|reply|send)/.test(action)&&has('text','body','message','content','caption','description','title'))return 'message';
 if(/(?:file|upload|export|import|attachment|download)/.test(action))return 'file';
 if(/(?:document|page|note|article|draft|design|presentation)/.test(action)&&has('title','name','content','body','text','description','markdown','blocks'))return 'document';
 if(/(?:task|issue|ticket|deal|contact|customer|record|board|project|lead)/.test(action))return 'record';
 return 'action';
}
const titles={email:'Email',message:'Message or post',event:'Calendar event',table:'Table changes',transaction:'Transaction details',campaign:'Campaign changes',file:'File operation',document:'Document',record:'Record details',remove:'Remove or archive',action:'Action details',presentation:'Presentation'};
export function reviewContract(a,step={}){
 if(!a)return null;
 let schema;if(a.schema)schema=uiSchema(a.schema);else if(a.type==='dynamic')schema=fromFields(a.fields);else if(a.fields?.length){
  const b=builtin[a.type];schema={type:'object',properties:Object.fromEntries(a.fields.map(k=>[k,{type:'string',title:b?.fields[k]||fieldLabel(k)}])),required:b?.required||a.fields};
 }else return null;
 const hidden=reviewMetadataFields(a);for(const k of hidden){delete schema.properties[k];schema.required=(schema.required||[]).filter(x=>x!==k)}
 // Options from scoped lookup are presentation aids only, not validation rules.
 for(const f of step.fields||[])if(typeof f==='object'&&f.suggestions?.length&&schema.properties?.[f.name])schema.properties[f.name].suggestions=f.suggestions.map(x=>({value:x.value,label:String(x.label).slice(0,120)}));
 const kind=classify(a,schema);
 return {version:3,kind,title:titles[kind],action:typeof a.title==='string'?a.title.slice(0,120):'App action',schema,hidden};
}
export function reviewPayload(p,hidden=[]){return obj(p)?Object.fromEntries(Object.entries(p).filter(([k])=>!hidden.includes(k)&&!deny.test(k))):{}}
// Refuse inputs an ordinary user cannot inspect or edit accurately. The
// provider's schema still controls validation and execution; this adds a
// reviewability invariant (also checked by the approve API).
export function reviewIssue(contract,p){
 if(!contract||!obj(p))return 'This action does not have a supported review format.';
 let count=0;
 function visit(sc,v,k='',path='',depth=0){
  if(v===undefined)return null;
  if(++count>2500||depth>9)return 'This draft is too complex to review safely. Split it into smaller steps.';
  if(deny.test(k))return 'This action contains a private authentication field and cannot be reviewed.';
  if(v!==''&&v!==null&&(binary.test(norm(k))||sc?.format==='binary'||sc?.format==='byte'||(typeof v==='string'&&/^data:[^;]+;base64,/i.test(v))))return 'An encoded file or message cannot be reviewed here. Choose an action that accepts editable content or a file reference.';
  if(sc?.anyOf||sc?.oneOf){const variants=sc.anyOf||sc.oneOf;const issues=variants.map(s=>visit(s,v,k,path,depth+1));return issues.every(Boolean)?issues[0]:null}
  if(v==='')return null; // adapter validates required fields; optional UI blanks mean unset
  if(v===null)return sc?.type==='null'||sc?.type==='any'||sc?.enum?.includes(null)?null:'Choose a valid value for '+fieldLabel(k)+'.';
  const type=sc?.type;
  if(type==='array'&&!Array.isArray(v)||type==='object'&&!obj(v)||type==='string'&&typeof v!=='string'||type==='boolean'&&typeof v!=='boolean'||type==='integer'&&!Number.isSafeInteger(v)||type==='number'&&(typeof v!=='number'||!Number.isFinite(v))||type==='null')return 'Choose a valid value for '+fieldLabel(k)+'.';
  if(sc?.unsupported||sc?.opaque||sc?.type==='object'&&!sc.properties||sc?.type==='array'&&!sc.items)return 'This app does not describe a reviewable format for '+fieldLabel(k)+'. Choose a reviewable action.';
  if(sc?.type==='any'&&typeof v==='string'&&/^\s*[\[{]/.test(v))return 'This action contains encoded structured content. Choose an action with named editable fields.';
  if(Array.isArray(v)){if(!sc?.items&&v.length)return 'This app does not describe the contents of '+fieldLabel(k)+'. Choose a reviewable action.';for(const item of v){const issue=visit(sc?.items,item,k,path,depth+1);if(issue)return issue};return null}
  if(obj(v)){if(!sc?.properties&&Object.keys(v).length)return 'This app does not describe the fields in '+fieldLabel(k)+'. Choose a reviewable action.';for(const [key,value] of Object.entries(v)){if(!Object.hasOwn(sc?.properties||{},key))return 'Remove the unsupported field '+fieldLabel(key)+' before approving.';const issue=visit(sc.properties[key],value,key,path+'.'+key,depth+1);if(issue)return issue};return null}
  if(typeof v==='string'&&/^(?:\s*\{|\s*\[)/.test(v)&&/^(?:input|payload|parameters|properties|metadata|data|json)$/i.test(k))return 'This app requires an encoded structured field. Choose an action with named editable fields.';
  return null;
 }
 return visit(contract.schema,p);
}
// Display the exact approved draft, not provider-returned traces. Keep this
// separate from the confirmation and use only known reviewed fields.
export function reviewedResult(contract,p){
 if(!contract||!obj(p)||reviewIssue(contract,p))return null;
 function rows(sc,v,depth=0){
  if(depth>8||v===undefined)return null;
  if(sc?.anyOf||sc?.oneOf){const options=sc.anyOf||sc.oneOf,match=options.find(x=>obj(v)?x.properties&&Object.keys(v).every(k=>Object.hasOwn(x.properties,k)):Array.isArray(v)?x.type==='array':v===null?x.type==='null':x.type===typeof v||x.type==='integer'&&Number.isInteger(v));sc=match||options[0]}
  if(Array.isArray(v))return v.map(x=>rows(sc?.items,x,depth+1));
  if(obj(v))return Object.entries(v).filter(([k])=>!deny.test(k)&&Object.hasOwn(sc?.properties||{},k)).map(([k,x])=>({label:fieldLabel(k),value:rows(sc.properties[k],x,depth+1)}));
  // Never trim or transform what was approved. The schema/payload limit
  // already bounds the full content.
  return v;
 }
 return {kind:contract.kind,title:contract.title,fields:rows(contract.schema,p)};
}
