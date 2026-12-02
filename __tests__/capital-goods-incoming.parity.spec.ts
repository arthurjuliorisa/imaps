import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { IncomingGoodsService } from '../lib/services/incoming-goods.service';
import { validateWmsRetryPayload, reprocessWmsPayload, findPersistedWmsTransaction, continueWmsRetryToInsw } from '../lib/services/wms-reprocess.service';
import { submitIncomingOriginals } from '../lib/insw-queue/incoming-coordination';
import { regenerateWmsInsw } from '../lib/insw-queue/manual-regeneration';
import { POST as resend } from '../app/api/insw/logs/[id]/resend/route';
const BASE='f3f03dc4960cb19e6d3ed7a3543e7913f3d40a72';
const g=globalThis as any;
const payload=()=>({wms_id:'WMS-ORDINARY',company_code:1370,owner:1380,customs_document_type:'N',ppkek_number:'N',customs_registration_date:'N',incoming_evidence_number:'EVIDENCE',incoming_date:'2026-12-02',invoice_number:null,invoice_date:null,shipper_name:'Supplier',timestamp:'2026-12-02T00:00:00Z',items:[{item_type:'HIBE-M',item_code:'MACHINE',item_name:'Machine',hs_code:null,uom:'PCS',qty:1,currency:'IDR',amount:0}]});
function setup(){g.__capitalCaptures=[];g.__capitalCreate=async(p:any)=>({id:1,company_code:p.company_code,wms_id:p.wms_id,incoming_date:new Date(p.incoming_date),items_count:p.items.length});g.__capitalDB={item_types:{findMany:async()=>[{item_type_code:'HIBE-M'}]},stock_daily_snapshot:{findMany:async()=>[]},incoming_goods:{findFirst:async()=>null,findMany:async()=>[]},companies:{findUnique:async()=>({company_type:'BZ'})}};}
function original(path:string){const Module=require('node:module');const filename=process.cwd()+'/'+path;const mod=new Module(filename);mod.filename=filename;mod.paths=Module._nodeModulePaths(filename.slice(0,filename.lastIndexOf('/')));mod._compile(ts.transpileModule(readFileSync(`${process.env.CG_IN_OFFLINE_EVIDENCE}/${path.split('/').pop()}`,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText,filename);return mod.exports;}
test('ordinary new request acceptance and validation error match immutable baseline',async()=>{
 setup();const Before=original('lib/services/incoming-goods.service.ts').IncomingGoodsService;
 for(const p of [payload(),{...payload(),items:[]}]){const a=await new Before().processIncomingGoods(p);const b=await new IncomingGoodsService().processIncomingGoods(p);if(a.success)delete a.data.validated_at;if(b.success)delete (b.data as any).validated_at;assert.deepEqual(b,a);}
});
test('new FI variants reject before duplicate checks, async writes or queue capture',async()=>{
 setup();let writes=0;g.__capitalCreate=async()=>{writes++;throw Error('unexpected');};
 for(const ref of ['FI-1370-261202-001',' fi-1370-261202-001 ','\tFi-1370-261202-001\u00a0']){
  const r=await new IncomingGoodsService().processIncomingGoods({...payload(),wms_id:ref});assert.equal(r.success,false);if(!r.success)assert.equal(r.errors[0].code,'RESERVED_FI_NAMESPACE');}
 assert.equal(writes,0);assert.equal(g.__capitalCaptures.length,0);
});
test('ordinary retry/reprocess/BZ continuation parity and date relocation forwarding',async()=>{
 setup();const before=original('lib/services/wms-reprocess.service.ts');
 await validateWmsRetryPayload('incoming_goods',payload(),{companyCode:1370,wmsId:'WMS-ORDINARY'});
 await before.validateWmsRetryPayload('incoming_goods',payload(),{companyCode:1370,wmsId:'WMS-ORDINARY'});
 assert.deepEqual(await reprocessWmsPayload('incoming_goods',payload()),await before.reprocessWmsPayload('incoming_goods',payload()));
 let forwarded='';g.__capitalCreate=async(p:any)=>{forwarded=p.incoming_date;return{id:1,items_count:1};};await reprocessWmsPayload('incoming_goods',{...payload(),incoming_date:'2026-12-01'});assert.equal(forwarded,'2026-12-01');
 const transaction={id:1,companyCode:1370,wmsId:'WMS-ORDINARY'};assert.deepEqual(await continueWmsRetryToInsw('incoming_goods',transaction),await before.continueWmsRetryToInsw('incoming_goods',transaction));
 await assert.rejects(validateWmsRetryPayload('incoming_goods',payload(),{companyCode:1310,wmsId:'WMS-ORDINARY'}));
});
test('persisted retry retains exact-date ambiguity rejection without relocating source',async()=>{
 setup();g.__capitalDB.incoming_goods.findMany=async()=>[{id:1,incoming_date:new Date('2026-12-01')}];
 await assert.rejects(findPersistedWmsTransaction('incoming_goods',payload()),/different transaction date/);
});
test('direct reprocess/find/continuation calls cannot bypass owned FI fence',async()=>{
 setup();g.__capitalDB.$queryRaw=async()=>[{owned:true,evidence:true,ambiguous:false}];let writes=0;g.__capitalCreate=async()=>{writes++;};const p={...payload(),wms_id:'FI-1370-261202-001'};
 await assert.rejects(validateWmsRetryPayload('incoming_goods',p,{companyCode:1370,wmsId:p.wms_id}));
 await assert.rejects(reprocessWmsPayload('incoming_goods',p));await assert.rejects(findPersistedWmsTransaction('incoming_goods',p));
 g.__capitalDB.incoming_goods.findMany=async()=>[{...p,id:1,incoming_date:new Date(p.incoming_date)}];await assert.rejects(continueWmsRetryToInsw('incoming_goods',{id:1,companyCode:1370,wmsId:p.wms_id}));assert.equal(writes,0);assert.equal(g.__capitalCaptures.length,0);
});
test('local source without acceptance/queue evidence cannot enroll through protected canonical route',async()=>{
 setup();await assert.rejects(submitIncomingOriginals({$queryRaw:async()=>[]} as never,1370,[1],'offline'),/Eligible persisted WMS/);assert.equal(g.__capitalCaptures.length,0);
});
test('protected regeneration rejects absent WMS audit identity',async()=>{
 setup();await assert.rejects(regenerateWmsInsw({$queryRaw:async()=>[]} as never,{id:'offline',role:'ADMIN',companyCode:1370},BigInt(1),{reason:'Reviewed'}));assert.equal(g.__capitalCaptures.length,0);
});
test('generic resend returns 409 for local tracking type, including FAILED',async()=>{
 setup();g.__capitalDB.insw_tracking_log={findFirst:async()=>({transaction_type:'capital_goods_in',insw_status:'FAILED'})};
 const r=await resend(new Request('https://imaps.test/api/insw/logs/1/resend',{method:'POST'}),{params:Promise.resolve({id:'1'})});assert.equal(r.status,409);
});
test('all protected tracked files stay byte-identical to immutable BASE',()=>{
 const allow=new Set(['prisma/schema.prisma','app/(authenticated)/customs/capital-goods-transactions/page.tsx','lib/services/incoming-goods.service.ts','lib/services/wms-reprocess.service.ts','lib/services/insw-integration.service.ts','lib/repositories/insw-integration.repository.ts']);
 const snapshot=JSON.parse(readFileSync(`${process.env.CG_IN_OFFLINE_EVIDENCE}/baseline-tree.json`,'utf8'));assert.equal(snapshot.base,BASE);let count=0;
 for(const entry of snapshot.entries){const path=entry.path;if(allow.has(path))continue;const bytes=readFileSync(path);const blob=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');assert.equal(blob,entry.blob,path);count++;}
 console.log(`PROTECTED_BASE_BYTES files=${count} base=${BASE}`);
});
test('legacy generators remain outside FI and UI has explicit confirmation and fixed-reference dispatch',()=>{
 const scrap=readFileSync('app/api/customs/scrap/incoming/route.ts','utf8');assert.match(scrap,/SCRAP-IN-/);
 const ui=readFileSync('app/components/customs/capital-goods-incoming/ReceiptStatus.tsx','utf8');assert.match(ui,/Confirm \{confirm\}/);assert.match(ui,/version: value.version/);assert.match(ui,/value.actions.send/);
 const page=readFileSync('app/(authenticated)/customs/capital-goods-transactions/page.tsx','utf8');assert.match(page,/params.row.transactionType === 'OUT'/);assert.match(page,/incomingStatus.create/);
});
test('ordinary asynchronous persistence failure preserves acceptance and existing failure-log shape',async()=>{
 const Before=original('lib/services/incoming-goods.service.ts').IncomingGoodsService;const outcomes:any[]=[];
 for(const Service of [Before,IncomingGoodsService]){
  setup();const logs:any[]=[];g.__capitalDB.activity_logs={create:async()=>({id:BigInt(1)})};g.__capitalDB.wms_transmission_logs={create:async({data}:any)=>{logs.push(data);return{id:BigInt(2)};}};
  g.__capitalCreate=async()=>{throw Error('offline synthetic persistence failure');};const result=await new Service().processIncomingGoods(payload());assert.equal(result.success,true);await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(logs.length,1);const {expires_at, ...log}=logs[0];delete log.imaps_error_response.timestamp;outcomes.push(log);
 }
 assert.deepEqual(outcomes[1],outcomes[0]);assert.equal(outcomes[1].error_type,'ASYNC_PROCESSING_ERROR');
});
