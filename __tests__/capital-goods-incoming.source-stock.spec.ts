import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { Prisma } from '@prisma/client';
import { validateReceipt, decimal, editableInput, realDate } from '../lib/capital-goods-incoming/validation';
import { saveManualReceipt, saveReceipts, assertEdit, equalReceipt, submitReceipt, editReceipt } from '../lib/capital-goods-incoming/lifecycle';
import { stockKeys, recoverStock, processSavedStock, stockContinuationDeadline } from '../lib/capital-goods-incoming/stock';
import { validateMasters, readOwned, sourceInput, headerData, type Owned } from '../lib/capital-goods-incoming/repository';
import { project, statusBatch, statusHistoryDocumentPath } from '../lib/capital-goods-incoming/status';
import { foldedReference, JS_TRIM } from '../lib/capital-goods-incoming/namespace';
import type { Actor } from '../lib/capital-goods-incoming/contracts';
process.env.CG_IN_CUTOVER_VERIFIED = 'guards-drained-history-acl-uat'; process.env.CG_IN_ENABLED_COMPANIES = '1310,1370,1380';
const actor: Actor = { company: 1370, user: 'offline', grants: { canView: true, canCreate: true, canEdit: true, canDelete: true, canSend: true } };
const raw = (count = 1) => ({ wms_id: 'FI-1370-261202-001', incoming_date: '2026-12-02', owner: 1380,
  customs_document_type: 'N', ppkek_number: 'N', customs_registration_date: 'N', incoming_evidence_number: 'EV', invoice_number: null, invoice_date: null, shipper_name: 'Supplier',
  items: Array.from({ length: count }, (_, n) => ({ item_type: 'HIBE-M', item_code: `ITEM-${n}`, item_name: 'Machine', hs_code: null, uom: 'PCS', qty: '1.000', currency: 'IDR', amount: '0.0000' })) });
