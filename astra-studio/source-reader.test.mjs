import test from 'node:test';
import assert from 'node:assert/strict';
import {materializeSourcePdf,extractSourcePdf,sourceTextChunks,pdfReadIntent,signedStorageUrl,sourceDescriptorShape} from './source-reader.mjs';
import {providerDocument,docOutput} from './artifact-verification.mjs';
import {documentIntent} from './workflow-intent.mjs';
function pdfFixture(lines){
 const esc=s=>s.replace(/[\\()]/g,'\\$&');const content=lines.map((line,i)=>`BT /F1 10 Tf 30 ${760-i*12} Td (${esc(line)}) Tj ET`).join('\n');
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];let out='%PDF-1.4\n';const offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(out));out+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`};const pos=Buffer.byteLength(out);out+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;return Buffer.from(out);
}
const fixture=pdfFixture([...Array.from({length:45},(_,i)=>`Source record ${i}: verified source text for a cross-app workflow ${'evidence '.repeat(5)}`),'FINAL-PAGE-SENTINEL']);
test('actual PDF bytes from a provider file descriptor are retrieved and parsed past generic result cap',async()=>{
 let requested;const ref={result:{data:{downloaded_file:{name:'QA.pdf',mimetype:'application/pdf',s3url:'https://test-bucket.s3.us-east-1.amazonaws.com/private.pdf?X-Amz-Signature=abc'}}}};
 const file=await materializeSourcePdf(ref,async(url,opts)=>{requested={url,opts};return new Response(fixture,{headers:{'content-type':'application/pdf'}})});
 assert.equal(requested.opts.redirect,'error');assert.equal(file.name,'QA.pdf');const out=await extractSourcePdf(file.bytes);assert.equal(out.coverage.complete,true);assert.equal(out.pageCount,1);assert.ok(out.characters>4000);assert.match(out.pages[0].text,/FINAL-PAGE-SENTINEL/);
});
test('Composio stages actual Drive PDF content in its signed temporary R2 descriptor',async()=>{
 const path='https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/12345/googledrive/GOOGLEDRIVE_DOWNLOAD_FILE/response/file.pdf?X-Amz-Signature=abc';
 const ref={data:{downloaded_file_content:{s3url:path,mimetype:'application/pdf',filename:'test.pdf'}}};
 const file=await materializeSourcePdf(ref,async(url,opts)=>{assert.equal(url,path);assert.equal(opts.redirect,'error');assert.equal(opts.headers,undefined);return new Response(fixture)});
 assert.equal(file.name,'test.pdf');assert.equal(file.bytes.length,fixture.length);
 assert.equal(signedStorageUrl(path),null);
 const alternate=path.replace('/12345/googledrive/GOOGLEDRIVE_DOWNLOAD_FILE/response/file.pdf','/provider-staging/tenant/file.pdf');
 assert.equal(signedStorageUrl(alternate,{providerDescriptor:true}),alternate);
 assert.equal(signedStorageUrl(path.replace('.r2.cloudflarestorage.com','.r2.cloudflarestorage.com.attacker.example'),{providerDescriptor:true}),null);
 assert.equal(signedStorageUrl(path.split('?')[0],{providerDescriptor:true}),null);
});
test('metadata alone, arbitrary URLs and corrupt file bytes fail closed',async()=>{
 const meta={id:'file_qa',name:'QA.pdf',mimeType:'application/pdf',webViewLink:'https://drive.google.com/file/d/file_qa/view'};
 await assert.rejects(materializeSourcePdf(meta,()=>{throw Error('must not fetch metadata link')}),/metadata/);
 assert.equal(signedStorageUrl('https://attacker.example/a?X-Amz-Signature=abc'),null);assert.equal(signedStorageUrl('https://bucket.s3.amazonaws.com/no-signature'),null);
 await assert.rejects(materializeSourcePdf({file:{name:'QA.pdf',mimetype:'application/pdf',s3url:'https://bucket.s3.amazonaws.com/qa?X-Amz-Signature=z'}},()=>new Response('not a file')),/not a complete/);
});
test('source diagnostics report shape without source values or URLs',()=>{
 const shape=JSON.stringify(sourceDescriptorShape({data:{downloaded_file_content:{filename:'private-name.pdf',s3url:'https://bucket.s3.amazonaws.com/secret-file?X-Amz-Signature=secret-signature'}}}));
 assert.match(shape,/downloaded_file_content/);assert.match(shape,/signed=true/);assert.doesNotMatch(shape,/private-name|secret-file|secret-signature|bucket\.s3/);
});
test('scanned PDF requires actual OCR result rather than pretend success',async()=>{
 const scan=pdfFixture([]);let calls=0;
 await assert.rejects(extractSourcePdf(scan),/no searchable text/);
 const out=await extractSourcePdf(scan,{ocr:async ({page,image})=>{calls++;assert.equal(page,1);assert.ok(image.length>100);return {text:'Scanned data: 123 verified by OCR test stub.'}}});assert.equal(calls,1);assert.equal(out.pages[0].method,'ocr');assert.match(out.pages[0].text,/123/);
});
test('Google Docs long content retains last paragraph; tabbed docs are read without duplicate body',()=>{
 const content=Array.from({length:180},(_,i)=>`Paragraph ${i} ${'source text '.repeat(5)}\n`).join('')+'END-SENTINEL\n';let count=0;const parts=content.split(/(?<=\n)/).filter(Boolean).map(t=>{const startIndex=count+1;count+=t.length;return {startIndex,endIndex:count+1,paragraph:{elements:[{textRun:{content:t}}]}}});
 const result={documentId:'doc-qa',title:'Validation',revisionId:'1',body:{content:parts}};
 const d=providerDocument(result,'doc-qa');assert.equal(d.clipped,false);assert.equal(d.content,content);assert.match(docOutput(d,'composio').data.content,/END-SENTINEL/);assert.equal(sourceTextChunks(content,1000).join(''),content);
 const tabs=providerDocument({...result,tabs:[{documentTab:{body:{content:parts}},childTabs:[{documentTab:{body:{content:[{paragraph:{elements:[{textRun:{content:'SECOND TAB'}}]}}]}}}]}]},'doc-qa');assert.equal(tabs.content,content+'SECOND TAB');assert.equal(tabs.editable,false);
 assert.equal(providerDocument({...result,body:{content:[{endIndex:99999,paragraph:{elements:[{textRun:{content:'truncated'}}]}}]}},'doc-qa').clipped,true);
 const rule=providerDocument({documentId:'doc-qa',title:'With divider',body:{content:[{endIndex:8,paragraph:{elements:[{startIndex:1,endIndex:7,textRun:{content:'Hello\n'}},{startIndex:7,endIndex:8,horizontalRule:{}}]}}]}},'doc-qa');assert.equal(rule.clipped,false);assert.equal(rule.editable,false);
});
test('intent distinguishes PDF analysis from file metadata and native docs from PDF',()=>{
 const drive={slug:'googledrive',key:'GOOGLEDRIVE_GET_FILE_METADATA'};assert.equal(pdfReadIntent(drive,{title:'Download pitch-deck PDF',instruction:'Read actual slides'}),true);assert.equal(pdfReadIntent(drive,{title:'Get PDF metadata',instruction:'Check the file size'}),false);assert.equal(pdfReadIntent(drive,{title:'Find pitch deck PDF',instruction:'Find it'}),false);
 assert.equal(documentIntent(drive,{title:'Read problem validation document',instruction:'Read the actual Google Docs content'}),'docs_read');assert.equal(documentIntent(drive,{title:'Read pitch deck PDF',instruction:'Read PDF document'}),null);
});

test('a located folder with two mixed-format sources is not a Google Docs title search',async()=>{
 const {folderIntent,folderHint,driveFolderQuery,DRIVE_MIME,priorFolders,priorManifest,manifestTargets,exactFolder,listDriveComplete}=await import('./drive-discovery.mjs');
 const a={provider:'composio',slug:'googledrive',nativeKind:'docs_search'};
 const find={title:'Find the project folder',instruction:'Find folder "Project demand validation", containing a pitch deck',provider:'composio',connectionId:'ca_drive',status:'completed',output:{verified:true,data:{files:[{id:'folder-1',name:'Project demand validation',mimeType:DRIVE_MIME.folder}]}}};
 const identify={title:'Identify the two project sources',instruction:'List the files in the folder'};
 assert.equal(folderIntent(a,find,[]),'drive_folder_find');assert.equal(folderIntent(a,identify,[find]),'drive_folder_sources');
 assert.deepEqual(folderHint(find.instruction),{title:'Project demand validation'});
 assert.equal(priorFolders([find,identify],identify,{provider:'composio',id:'ca_other'}).length,0);
 const folder=exactFolder(priorFolders([find,identify],identify,{provider:'composio',id:'ca_drive'}),'Project demand validation');
 assert.equal(folder.id,'folder-1');
 assert.equal(driveFolderQuery({folderId:folder.id}),"trashed = false and 'folder-1' in parents");
 const calls=[],files=await listDriveComplete(async token=>{calls.push(token);return token?{files:[{id:'doc-2',name:'problem validation ',mimeType:DRIVE_MIME.doc,parents:['folder-1']}]}:{data:{files:[{id:'pdf-1',name:'Pitch deck.pdf',mimeType:DRIVE_MIME.pdf,parents:['folder-1']}],nextPageToken:'next'}}},{parentId:'folder-1'});
 assert.deepEqual(calls,[null,'next']);assert.equal(files.length,2);
 identify.status='completed';identify.output={verified:true,data:{folderManifest:{folderId:folder.id,complete:true,membershipVerified:true,files}}};
 const pdf={title:'Read any PDF sources'},slides={title:'Read any Google Slides source'},docs={title:'Read any Google Docs source'};
 const m=priorManifest([find,identify,pdf,slides,docs],pdf);
 assert.equal(manifestTargets(m,pdf).file.id,'pdf-1');assert.equal(manifestTargets(m,slides).kind,'absent');assert.equal(manifestTargets(m,docs).file.id,'doc-2');
 assert.equal(manifestTargets(m,{title:'Read Google Slides source'}),null);
 await assert.rejects(listDriveComplete(async()=>({files:[{id:'wrong',name:'Other file',mimeType:DRIVE_MIME.doc,parents:['different-folder']}]}),{parentId:'folder-1'}),/outside/);
 await assert.rejects(listDriveComplete(async()=>({files:[{id:'missing',name:'Unscoped',mimeType:DRIVE_MIME.pdf}]}),{parentId:'folder-1'}),/missing parent metadata/);
 await assert.rejects(listDriveComplete(async()=>({files:[],nextPageToken:'same'})),/pagination/);
 assert.equal(exactFolder([folder,{...folder,id:'folder-2'}],folder.name),null);
});

test('read every matching verified source, checkpoint by account and file, and never accept an incomplete read',async()=>{
 const {DRIVE_MIME,manifestTargets,readSourceCollection,listDriveComplete}=await import('./drive-discovery.mjs');
 const folderId='folder-a';const pdf=id=>({id,name:id+'.pdf',mimeType:DRIVE_MIME.pdf,parents:[folderId]});
 const files=await listDriveComplete(async()=>({files:[pdf('a'),pdf('b'),{...pdf('trash'),trashed:true}]}),{parentId:folderId});assert.equal(files.length,2);
 const target=manifestTargets({complete:true,files},{title:'Read any PDF sources'});assert.equal(target.kind,'collection');
 const state={},account={id:'account-1',provider:'composio'},calls=[];
 await assert.rejects(readSourceCollection(target,state,account,async f=>{calls.push(f.id);if(f.id==='b')throw Error('temporary');return {fileId:f.id,complete:true}}),/temporary/);
 const results=await readSourceCollection(target,state,account,async f=>{calls.push(f.id);return {fileId:f.id,complete:true}});assert.deepEqual(calls,['a','b','b']);assert.equal(results.length,2);
 await assert.rejects(readSourceCollection(target,state,{...account,id:'account-2'},async f=>({fileId:f.id,complete:false})),/incomplete/);
});
