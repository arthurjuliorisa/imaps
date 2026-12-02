import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { inspectZip, readWorkbook, workbookTemplate, columns, confirmWorkbook, limits } from '../lib/capital-goods-incoming/excel';
import { allowed, authorize, assertOrigin, gates } from '../lib/capital-goods-incoming/auth';
import type { Actor } from '../lib/capital-goods-incoming/contracts';
const JSZip = require('jszip');
async function mutate(fn:(zip:any)=>void) { const zip=await JSZip.loadAsync(await workbookTemplate());fn(zip);return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'}); }
test('template roundtrip uses exact text values and groups; parsing performs no reservation',async()=>{
 const b=Buffer.from(await workbookTemplate());const parsed=await readWorkbook(b);assert.equal(parsed.errors.length,0);assert.equal(parsed.groups.size,1);assert.equal([...parsed.groups.values()][0].items[0].qty,'1.000');
});
test('formulas rejected before ExcelJS',async()=>{ const b=await mutate(zip=>zip.file('xl/worksheets/sheet1.xml','<worksheet><sheetData><row r="1"><c r="A1"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>'));await assert.rejects(readWorkbook(b),/FORMULA_OR_EXTERNAL_LINK/); });
test('external links and macros rejected',async()=>{ for(const path of ['xl/externalLinks/externalLink1.xml','xl/vbaProject.bin'])await assert.rejects(inspectZip(await mutate(zip=>zip.file(path,'x'))));await assert.rejects(inspectZip(await mutate(zip=>zip.file('xl/_rels/book.xml.rels','<Relationships><Relationship TargetMode="External"/></Relationships>')))); });
test('actual streamed expansion limit is enforced despite forged small ZIP sizes',async()=>{
 const b:Buffer=await mutate(zip=>zip.file('bomb.xml','x'.repeat(limits.inflated+1)));
 // Both headers lie about inflated size. The actual inflater still trips 40 MiB.
 for(let n=0;n<b.length-46;n++) { const sig=b.readUInt32LE(n);if(sig===0x04034b50 && b.subarray(n+30,n+38).toString()==='bomb.xml')b.writeUInt32LE(1,n+22);if(sig===0x02014b50 && b.subarray(n+46,n+54).toString()==='bomb.xml')b.writeUInt32LE(1,n+24); }
 await assert.rejects(inspectZip(b),/WORKBOOK_INFLATED_LIMIT/);
});
test('compressed/entry/multiple-sheet and sparse row limits',async()=>{
 await assert.rejects(inspectZip(Buffer.alloc(limits.compressed+1)),/COMPRESSED_LIMIT/);
 await assert.rejects(inspectZip(await mutate(zip=>{for(let n=0;n<201;n++)zip.file(`entry-${n}`, 'x');})),/ZIP_DIRECTORY|ENTRY_LIMIT/);
 await assert.rejects(inspectZip(await mutate(zip=>zip.file('xl/worksheets/sheet2.xml','<worksheet/>'))),/ONE_DATA_SHEET/);
 await assert.rejects(inspectZip(await mutate(zip=>zip.file('xl/worksheets/sheet1.xml','<worksheet><row r="1002"/></worksheet>'))),/ROW_LIMIT/);
});
test('25,000 actual cells rejected before ExcelJS',async()=>{await assert.rejects(inspectZip(await mutate(zip=>zip.file('xl/worksheets/sheet1.xml','<worksheet>'+ '<c/>'.repeat(25001)+'</worksheet>'))),/CELL_OR_ROW_LIMIT/);});
test('1001 actual data rows and 101 groups rejected',async()=>{
 for(const [rows,groups] of [[1001,1],[101,101]]){const book=new ExcelJS.Workbook();const sheet=book.addWorksheet('data');sheet.addRow([...columns]);
 for(let n=0;n<rows;n++)sheet.addRow([`group-${n%groups}`,'2026-12-02','1370','N','N','N','EV','','','Supplier','HIBE-M',`ITEM-${n}`,'Machine','','PCS','1','IDR','0']);
 await assert.rejects(readWorkbook(Buffer.from(await book.xlsx.writeBuffer())));}
});
test('confirm rejects preview drift before DB writes and never allocates substitutes',async()=>{
 const buffer=Buffer.from(await workbookTemplate());const actor:Actor={company:1370,user:'offline',grants:{canView:true,canCreate:true,canEdit:true}};
 await assert.rejects(confirmWorkbook({} as never,actor,buffer,{workbookHash:'changed',groups:[{group:'receipt-1',reference:'FI-1370-261202-001'}]}),/PREVIEW_CHANGED/);
});
test('View is required alongside every command grant',()=>{
 for(const action of ['view','create','edit','submit','send'] as const)assert.equal(allowed({canView:false,canCreate:true,canEdit:true},action),false);
 assert.equal(allowed({canView:true,canCreate:true,canEdit:false},'create'),true);assert.equal(allowed({canView:true,canCreate:true,canEdit:false},'send'),false);
});
test('server gate defaults disabled and Send requires its own company gate',()=>{
 assert.deepEqual(gates(1370,{}),{entry:false,send:false});assert.deepEqual(gates(1370,{CG_IN_ENABLED_COMPANIES:'1370',CG_IN_CUTOVER_VERIFIED:'guards-drained-history-acl-uat'}),{entry:true,send:false});
 assert.equal(gates(1310,{CG_IN_ENABLED_COMPANIES:'1310',CG_IN_SEND_ENABLED_COMPANIES:'1310',CG_IN_CUTOVER_VERIFIED:'guards-drained-history-acl-uat'}).send,false);
});
test('origin and scoped server grants cannot be supplied by request body',async()=>{
 const request=new Request('https://imaps.test/api/customs/capital-goods-incoming',{method:'POST',headers:{Origin:'https://imaps.test'}});
 assert.throws(()=>assertOrigin(new Request(request,{headers:{Origin:'https://evil.test'}})));
 assert.throws(()=>assertOrigin(new Request(request,{headers:{}})));
 const globals=globalThis as any;
 for(const role of ['ADMIN','SUPER_ADMIN']){globals.__capitalSession={user:{id:'offline',role,companyCode:'1370'}};assert.equal((await authorize(request,'send')).company,1370);}
 globals.__capitalSession={user:{id:'offline',role:'USER',companyCode:'1370'}};globals.__capitalGrants={canView:false,canCreate:true,canEdit:true};await assert.rejects(authorize(request,'send'),/FORBIDDEN/);
 globals.__capitalSession={user:{id:'offline',role:'ADMIN',companyCode:null}};await assert.rejects(authorize(request,'view'),/COMPANY_REQUIRED/);
});

test('bounded confirm body retains all 100 reviewed IDs without relying on HTTP headers',async()=>{
 const { confirmWorkbookRequest }=await import('../lib/capital-goods-incoming/excel');const workbook=Buffer.from(await workbookTemplate());
 const groups=Array.from({length:100},(_,n)=>({group:`group-${n}`,reference:`FI-1370-261202-${String(n+1).padStart(3,'0')}`}));const reviewed={workbookHash:'offline',groups};const json=Buffer.from(JSON.stringify(reviewed));const length=Buffer.alloc(4);length.writeUInt32BE(json.length);
 const request=new Request('https://imaps.test/import/confirm',{method:'POST',body:Buffer.concat([length,json,workbook])});const parsed=await confirmWorkbookRequest(request);
 assert.deepEqual(parsed.reviewed,reviewed);assert.deepEqual(parsed.buffer,workbook);
 length.writeUInt32BE(65537);await assert.rejects(confirmWorkbookRequest(new Request('https://imaps.test/import/confirm',{method:'POST',body:Buffer.concat([length,json,workbook])})),/INVALID_REVIEW/);
});
test('XML entity encoding cannot hide an external relationship from preflight',async()=>{
 await assert.rejects(inspectZip(await mutate(zip=>zip.file('xl/_rels/book.xml.rels','<Relationships><Relationship TargetMode="Exter&#110;al"/></Relationships>'))),/FORMULA_OR_EXTERNAL_LINK/);
});