function createDB(collision = false) {
  const state = { headers: [] as any[], items: [] as any[], controls: 0 }; let queries = 0; let rejectOwner = false;
  const counted = (f: (...args: any[]) => any) => async (...args: any[]) => { queries++; return f(...args); };
  const tx = {
    $queryRaw: counted((q: any) => q.sql?.includes('p.prefix') ? [{ prefix: 'FI-1370-261202-', maximum: '4' }] : q.sql?.includes('stock_daily_snapshot') ? [] : [{ conflict: false }]), $executeRaw: counted(() => { if (collision) throw Object.assign(Error('control unique collision'), { code: 'P2002' }); state.controls++; return 1; }),
    companies: { findMany: counted(() => (rejectOwner ? [1370] : [1370,1380]).map(code => ({ code }))) },
    item_types: { findMany: counted(() => [{ item_type_code: 'HIBE-M' }]) },
    insw_uom_mapping: { findMany: counted(() => [{ wms_uom: 'PCS' }]) }, stock_daily_snapshot: { findMany: counted(() => []) },
    incoming_goods: { createManyAndReturn: counted(({ data }) => { const rows = data.map((h: any, n: number) => ({ ...h, id: state.headers.length + n + 1 })); state.headers.push(...rows); return rows; }) },
    incoming_good_items: { createMany: counted(({ data }) => { assert.ok(data.length <= 100); state.items.push(...data); return { count: data.length }; }) },
  };
  const db = { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => { const prior = { headers: [...state.headers], items: [...state.items], controls: state.controls }; try { return await fn(tx); } catch (e) { Object.assign(state, prior); throw e; } } };
  return { db: db as never, tx, state, queries: () => queries, inactiveOwner: () => { rejectOwner = true; } };
}
test('exact decimal strings and real dates reject rounding, exponent, future and partial markers', () => {
  assert.equal(decimal('999999999999.999',15,3,true),'999999999999.999'); assert.equal(decimal('0.0000',18,4,false),'0');
  for (const v of ['1.0001','1e2','-1','0','1000000000000','01']) assert.throws(() => decimal(v,15,3,true));
  assert.equal(realDate('2026-02-30'), false);
  assert.throws(() => validateReceipt({ ...raw(), incoming_date:'2099-12-02' },1370));
  assert.throws(() => validateReceipt({ ...raw(), ppkek_number:'PP' },1370));
  assert.throws(() => validateReceipt({ ...raw(), invoice_number:'INV' },1370));
  const v = validateReceipt(raw(),1370); assert.equal(v.customs_document_type,null); assert.equal(v.customs_registration_date,null); assert.equal(v.is_non_facility,true);
});
test('free movement retained for receiving SEZ and rejected for BZ', () => {
  const v = { ...raw(), customs_document_type:'free_movement-IN', ppkek_number:'PP', customs_registration_date:'2026-12-01' };
  assert.equal(validateReceipt(v,1370).customs_document_type,'free_movement-IN');
  assert.throws(() => validateReceipt({ ...v, wms_id:'FI-1310-261202-001' },1310));
});
for (const [api, stored] of [['free_movement','FREE_MOVEMENT'], ['free_movement-IN','FREE_MOVEMENT_IN'], ['BC23','BC23'], ['PPKEKTLDDP','PPKEKTLDDP']]) test(`persistence maps validated ${api} to Prisma ${stored}`, async () => {
  const v = { ...raw(), customs_document_type:api, ppkek_number:'PP', customs_registration_date:'2026-12-01' };
  const h = createDB(); await saveReceipts(h.db,actor,[v]);
  assert.equal(h.state.headers[0].customs_document_type,stored);
  assert.equal(h.state.headers[0].is_non_facility,false);
  if (api.startsWith('free_movement')) {
    assert.throws(() => validateReceipt({ ...v,wms_id:'FI-1310-261202-001' },1310),/SEZ_REQUIRED/);
  }
});
test('persistence preserves N/N/N nulls and rejects unsupported customs values', () => {
  const v=validateReceipt(raw(),1370), h=headerData(v,1370);
  assert.equal(h.customs_document_type,null); assert.equal(h.customs_registration_date,null);
  assert.equal(h.ppkek_number,'N'); assert.equal(h.is_non_facility,true);
  assert.throws(()=>headerData({...v,customs_document_type:'untrusted'},1370),/Unsupported customs_document_type/);
  assert.throws(()=>validateReceipt({...raw(),customs_document_type:'free_movement-OUT',ppkek_number:'PP',customs_registration_date:'2026-12-01'},1370),/INVALID_CUSTOMS/);
});
for (const count of [1,100,1000]) test(`atomic source/control inserts: ${count} items; fixed batched query cost`, async () => {
  const h = createDB(); const scopes = await saveReceipts(h.db,actor,[raw(count)]);
  assert.equal(scopes.length,1); assert.equal(h.state.headers.length,1); assert.equal(h.state.items.length,count); assert.equal(h.state.controls,1);
  assert.equal(h.queries(),8 + Math.ceil(count/100));
  console.log(`OFFLINE_QUERY_COUNT items=${count} groups=1 queries=${h.queries()}`);
});
test('100 receipt groups and 1000 items use the same batch cost', async () => {
  const h = createDB(); const values = Array.from({ length:100 },(_, n) => ({ ...raw(10),wms_id:`FI-1370-261202-${String(n+1).padStart(3,'0')}` }));
  await saveReceipts(h.db,actor,values); assert.equal(h.state.headers.length,100); assert.equal(h.state.items.length,1000); assert.equal(h.queries(),18);
  console.log(`OFFLINE_QUERY_COUNT items=1000 groups=100 queries=${h.queries()}`);
});
test('control uniqueness failure rolls back complete source transaction and never changes reviewed ID', async () => {
  const h = createDB(true); const v = raw(); await assert.rejects(saveReceipts(h.db,actor,[v]));
  assert.equal(h.state.headers.length,0); assert.equal(h.state.items.length,0); assert.equal(v.wms_id,'FI-1370-261202-001');
});
test('owner activity is checked independently and no source is written on rejection', async () => {
  const h = createDB(); h.inactiveOwner(); await assert.rejects(saveReceipts(h.db,actor,[raw()])); assert.equal(h.state.headers.length,0);
});
test('limited edit supports stable IDs/increase/additions; denies every identity/removal/customs transition', () => {
  const before = validateReceipt(raw(),1370); before.items[0].id=10;
  const next = structuredClone(before); next.items[0].qty='2'; next.items[0].item_name='Changed'; next.items.push({ ...next.items[0], id:undefined, item_code:'NEW' });
  assert.doesNotThrow(() => assertEdit(before,next));
  const patches = [ { items:[] }, { ppkek_number:'OTHER' }, { owner:1310, incoming_date:'2026-12-01' },
    ...[{ qty:'0.5' },{ item_type:'HIBE-T' },{ item_code:'OTHER' },{ uom:'KG' },{ id:11 }].map(p => ({ items:[{ ...before.items[0],...p }] })) ];
  for (const patch of patches) assert.throws(() => assertEdit(before,{ ...before,...patch } as never));
  assert.equal(equalReceipt(before,validateReceipt({ ...editableInput(before), items:[{ ...before.items[0],qty:'1.000' }] },1370)),true);
});
function owned() {
  const v=validateReceipt(raw(),1370); const scope={ company:1370,id:1,date:'2026-12-02',reference:v.wms_id };
  const o = { control: { company_code:1370,incoming_good_id:1,incoming_date:new Date(scope.date), wms_id:scope.reference, version:1,stock_version:1,stock_state:'PENDING',remaining_keys:stockKeys(1370,v,1),lock_kind:null,send_state:'NONE',claim_id:null,tracking_log_id:null },
    header:{ ...v,id:1,company_code:1370,incoming_date:new Date(v.incoming_date),invoice_date:null,customs_registration_date:null },
    items:v.items.map((i,n)=>({ ...i,id:n+1, incoming_good_id:1,incoming_good_company:1370,incoming_good_date:new Date(scope.date), qty:new Prisma.Decimal(i.qty),amount:new Prisma.Decimal(i.amount) })) } as unknown as Owned;
  return { o,scope };
}
test('scoped ownership fails closed without controls or matching reference', async () => {
  await assert.rejects(readOwned({ $queryRaw: async()=>[] } as never,owned().scope));
});
test('stock cascade/name work and key removal commit together, including after BZ lock; JSONB key order independent', async () => {
  const {o,scope}=owned(); o.control.lock_kind='BZ';
  o.control.remaining_keys=o.control.remaining_keys.map(k=>({ version:k.version,date:k.date,name:k.name,uom:k.uom,code:k.code,type:k.type,company:k.company }));
  let calls=0; let removed=false; let synced=false;
  const tx={ $queryRaw:async(q:any,...values:any[])=>{ calls++; const s=Array.isArray(q)?q.join(''):q.sql;
    if(s.includes('sync_item_description_from_payload')) {
      assert.match(s,/SELECT \* FROM sync_item_description_from_payload\(/);
      assert.deepEqual(values,[1370,'HIBE-M','ITEM-0','PCS','Machine']); synced=true;
      return [{sds_updated_count:1,wip_updated_count:0}];
    }
    return s.includes('capital_goods_incoming_controls')?[o.control]:[]; },
    $executeRaw:async()=>{ calls++; removed=true; return 1; }, incoming_goods:{ findMany:async()=>{ calls++;return [o.header]; } },incoming_good_items:{ findMany:async()=>{ calls++;return o.items; } } };
  const result=await recoverStock({ $transaction:async(f:any)=>f(tx) } as never,scope,1);
  assert.equal(result.state,'COMPLETE'); assert.equal(removed,true); assert.equal(synced,true); assert.equal(calls,10); // 6 fixed + 4 per identity.
});
test('stock failure rolls back pending-key removal and only conditionally marks current version', async () => {
  const {o,scope}=owned(); let removal=false; let marked=false;
  const tx={ $queryRaw:async(q:any)=>{ const s=Array.isArray(q)?q.join(''):q.sql; if(s.includes('recalculate_item'))throw Error('failure');return s.includes('capital_goods_incoming_controls')?[o.control]:[]; },$executeRaw:async()=>{removal=true;},incoming_goods:{findMany:async()=>[o.header]},incoming_good_items:{findMany:async()=>o.items} };
  const db={ $transaction:async(f:any)=>f(tx),$executeRaw:async(q:any,...args:any[])=>{ marked=true;assert.match(q.join(''),/stock_version =/);assert.ok(args.includes(1)); } };
  await assert.rejects(recoverStock(db as never,scope,1)); assert.equal(removal,false); assert.equal(marked,true); assert.equal(o.control.remaining_keys.length,1);
});
test('DTO hides internal evidence, projects armed as unknown and tracking success disagreement as repair', () => {
  const {o,scope}=owned(); o.control.send_state='ARMED';o.control.lock_kind='SEZ';
  const dto=project(o,scope,actor,true,false); assert.equal(dto.send,'UNKNOWN'); assert.equal(dto.actions.send,false);
  assert.equal(project(o,scope,actor,true,false,'SUCCESS').send,'REPAIR_NEEDED');
  const serialized=JSON.stringify(dto); for(const key of ['remaining_keys','claim_id','tracking_log_id','payloadHash']) assert.equal(serialized.includes(key),false);
  o.items[0].item_type='HIBE'; assert.equal(project(o,scope,actor,true,false).actions.stockRetry,true); assert.equal(project(o,scope,actor,true,false).actions.edit,false);
});
test('status rejects unbounded and cross-company tuples before a query', async () => {
  const {scope}=owned(); await assert.rejects(statusBatch({} as never,actor,Array(101).fill(scope)));
  await assert.rejects(statusBatch({} as never,actor,[{...scope,company:1310}]));
});

test('actual Edit normalized no-op preserves version and avoids source/control writes; stale and locked commands fail', async()=>{
 const {o,scope}=owned();o.control.stock_state='COMPLETE';o.control.remaining_keys=[];let writes=0;
 const tx:any={$queryRaw:async(q:any)=>{const s=Array.isArray(q)?q.join(''):q.sql;return s.includes('capital_goods_incoming_controls')?[o.control]:[];},$executeRaw:async()=>{writes++;return 1;},
  incoming_goods:{findMany:async()=>[o.header],updateMany:async()=>{writes++;return{count:1};}},incoming_good_items:{findMany:async()=>o.items},
  companies:{findMany:async()=>[{code:1370},{code:1380}]},item_types:{findMany:async()=>[{item_type_code:'HIBE-M'}]},insw_uom_mapping:{findMany:async()=>[{wms_uom:'PCS'}]},stock_daily_snapshot:{findMany:async()=>[]}};
 const db:any={$transaction:async(f:any)=>f(tx)};const v=editableInput(sourceInput(o));
 assert.deepEqual(await editReceipt(db,actor,scope,1,v),{version:1,changed:false});assert.equal(writes,0);
 await assert.rejects(editReceipt(db,actor,scope,2,v),/EDIT_NOT_ALLOWED/);o.control.lock_kind='SEZ';await assert.rejects(editReceipt(db,actor,scope,1,v),/EDIT_NOT_ALLOWED/);assert.equal(writes,0);
});
for (const stockState of ['PENDING', 'FAILED'] as const) test(`actual BZ Submit locks ${stockState} stock without claiming or sending`, async()=>{
 const {o,scope}=owned();o.control.stock_state=stockState;scope.company=1310;scope.reference='FI-1310-261202-001';o.control.company_code=1310;o.control.wms_id=scope.reference;o.header.company_code=1310;o.header.wms_id=scope.reference;
 const bz={...actor,company:1310};let locked=false;
 const tx:any={$queryRaw:async(q:any)=>{const s=Array.isArray(q)?q.join(''):q.sql;return s.includes('capital_goods_incoming_controls')?[o.control]:[];},$executeRaw:async(q:any)=>{assert.match(q.join(''),/lock_kind = 'BZ'/);assert.doesNotMatch(q.join(''),/claim_id|send_state =/);locked=true;return 1;},
  incoming_goods:{findMany:async()=>[o.header]},incoming_good_items:{findMany:async()=>o.items},companies:{findMany:async()=>[{code:1310},{code:1380}],findUnique:async()=>({company_type:'BZ'})},
  item_types:{findMany:async()=>[{item_type_code:'HIBE-M'}]},insw_uom_mapping:{findMany:async()=>[{wms_uom:'PCS'}]},stock_daily_snapshot:{findMany:async()=>[]}};
 assert.deepEqual(await submitReceipt({$transaction:async(f:any)=>f(tx)} as never,bz,scope,1),{locked:true});assert.equal(locked,true);assert.equal(o.control.stock_state,stockState);
});
test('stale stock retry cannot mark a newer version failed',async()=>{
 const {o,scope}=owned();let marked=false;
 const tx:any={$queryRaw:async(q:any)=>{const s=Array.isArray(q)?q.join(''):q.sql;return s.includes('capital_goods_incoming_controls')?[o.control]:[];},incoming_goods:{findMany:async()=>[o.header]},incoming_good_items:{findMany:async()=>o.items}};
 await assert.rejects(recoverStock({$transaction:async(f:any)=>f(tx),$executeRaw:async()=>{marked=true;}} as never,scope,2),/STALE_VERSION/);assert.equal(marked,false);
});
for(const size of [1,100])test(`batched status ${size} current-page tuples uses four fixed reads for pending owned receipts`,async()=>{
 const {o,scope}=owned();let queries=0;const counted=(f:any)=>async(...args:any[])=>{queries++;return f(...args);};
 const scopes=Array.from({length:size},(_,n)=>({...scope,id:n+1,reference:`FI-1370-261202-${String(n+1).padStart(3,'0')}`}));
 const controls=scopes.map(s=>({...o.control,incoming_good_id:s.id,wms_id:s.reference}));const headers=scopes.map(s=>({...o.header,id:s.id,wms_id:s.reference}));const items=scopes.map(s=>({...o.items[0],incoming_good_id:s.id}));
 const tx:any={$queryRaw:counted((q:any)=>q.sql.includes('stock_daily_snapshot')?[]:q.sql.includes('SELECT c.*')?controls:scopes.map(s=>({id:s.id,date:s.date,conflict:false}))),
  incoming_goods:{findMany:counted(()=>headers)},incoming_good_items:{findMany:counted(()=>items)},companies:{findUnique:counted(()=>({status:'ACTIVE',deleted_at:null,company_type:'SEZ'})),findMany:counted(()=>[{code:1380}])},
  item_types:{findMany:counted(()=>[{item_type_code:'HIBE-M'}])},insw_uom_mapping:{findMany:counted(()=>[{wms_uom:'PCS'}])},stock_daily_snapshot:{findMany:counted(()=>[])}};
 const result=await statusBatch({$transaction:async(f:any)=>f(tx)} as never,actor,scopes);assert.equal(result.receipts.length,size);assert.ok(result.receipts.every(r=>r.owned));assert.equal(queries,4);
 console.log(`OFFLINE_STATUS_QUERY_COUNT tuples=${size} queries=${queries}`);
});

for(const size of [1,100])test(`batched observed HTTP status ${size} preserves UNKNOWN and locks with one existing tracking read`,async()=>{
 const {o,scope}=owned();let queries=0;const counted=(f:any)=>async(...args:any[])=>{queries++;return f(...args);};
 const scopes=Array.from({length:size},(_,n)=>({...scope,id:n+1,reference:`FI-1370-261202-${String(n+1).padStart(3,'0')}`}));
 const controls=scopes.map(s=>({...o.control,incoming_good_id:s.id,wms_id:s.reference,stock_state:'COMPLETE',lock_kind:'SEZ',send_state:'UNKNOWN',claim_id:'offline',tracking_log_id:BigInt(s.id)}));
 const logs=scopes.map(s=>({id:BigInt(s.id),transaction_id:s.id,wms_id:s.reference,insw_status:'FAILED',metadata:{provenance:'LOCAL_CAPITAL_GOODS_IN_V2',...s,version:1,claim:'offline',capitalGoodsInOutcome:{http:s.id===1?400:null}}}));const headers=scopes.map(s=>({...o.header,id:s.id,wms_id:s.reference}));const items=scopes.map(s=>({...o.items[0],incoming_good_id:s.id}));
 const tx:any={insw_tracking_log:{findMany:counted(()=>logs)},$queryRaw:counted((q:any)=>q.sql.includes('stock_daily_snapshot')?[]:q.sql.includes('SELECT c.*')?controls:scopes.map(s=>({id:s.id,date:s.date,conflict:false}))),
  incoming_goods:{findMany:counted(()=>headers)},incoming_good_items:{findMany:counted(()=>items)},companies:{findUnique:counted(()=>({status:'ACTIVE',deleted_at:null,company_type:'SEZ'})),findMany:counted(()=>[{code:1380}])},
  item_types:{findMany:counted(()=>[{item_type_code:'HIBE-M'}])},insw_uom_mapping:{findMany:counted(()=>[{wms_uom:'PCS'}])},stock_daily_snapshot:{findMany:counted(()=>[])}};
 const result=await statusBatch({$transaction:async(f:any)=>f(tx)} as never,actor,scopes);assert.equal(result.receipts.length,size);assert.ok(result.receipts.every(r=>r.owned));assert.equal(queries,5);
 for (const receipt of result.receipts) { assert.equal(receipt.send,'UNKNOWN'); assert.equal(receipt.reason,'DELIVERY_REVIEW_REQUIRED'); assert.equal(receipt.locked,true); assert.equal(receipt.actions.send,false); assert.equal(receipt.observedHttp,receipt.id===1?400:null); }
 console.log(`OFFLINE_OBSERVED_HTTP_QUERY_COUNT tuples=${size} queries=${queries}`);
});

test('ordinary incoming rows stop at control ownership and company lookup', async () => {
  const { scope } = owned();
  let reads = 0;
  const tx = {
    $queryRaw: async () => { reads++; return []; },
    companies: { findUnique: async () => { reads++; return { status: 'ACTIVE', deleted_at: null }; } },
  };
  const result = await statusBatch({ $transaction: async (fn: any) => fn(tx) } as never, actor, [scope]);
  assert.deepEqual(result.receipts, [{ ...scope, owned: false }]);
  assert.equal(reads, 2);
});

for (const copies of [1, 30]) test(`Send candidates retain one live history batch on a mixed page repeated ${copies} times`, async t => {
  for (const [key, value] of Object.entries({
    CG_IN_SEND_ENABLED_COMPANIES: '1370', INSW_1370_USE_TEST_MODE: 'true',
    INSW_1370_API_KEY: 'offline', INSW_1370_UNIQUE_KEY_TEST: 'offline',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const { o, scope } = owned();
  const conflictScope = { ...scope, id: 2, reference: 'FI-1370-261202-002' };
  const ordinary = { ...scope, id: 3, reference: 'ordinary' };
  const local = [scope, conflictScope];
  let scans = 0;
  const tx = {
    $queryRaw: async (q: Prisma.Sql) => {
      if (q.sql.includes('SELECT c.*')) return local.map(s => ({ ...o.control, incoming_good_id: s.id, wms_id: s.reference, stock_state: 'COMPLETE' }));
      if (q.sql.includes('stock_daily_snapshot')) return [];
      scans++;
      assert.equal(q.values.includes(JSON.stringify(local)), true);
      assert.match(q.sql, /q_candidates AS MATERIALIZED/);
      assert.match(q.sql, /FROM q_candidates q/);
      assert.match(q.sql, /t_candidates AS MATERIALIZED/);
      assert.match(q.sql, /patterns AS MATERIALIZED/);
      assert.match(q.sql, /w\.wms_id COLLATE "C" ILIKE ANY\(patterns\.refs\)/);
      assert.match(q.sql, /t\.wms_id COLLATE "C" ILIKE ANY\(patterns\.refs\)/);
      assert.match(q.sql, /t_candidates AS MATERIALIZED \(\s*SELECT t\.company_code, t\.transaction_id/);
      assert.match(q.sql, /FROM t_candidates t CROSS JOIN LATERAL/);
      assert.match(q.sql, /q\.wms_reference IS NULL/);
      assert.match(q.sql, /q\.company_code = \? AND q\.operation = 'INCOMING'/);
      assert.match(q.sql, /t\.company_code = \?/);
      assert.ok(q.values.includes(statusHistoryDocumentPath(local.map(s => s.reference))));
      return local.map(s => ({ id: s.id, date: s.date, conflict: s.id === 2 }));
    },
    incoming_goods: { findMany: async () => local.map(s => ({ ...o.header, id: s.id, wms_id: s.reference })) },
    incoming_good_items: { findMany: async () => local.map(s => ({ ...o.items[0], incoming_good_id: s.id })) },
    companies: { findUnique: async () => ({ status: 'ACTIVE', deleted_at: null, company_type: 'SEZ' }), findMany: async () => [{ code: 1380 }] },
    item_types: { findMany: async () => [{ item_type_code: 'HIBE-M' }] },
    insw_uom_mapping: { findMany: async () => [{ wms_uom: 'PCS' }] },
  };
  const { receipts } = await statusBatch({ $transaction: async (fn: any, options: any) => {
    assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.RepeatableRead);
    return fn(tx);
  } } as never, actor, Array.from({ length: copies }, () => [...local, ordinary]).flat());
  assert.equal(scans, 1);
  assert.equal(receipts.length, 3);
  assert.ok(receipts[0].owned && receipts[0].actions.send);
  assert.ok(receipts[1].owned && !receipts[1].actions.send && receipts[1].reason === 'WMS_HISTORY_RECONCILIATION_REQUIRED');
  assert.equal(receipts[2].owned, false);
});

test('decoded history screen retains exact ASCII-folded matches including legacy literals and malformed evidence', () => {
  // Offline regex/equivalence model, not execution of PostgreSQL JSONPath.
  const references = ['FI-1370-261202-001', 'legacy.*+?^${}()|[]\\"/%_', 'éİſ', '123', 'true'];
  const path = statusHistoryDocumentPath(references);
  assert.match(path, /@\.type\(\) != "string"/);
  const regex = new RegExp(JSON.parse(path.slice(path.indexOf('like_regex ') + 11, -1)));
  const selected = (v: unknown) => typeof v !== 'string' || regex.test(v);
  const text = (v: unknown) => v === null ? null : typeof v === 'string' ? v : JSON.stringify(v);
  const matches = (v: unknown, reference: string) => text(v) !== null && foldedReference(text(v)!) === foldedReference(reference);
  const history: unknown[] = [null, 123, true, {}, ['FI-1370-261202-001'], 'unrelated', 'FI-1380-261202-001', 'FI-1370-261203-001', 'FI-1370-261202-001-extra'];
  for (const ref of references) {
    history.push(ref, ref.replace(/[A-Z]/g, c => c.toLowerCase()));
    for (const space of JS_TRIM) history.push(space + ref + space);
  }
  for (const reference of references) {
    assert.deepEqual(history.filter(v => selected(v) && matches(v, reference)), history.filter(v => matches(v, reference)));
  }
  assert.equal(selected('unrelated'), false);
  assert.equal(selected('FI-1380-261202-001'), false);
  assert.equal(selected('FI-1370-261203-001'), false);
  assert.equal(selected('FI-1370-261202-001-extra'), true); // Final equality rejects substring collisions.
  assert.equal(matches('FI-1370-261202-001-extra', references[0]), false);
  assert.equal(selected('LEGACY-anything'), false); // Regex punctuation is literal.
  assert.equal(statusHistoryDocumentPath([references[0], references[0]]), statusHistoryDocumentPath([references[0]]));
});

// Transaction doubles verify dispatch/rollback behavior, not PostgreSQL concurrency.
test('manual omitted FI allocates inside transaction and returns the actual persisted reference', async () => {
  const h = createDB(); const { wms_id: _reference, ...input } = raw();
  const scopes = await saveManualReceipt(h.db, actor, input);
  assert.equal(scopes[0].reference, 'FI-1370-261202-005');
  assert.equal(h.state.headers[0].wms_id, scopes[0].reference);
  assert.equal(h.state.items.length, 1); assert.equal(h.state.controls, 1);
  assert.equal(h.queries(), 9); // Allocation replaces the exact-reference history scan.
});
test('Save without Preview still rejects orphan delivery history before writing', async () => {
  const h = createDB();
  const query = h.tx.$queryRaw;
  h.tx.$queryRaw = async (sql: any) => {
    if (sql.sql?.includes('SELECT EXISTS(SELECT 1 FROM history')) throw new Error('redundant FI history scan');
    if (Array.isArray(sql) && sql.join('').includes('AS conflict')) return [{ conflict: true }];
    return query(sql);
  };
  const { wms_id: _reference, ...input } = raw();
  await assert.rejects(saveManualReceipt(h.db, actor, input), /ORPHAN_HISTORY_REVIEW_REQUIRED/);
  assert.deepEqual(h.state, { headers: [], items: [], controls: 0 });
});
test('manual explicit preview stays exact; invalid supplied FI never allocates; Excel still requires FI', async () => {
  const h = createDB(); const scopes = await saveManualReceipt(h.db, actor, raw());
  assert.equal(scopes[0].reference, raw().wms_id); assert.equal(h.queries(), 9);
  for (const wms_id of ['', ' ', null, undefined, 'fi-1370-261202-001', 'FI-1370-261201-001']) {
    const invalid = createDB(); await assert.rejects(saveManualReceipt(invalid.db, actor, { ...raw(), wms_id })); assert.equal(invalid.queries(), 0);
  }
  const { wms_id: _reference, ...input } = raw();
  await assert.rejects(saveReceipts(createDB().db, actor, [input]), /INVALID_RECEIPT/);
});
test('stale reviewed FI conflicts without replacement or partial writes', async () => {
  const h = createDB(); h.tx.$queryRaw = async () => [{ conflict: true }] as never;
  await assert.rejects(saveManualReceipt(h.db, actor, raw()), /REFERENCE_HISTORY_CONFLICT/);
  assert.deepEqual(h.state, { headers: [], items: [], controls: 0 });
});
test('automatic unique collision rolls back all rows, including raw SQL control collisions', async () => {
  for (const failure of [{ code: 'P2002' }, { code: 'P2010', meta: { code: '23505' } }]) {
    const h = createDB(); h.tx.$executeRaw = async () => { throw Object.assign(Error('synthetic unique'), failure); };
    const { wms_id: _reference, ...input } = raw();
    await assert.rejects(saveManualReceipt(h.db, actor, input), /REFERENCE_CONFLICT/);
    assert.deepEqual(h.state, { headers: [], items: [], controls: 0 });
  }
});
test('overlapping automatic allocations allow one commit and one controlled unique conflict in a transaction double', async () => {
  const committed = new Map<string, unknown>(); let arrivals = 0; let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const db = { $transaction: async (fn: any) => {
    const h = createDB(); const result = await fn(h.tx);
    if (++arrivals === 2) release(); await barrier;
    const reference = h.state.headers[0].wms_id;
    if (committed.has(reference)) throw Object.assign(Error('unique collision'), { code: 'P2002' });
    committed.set(reference, h.state); return result;
  } } as never;
  const { wms_id: _reference, ...input } = raw();
  const results = await Promise.allSettled([saveManualReceipt(db, actor, input), saveManualReceipt(db, actor, input)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason.message, /REFERENCE_CONFLICT/);
  assert.equal(committed.size, 1);
  assert.equal((Array.from(committed.values())[0] as any).items.length, 1);
});
test('manual uncertain commit is never retried or classified as a unique collision', async () => {
  let attempts = 0; const h = createDB();
  const db = { $transaction: async (fn: any) => { attempts++; await fn(h.tx); throw Object.assign(Error('lost commit acknowledgement'), { code: 'P2028' }); } } as never;
  const { wms_id: _reference, ...input } = raw();
  await assert.rejects(saveManualReceipt(db, actor, input), /lost commit acknowledgement/);
  assert.equal(attempts, 1);
});

test('batched resend master checks isolate invalid receipts with the same four lookups', async () => {
  for (const count of [2, 50]) {
    const h = createDB(); const receipts = Array.from({length:count}, () => validateReceipt(raw(),1370));
    receipts[1].owner=9999; const invalid=new Set<number>();
    await validateMasters(h.tx as never,1370,receipts,invalid);
    assert.deepEqual([...invalid],[1]); assert.equal(h.queries(),4);
  }
  const h=createDB(); const bad=validateReceipt(raw(),1370);bad.items[0].uom='MISSING';
  const invalid=new Set<number>();await validateMasters(h.tx as never,1370,[validateReceipt(raw(),1370),bad],invalid);
  assert.deepEqual([...invalid],[1]);
  await assert.rejects(validateMasters(h.tx as never,1370,[bad]),/INACTIVE_TYPE_OR_UOM/);
});

test('manual Save attempts stock only after commit and preserves committed response on stock failure', async () => {
  const { o, scope } = owned();
  const events: string[] = [];
  let saveFails = false;
  let calculationFails = false;
  const tx = {
    $queryRaw: async (query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
      const sql = 'sql' in query ? query.sql : query.join('');
      if (sql.includes('FROM capital_goods_incoming_controls')) {
        assert.deepEqual((query as Prisma.Sql).values, [scope.company, scope.id, scope.date]);
        return [o.control];
      }
      if (sql.includes('upsert_item_stock_snapshot')) {
        events.push('calculate');
        assert.equal(values.at(-1), scope.date);
        if (calculationFails) throw Error('offline calculation failure');
      }
      return [];
    },
    $executeRaw: async () => {
      o.control.stock_state = 'COMPLETE';
      o.control.remaining_keys = [];
      return 1;
    },
    incoming_goods: { findMany: async () => [o.header] },
    incoming_good_items: { findMany: async () => o.items },
  };
  const db = {
    $transaction: async (work: (db: typeof tx) => unknown) => {
      assert.equal(events[0], 'commit');
      return work(tx);
    },
    $executeRaw: async () => { o.control.stock_state = 'FAILED'; },
    capital_goods_incoming_controls: { findFirst: async ({ where }: any) => {
      assert.equal(where.version, 1);
      assert.equal(where.incoming_date.toISOString().slice(0, 10), scope.date);
      return o.control;
    } },
  };
  const imports: Record<string, unknown> = {
    '@/lib/prisma': { prisma: db },
    '@/lib/capital-goods-incoming/auth': {
      authorize: async (_request: Request, action: string) => { assert.equal(action, 'create'); return { ...actor, grants: { ...actor.grants, canEdit: false } }; },
      errorResponse: () => Response.json({ success: false }, { status: 409 }),
    },
    '@/lib/capital-goods-incoming/lifecycle': { saveManualReceipt: async () => {
      if (saveFails) throw Error('offline Save conflict');
      events.push('commit');
      return [scope];
    } },
    '@/lib/capital-goods-incoming/stock': { processSavedStock, stockContinuationDeadline },
  };
  const route = { POST: (_request: Request): Promise<Response> => { throw Error('Route did not load'); } };
  vm.runInNewContext(ts.transpileModule(readFileSync('app/api/customs/capital-goods-incoming/route.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports: route, Response, require: (id: string) => { assert.ok(id in imports, id); return imports[id]; } });
  const save = () => route.POST(new Request('https://offline.invalid', { method: 'POST', body: '{}' }));
  const remaining = o.control.remaining_keys;
  let response = await save();
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).receipts[0], { ...scope, version: 1, stock: { state: 'COMPLETE', remaining: 0 } });
  assert.deepEqual(events, ['commit', 'calculate']);
  assert.deepEqual(await processSavedStock(db as never, scope, 1), { state: 'COMPLETE', remaining: 0 });
  assert.deepEqual(events, ['commit', 'calculate']);

  events.length = 0;
  o.control.remaining_keys = remaining;
  o.control.stock_state = 'PENDING';
  calculationFails = true;
  response = await save();
  assert.equal(response.status, 201);
  const failed = (await response.json()).receipts[0].stock;
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.remaining, 1);
  assert.match(failed.diagnostic, /^[a-f0-9-]{36}$/);
  assert.deepEqual(events, ['commit', 'calculate']);

  events.length = 0;
  saveFails = true;
  assert.equal((await save()).status, 409);
  assert.deepEqual(events, []);
});

test('201 supported keys finish in three transactions; a failed later batch preserves the earlier checkpoint', async () => {
  const original = owned();
  const v = validateReceipt(raw(201), 1370);
  const { o, scope } = original;
  o.items = v.items.map((item, index) => ({
    ...o.items[0], ...item, id: index + 1, qty: new Prisma.Decimal(item.qty), amount: new Prisma.Decimal(item.amount),
  })) as typeof o.items;
  const keys = stockKeys(scope.company, v, 1);
  const batches: string[][] = [];
  let failSecond = false;
  let failIndex = 0;
  const tx = {
    $queryRaw: async (query: Prisma.Sql | TemplateStringsArray, ...args: unknown[]) => {
      const sql = 'sql' in query ? query.sql : query.join('');
      if (sql.includes('FROM capital_goods_incoming_controls')) return [o.control];
      if (sql.includes('upsert_item_stock_snapshot')) {
        if (failSecond && batches.length === failIndex) throw Error('offline batch failure');
        batches.at(-1)!.push(String(args[2]));
      }
      return [];
    },
    $executeRaw: async (_query: TemplateStringsArray, rawKeys: string, state: typeof o.control.stock_state) => {
      o.control.remaining_keys = JSON.parse(rawKeys);
      o.control.stock_state = state;
      return 1;
    },
    incoming_goods: { findMany: async () => [o.header] },
    incoming_good_items: { findMany: async () => o.items },
  };
  const db = {
    $transaction: async (work: (tx: any) => unknown) => { batches.push([]); return work(tx); },
    $executeRaw: async () => { o.control.stock_state = 'FAILED'; },
    capital_goods_incoming_controls: { findFirst: async () => o.control },
  } as never;
  const createOnly = { ...actor, grants: { ...actor.grants, canEdit: false } };
  const mocks: Record<string, unknown> = {
    '@/lib/prisma': { prisma: db },
    '@/lib/capital-goods-incoming/auth': {
      authorize: async (_request: Request, action: string) => { assert.equal(action, 'create'); return createOnly; },
      errorResponse: (error: unknown) => { throw error; },
    },
    '@/lib/capital-goods-incoming/lifecycle': { saveManualReceipt: async (_client: unknown, user: Actor) => {
      assert.equal(user.grants.canEdit, false);
      o.control.remaining_keys = keys;
      return [scope];
    } },
    '@/lib/capital-goods-incoming/stock': { processSavedStock, stockContinuationDeadline },
  };
  const route = { POST: (_request: Request): Promise<Response> => { throw Error('Route did not load'); } };
  vm.runInNewContext(ts.transpileModule(readFileSync('app/api/customs/capital-goods-incoming/route.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, { exports: route, Response, require: (id: string) => mocks[id] });
  const response = await route.POST(new Request('https://offline.invalid', { method: 'POST', body: '{}' }));
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).receipts, [{ ...scope, version: 1, stock: { state: 'COMPLETE', remaining: 0 } }]);
  assert.deepEqual(batches.map(b => b.length), [100, 100, 1]);
  assert.equal(new Set(batches.flat()).size, 201);

  o.control.remaining_keys = keys;
  o.control.stock_state = 'PENDING';
  failSecond = true;
  failIndex = 5;
  const failed = await processSavedStock(db, scope, 1);
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.remaining, 101);
  assert.equal(batches.length, 5);
  await assert.rejects(recoverStock(db, scope, 1, 101), /STOCK_PROGRESS_CHANGED/);
  assert.equal(o.control.remaining_keys.length, 101);
  failSecond = false;
  assert.deepEqual(await recoverStock(db, scope, 1), { state: 'PENDING', remaining: 1 });
  await assert.rejects(recoverStock(db, scope, 1, 101), /STOCK_PROGRESS_CHANGED/);
  assert.deepEqual(await recoverStock(db, scope, 1, 1), { state: 'COMPLETE', remaining: 0 });
  assert.equal(new Set([batches[3], ...batches.slice(6)].flat()).size, 201);
});
