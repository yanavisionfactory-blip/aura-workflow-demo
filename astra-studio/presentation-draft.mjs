// AURA-owned review format. The PPTX is produced from the exact approved
// content; the connector sees binary import parameters, not invented slides.
import {deflateRawSync} from 'node:zlib';
import {executionError} from './execution-engine.mjs';
export const PPTX_MIME='application/vnd.openxmlformats-officedocument.presentationml.presentation';
const plain=x=>typeof x==='string'?x.trim():'';
const bounded=(x,n)=>plain(x).slice(0,n);
export function presentationRequested(text){return /\b(?:canva)\b/i.test(text)&&/\b(?:presentation|slides?|pptx|deck)\b/i.test(text)&&!/^\s*(?:verify|check)\b.*\b(?:connection|readiness)\b/i.test(text)}
export function requestedSlideCount(text){
 const match=String(text).match(/\b(one|two|three|four|five|[1-5])[- ](?:slides?|page[s]?)\b/i);
 if(!match)return null;return ({one:1,two:2,three:3,four:4,five:5})[match[1].toLowerCase()]||Number(match[1]);
}
export function presentationAction(account,count=null){
 if(account?.provider!=='nango'||account.providerSlug!=='canva')throw Error('Choose a connected Canva account.');
 const props={title:{type:'string',minLength:1,maxLength:50},slides:{type:'array',minItems:count||1,maxItems:count||5,items:{type:'object',properties:{title:{type:'string',minLength:1,maxLength:84},points:{type:'array',minItems:1,maxItems:4,items:{type:'string',minLength:1,maxLength:145}}},required:['title','points'],additionalProperties:false}}};
 return {op:'ng:canva-presentation:'+account.configKey,key:'create-design-import-job',tool:'Canva',slug:'canva',configKey:account.configKey,provider:'nango',type:'dynamic',write:true,reviewKind:'presentation',slideCount:count,title:'Create editable Canva presentation',description:'Build a PowerPoint presentation from approved exact slide text and import it into Canva. Use this to create populated slide content, not a blank design.',schema:{type:'object',properties:props,required:['title','slides'],additionalProperties:false},fields:[{name:'title',label:'Presentation name',type:'string',required:true},{name:'slides',label:'Slides',type:'array',required:true}]};
}
export function validatePresentation(a,p){
 if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['title','slides'].includes(k)))throw Error('Review the presentation name and slides.');
 if(typeof p.title!=='string'||!p.title.trim()||p.title.length>50)throw Error('Enter a presentation name (1–50 characters).');
 if(!Array.isArray(p.slides)||p.slides.length<1||p.slides.length>5||a.slideCount&&p.slides.length!==a.slideCount)throw Error(a.slideCount?'This task requires exactly '+a.slideCount+' slide(s).':'Use between 1 and 5 slides.');
 for(let i=0;i<p.slides.length;i++){
  const s=p.slides[i];
  if(!s||typeof s!=='object'||Array.isArray(s)||Object.keys(s).some(k=>!['title','points'].includes(k))||typeof s.title!=='string'||!s.title.trim()||s.title.length>84)throw Error('Slide '+(i+1)+': enter a heading (1–84 characters).');
  if(!Array.isArray(s.points)||s.points.length<1||s.points.length>4||s.points.some(x=>typeof x!=='string'||!x.trim()||x.length>145||/[\r\n]/.test(x)))throw Error('Slide '+(i+1)+': enter 1–4 points, up to 145 characters each.');
 }
 return JSON.parse(JSON.stringify(p));
}
// Use previously completed model analysis, not invented content from an old
// unsupported create-design payload. Short excerpts retain the original text.
export function draftFromCompleted(run,step,a){
 const before=run.steps.slice(0,run.steps.indexOf(step)).filter(x=>x.status==='completed');
 const source=before.slice().reverse().find(x=>!x.write&&!x.slug&&typeof x.output?.body==='string'&&x.output.body.trim());
 const title=bounded(source?.output?.title||step.preview?.input?.title||step.preview?.title||run.name||'Presentation',50);
 const body=plain(source?.output?.body);
 const lines=body.split(/\n+/).map(x=>x.replace(/^\s*(?:[-*•#]+|\d+\.)\s*/,'').replace(/\*\*/g,'').trim()).filter(x=>x.length>12);
 let points=[];
 for(const l of lines){const sentences=l.length<=145?[l]:l.match(/[^.!?]+(?:[.!?](?=\s|$)|$)/g)||[];for(const x of sentences){const y=x.trim();if(y.length>12&&y.length<=145&&!points.includes(y))points.push(y)}}
 const count=a.slideCount||1,slides=Array.from({length:count},(_,i)=>({title:(count===1?title:bounded(title+' · '+(i+1),84)),points:points.slice(i*4,i*4+4)}));
 return {preview:{title,slides},source:source?{title:source.title,excerpt:body.slice(0,12000),note:'Drafted from the completed analysis. Review the selected excerpts; the full analysis is available below.'}:{title:'',excerpt:'',note:'No completed analysis is available for this draft. Enter the slide content before approving.'}};
}
const esc=x=>String(x).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
const X='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const P='http://schemas.openxmlformats.org/presentationml/2006/main',A='http://schemas.openxmlformats.org/drawingml/2006/main',R='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL='http://schemas.openxmlformats.org/package/2006/relationships';
const rels=rows=>X+'<Relationships xmlns="'+REL+'">'+rows.map(([id,type,target])=>'<Relationship Id="'+id+'" Type="'+R+'/'+type+'" Target="'+target+'"/>').join('')+'</Relationships>';
const grp='<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const ns='xmlns:p="'+P+'" xmlns:a="'+A+'" xmlns:r="'+R+'"';
const EMU=x=>Math.round(x*914400);
const box=(id,name,x,y,w,h,txt,size,color,bold=false,fill=null)=>'<p:sp><p:nvSpPr><p:cNvPr id="'+id+'" name="'+esc(name)+'"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="'+EMU(x)+'" y="'+EMU(y)+'"/><a:ext cx="'+EMU(w)+'" cy="'+EMU(h)+'"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'+(fill?'<a:solidFill><a:srgbClr val="'+fill+'"/></a:solidFill>':'<a:noFill/>')+'<a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" rIns="0" tIns="0" bIns="0" anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="'+size*100+'" b="'+(bold?'1':'0')+'"><a:solidFill><a:srgbClr val="'+color+'"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>'+esc(txt)+'</a:t></a:r><a:endParaRPr lang="en-US" sz="'+size*100+'"/></a:p></p:txBody></p:sp>';
function slideXml(slide,index,count){
 return X+'<p:sld '+ns+'><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="101827"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>'+grp+box(3,'Slide heading',.72,.55,11.95,1.25,slide.title,35,'FFFFFF',true)+box(4,'Accent',.72,2.12,1.1,.06,'',1,'65D2EF',false,'65D2EF')+slide.points.map((p,i)=>box(5+i*2,'Bullet '+(i+1),.77,2.46+i*1.03,.24,.74,'•',22,'65D2EF',true)+box(6+i*2,'Point '+(i+1),1.16,2.46+i*1.03,11.10,.83,p,20,'E9EDF7')).join('')+(count>1?box(20,'Slide number',11.75,7.06,.95,.22,String(index+1)+' / '+count,11,'AAB7E2'):'')+'</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
}
const clrMap='accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" bg2="lt2" folHlink="folHlink" hlink="hlink" tx1="dk1" tx2="dk2"';
const master=X+'<p:sldMaster '+ns+'><p:cSld name="AURA"><p:spTree>'+grp+'</p:spTree></p:cSld><p:clrMap '+clrMap+'/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>';
const layout=X+'<p:sldLayout '+ns+' type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>'+grp+'</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';
const colors={dk1:'101827',lt1:'FFFFFF',dk2:'202E48',lt2:'E9EDF7',accent1:'65D2EF',accent2:'9C8AFA',accent3:'34D399',accent4:'FCD34D',accent5:'F87171',accent6:'AAB7E2',hlink:'65D2EF',folHlink:'9C8AFA'};
const theme=X+'<a:theme xmlns:a="'+A+'" name="AURA"><a:themeElements><a:clrScheme name="AURA">'+Object.entries(colors).map(([k,v])=>'<a:'+k+'><a:srgbClr val="'+v+'"/></a:'+k+'>').join('')+'</a:clrScheme><a:fontScheme name="Arial"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="AURA"><a:fillStyleLst>'+('<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>').repeat(3)+'</a:fillStyleLst><a:lnStyleLst>'+[6350,12700,19050].map(w=>'<a:ln w="'+w+'"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>').join('')+'</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>'+('<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>').repeat(3)+'</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>';
const crcTable=Array.from({length:256},(_,i)=>{for(let j=0;j<8;j++)i=(i&1?0xedb88320:0)^(i>>>1);return i>>>0});
function crc(buf){let c=0xffffffff;for(const b of buf)c=crcTable[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0}
function zip(files){
 let offset=0;const local=[],central=[];
 for(const [name,text] of Object.entries(files)){
  const n=Buffer.from(name),raw=Buffer.from(text),z=deflateRawSync(raw,{level:9}),c=crc(raw);
  const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(8,8);l.writeUInt32LE(c,14);l.writeUInt32LE(z.length,18);l.writeUInt32LE(raw.length,22);l.writeUInt16LE(n.length,26);
  const d=Buffer.alloc(46);d.writeUInt32LE(0x02014b50);d.writeUInt16LE(20,4);d.writeUInt16LE(20,6);d.writeUInt16LE(8,10);d.writeUInt32LE(c,16);d.writeUInt32LE(z.length,20);d.writeUInt32LE(raw.length,24);d.writeUInt16LE(n.length,28);d.writeUInt32LE(offset,42);
  local.push(l,n,z);central.push(d,n);offset+=l.length+n.length+z.length;
 }
 const dir=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...local,dir,end]);
}
export function makePresentation(a,draft){
 const p=validatePresentation(a,draft),n=p.slides.length,ct='application/vnd.openxmlformats-officedocument.presentationml.';
 const entries=[['/ppt/presentation.xml',ct+'presentation.main+xml'],['/ppt/slideMasters/slideMaster1.xml',ct+'slideMaster+xml'],['/ppt/slideLayouts/slideLayout1.xml',ct+'slideLayout+xml'],['/ppt/theme/theme1.xml','application/vnd.openxmlformats-officedocument.theme+xml'],...p.slides.map((_,i)=>['/ppt/slides/slide'+(i+1)+'.xml',ct+'slide+xml'])];
 const files={'[Content_Types].xml':X+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'+entries.map(([p,t])=>'<Override PartName="'+p+'" ContentType="'+t+'"/>').join('')+'</Types>',
 '_rels/.rels':rels([['rId1','officeDocument','ppt/presentation.xml']]),
 'ppt/presentation.xml':X+'<p:presentation '+ns+'><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>'+p.slides.map((_,i)=>'<p:sldId id="'+(256+i)+'" r:id="rId'+(i+2)+'"/>').join('')+'</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
 'ppt/_rels/presentation.xml.rels':rels([['rId1','slideMaster','slideMasters/slideMaster1.xml'],...p.slides.map((_,i)=>['rId'+(i+2),'slide','slides/slide'+(i+1)+'.xml'])]),
 'ppt/slideMasters/slideMaster1.xml':master,'ppt/slideMasters/_rels/slideMaster1.xml.rels':rels([['rId1','slideLayout','../slideLayouts/slideLayout1.xml'],['rId2','theme','../theme/theme1.xml']]),
 'ppt/slideLayouts/slideLayout1.xml':layout,'ppt/slideLayouts/_rels/slideLayout1.xml.rels':rels([['rId1','slideMaster','../slideMasters/slideMaster1.xml']]),'ppt/theme/theme1.xml':theme};
 p.slides.forEach((s,i)=>{files['ppt/slides/slide'+(i+1)+'.xml']=slideXml(s,i,n);files['ppt/slides/_rels/slide'+(i+1)+'.xml.rels']=rels([['rId1','slideLayout','../slideLayouts/slideLayout1.xml']])});
 return zip(files);
}
// Only accept the explicit success with a real design ID. Pending is not done.
export function importJob(response){
 const find=(v,depth=0)=>{if(!v||depth>8)return null;if(typeof v==='string'&&v.length<=500000){try{return find(JSON.parse(v),depth+1)}catch{return null}}if(typeof v!=='object')return null;if(Array.isArray(v)){for(const item of v.slice(0,20)){const x=find(item,depth+1);if(x)return x}return null}if(typeof v.id==='string'&&/^[\w-]{1,160}$/.test(v.id)&&['in_progress','success','failed'].includes(v.status))return v;
 for(const k of ['job','data','result','response','output','body','structuredContent','content','text']){const x=find(v[k],depth+1);if(x)return x}
 return null};const job=find(response);if(job)return job;
 throw executionError('unconfirmed');
}
export function canvaResult(job,draft){
 if(job.status!=='success'||!Array.isArray(job.result?.designs)||job.result.designs.length!==1||typeof job.result.designs[0]?.id!=='string')throw executionError('unconfirmed');
 const d=job.result.designs[0];let link=null;for(const candidate of [d.urls?.edit_url,d.urls?.editUrl,d.edit_url,d.editUrl,d.urls?.view_url,d.urls?.viewUrl]){try{const u=new URL(candidate);if(u.protocol==='https:'&&(u.hostname==='www.canva.com'||u.hostname==='canva.com')&&!u.username&&!u.password&&/^\/(?:design|d)\//.test(u.pathname)&&u.pathname.split('/')[2]===d.id){link=u.href;break}}catch{}}
 return {summary:'Canva confirmed the imported presentation.',title:draft.title,verified:true,provider:'nango',action:'create-design-import-job',receipt:d.id,data:{design:{id:d.id,title:draft.title,...(link?{edit_url:link}:{})}},artifact:{kind:'presentation',draft,link}};
}
