import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { Prisma } from '@prisma/client';
import { INSWIntegrationService } from '../lib/services/insw-integration.service';
import { INSWIntegrationRepository } from '../lib/repositories/insw-integration.repository';
const baseline='f3f03dc4960cb19e6d3ed7a3543e7913f3d40a72';
const row=(date:string,code:string)=>({id:7,wms_id:'FI-1370-261202-001',company_code:1370,company_name:'Receiving',customs_document_type:null,cust_doc_registration_no:'N',reg_date:null,is_non_facility:true,doc_number:'EVIDENCE',doc_date:new Date(date),shipper_name:'Supplier',type_code:'HIBE-M',item_code:code,item_name:code,unit:'PCS',quantity:new Prisma.Decimal('1.125'),value_amount:new Prisma.Decimal('123.4567')});
function fixture(){
 const queries:{sql:string;args:any[]}[]=[];const rows=[row('2026-12-01','OTHER-DATE'),row('2026-12-02','ITEM-1'),row('2026-12-02','ITEM-2')];
 const db={$queryRawUnsafe:async(sql:string,...args:any[])=>{queries.push({sql,args});return args.length===3?rows.filter(r=>r.doc_date.toISOString().slice(0,10)===args[2]):rows;},insw_uom_mapping:{findMany:async()=>[{wms_uom:'PCS',insw_uom:'PCE',is_active:true}]}};
 return{db:db as never,queries};
}
test('default official conversion bytes match immutable baseline with same inputs',async()=>{
 const source=readFileSync(`${process.env.CG_IN_OFFLINE_EVIDENCE}/insw-integration.service.ts`,'utf8');
 const Module=require('node:module');const filename=process.cwd()+'/lib/services/__offline_baseline__.cjs';const mod=new Module(filename);mod.filename=filename;mod.paths=Module._nodeModulePaths(process.cwd()+'/lib/services');
 mod._compile(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText,filename);
 const repoFile=process.cwd()+'/lib/repositories/__offline_baseline__.cjs';const repo=new Module(repoFile);repo.filename=repoFile;repo.paths=Module._nodeModulePaths(process.cwd()+'/lib/repositories');
 repo._compile(ts.transpileModule(readFileSync(`${process.env.CG_IN_OFFLINE_EVIDENCE}/insw-integration.repository.ts`,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText,repoFile);
 const h=fixture();const original=new mod.exports.INSWIntegrationService('','',true,h.db);original.repository=new repo.exports.INSWIntegrationRepository(h.db);const before=await original.convertPemasukanToINSW(1370,[7]);
 const after=await new INSWIntegrationService('','',true,h.db).convertPemasukanToINSW(1370,[7]);assert.equal(JSON.stringify(after),JSON.stringify(before));
 assert.equal(h.queries[0].sql,h.queries[1].sql);assert.deepEqual(h.queries[0].args,h.queries[1].args);
});
test('local branch binds exact date and retains all items, UOM, category and N/N/N documents',async()=>{
 const h=fixture();const payload=await new INSWIntegrationService('','',true,h.db).convertPemasukanToINSW(1370,[7],'2026-12-02');
 assert.match(h.queries[0].sql,/doc_date = \$3::date/);assert.deepEqual(h.queries[0].args,[1370,[7],'2026-12-02']);
 const items=payload.data[0].dokumenKegiatan[0].barangTransaksi;assert.equal(items.length,2);assert.ok(items.every(i=>i.kdSatuan==='PCE' && i.jumlah===1.125 && i.nilai===123.4567 && i.dokumen.length===0));
});
test('empty selection keeps original no-query contract',async()=>{
 const h=fixture();assert.deepEqual(await new INSWIntegrationRepository(h.db).getLaporanPemasukanByIds(1370,[],'2026-12-02'),[]);assert.equal(h.queries.length,0);
});
