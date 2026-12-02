import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performSingleAttempt, boundedOutcome, sha256, type Frozen, type Outcome } from '../lib/capital-goods-incoming/send';
const payload = { data: [{ dokumenKegiatan: [{ nomorDokKegiatan: 'FI-1370-261202-001' }] }] };
function harness(failure = '', response = new Response(JSON.stringify({ status: true }), { status: 200 })) {
  let state = 'NONE'; let requests = 0; let repair = 0; const body = JSON.stringify(payload);
  const frozen: Frozen = { body, hash: sha256(body), claim: 'uuid', tracking: '1', sourceHash: 'source', mappingHash: 'mapping', destination: 'TEST' };
  const steps = {
    claim: async () => { if (state !== 'NONE') return false; state = 'CLAIMED'; if (failure === 'claim') throw Error('unknown commit'); return true; },
    freeze: async () => { state = 'FROZEN'; if (failure === 'freeze') throw Error('unknown freeze'); return { ...frozen, hash: failure === 'hash' ? 'bad' : frozen.hash }; },
    arm: async () => { state = 'ARMED'; if (failure === 'arm') throw Error('unknown arm'); },
    request: async (bytes: string) => { requests++; assert.equal(bytes, body); if (failure === 'transport') throw Error('timeout'); return response; },
    outcome: async (_f: Frozen, o: Outcome) => { if (failure === 'outcome') throw Error('lost outcome'); state = o.state; },
    preparationFailed: async () => { if (state !== 'ARMED') state = 'PREP_FAILED'; },
    repairSuccess: async () => { repair++; },
  };
  return { steps, count: () => requests, state: () => state, repairs: () => repair };
}
test('double concurrent Send and later repeats invoke exactly once with frozen bytes', async () => {
  const h = harness(); const results = await Promise.all([performSingleAttempt(h.steps), performSingleAttempt(h.steps)]);
  assert.equal(h.count(), 1); assert.equal(h.state(), 'SUCCESS'); assert.ok(results.some(r => r.state === 'SUCCESS'));
  await performSingleAttempt(h.steps); assert.equal(h.count(), 1);
});
for (const phase of ['claim','freeze','hash','arm']) test(`${phase} failure/ambiguous commit never invokes transport or resumes claim`, async () => {
  const h = harness(phase); assert.equal((await performSingleAttempt(h.steps)).state, 'UNKNOWN'); assert.equal(h.count(), 0);
  await performSingleAttempt(h.steps); assert.equal(h.count(), 0); if (phase === 'arm') assert.equal(h.state(), 'ARMED');
});
test('lost success bookkeeping attempts evidence-only repair, never repeats HTTP', async () => {
  const h = harness('outcome'); assert.equal((await performSingleAttempt(h.steps)).state, 'UNKNOWN');
  assert.equal(h.repairs(), 1); assert.equal(h.state(), 'ARMED'); await performSingleAttempt(h.steps); assert.equal(h.count(), 1);
});
test('transport failure is UNKNOWN and never retryable', async () => { const h = harness('transport'); assert.equal((await performSingleAttempt(h.steps)).state, 'UNKNOWN'); await performSingleAttempt(h.steps); assert.equal(h.count(), 1); });
const cases: [number, unknown, string][] = [[200,{ status:true },'SUCCESS'],[400,{status:false,code:'02',message:'data barang MACHINE-1 tidak ada'},'REJECTED'],[401,{status:false},'REJECTED'],[429,{message:'API rate limit exceeded'},'REJECTED'],[400,{status:false,code:'02',message:'Atas nomor dokumen kegiatan FI-1370-261202-001 sudah pernah dikirim.'},'UNKNOWN'],[500,{status:true},'UNKNOWN'],[200,{status:true,code:'02'},'UNKNOWN'],[200,{status:true,success:false},'UNKNOWN'],[200,{status:true,errors:['error']},'UNKNOWN'],[200,{},'UNKNOWN']];
for (const [http, body, expected] of cases) test(`reviewed classifier ${http}/${JSON.stringify(body)} => ${expected}`, async () => {
  const outcome = await boundedOutcome(new Response(JSON.stringify(body), { status: http }), payload, new AbortController().signal);
  assert.equal(outcome.state, expected); assert.equal(JSON.stringify(outcome).includes('message'), false);
});
test('streamed overflow cancels and bounds persisted evidence', async () => {
  let cancelled = false; const stream = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(33000)); }, cancel() { cancelled = true; } });
  const outcome = await boundedOutcome(new Response(stream), payload, new AbortController().signal);
  assert.equal(outcome.code, 'RESPONSE_LIMIT'); assert.equal(cancelled, true); assert.ok(JSON.stringify(outcome).length < 250);
});
test('cancelled response cannot claim delivery success', async () => {
  const controller = new AbortController(); controller.abort();
  const r = await boundedOutcome(new Response(new ReadableStream({ start() {} })), payload, controller.signal);
  assert.equal(r.state, 'UNKNOWN');
});

test('production Send persists one exact frozen request, local provenance and claim across repeated commands', async () => {
  const { sendReceipt } = await import('../lib/capital-goods-incoming/send');
  const { INSWIntegrationService } = await import('../lib/services/insw-integration.service');
  const { Prisma } = await import('@prisma/client');
  process.env.CG_IN_CUTOVER_VERIFIED='guards-drained-history-acl-uat';process.env.CG_IN_ENABLED_COMPANIES='1370';process.env.CG_IN_SEND_ENABLED_COMPANIES='1370';
  process.env.INSW_1370_USE_TEST_MODE='true';process.env.INSW_1370_API_KEY='offline-only-synthetic';process.env.INSW_1370_UNIQUE_KEY_TEST='offline-only-synthetic';
  const scope={company:1370,id:7,date:'2026-12-02',reference:'FI-1370-261202-001'};const actor={company:1370,user:'offline',grants:{canView:true,canCreate:true,canEdit:true}};
  const control:any={company_code:1370,incoming_good_id:7,incoming_date:new Date(scope.date),wms_id:scope.reference,version:1,stock_version:1,stock_state:'COMPLETE',remaining_keys:[],send_state:'NONE',lock_kind:null,claim_id:null,tracking_log_id:null};
  const header:any={id:7,company_code:1370,wms_id:scope.reference,incoming_date:new Date(scope.date),owner:1380,customs_document_type:null,ppkek_number:'N',customs_registration_date:null,is_non_facility:true,incoming_evidence_number:'EV',invoice_number:null,invoice_date:null,shipper_name:'Supplier'};
  const items:any[]=[{id:1,incoming_good_id:7,incoming_good_company:1370,incoming_good_date:new Date(scope.date),item_type:'HIBE-M',item_code:'MACHINE',item_name:'Machine',hs_code:null,uom:'PCS',qty:new Prisma.Decimal('1.125'),currency:'IDR',amount:new Prisma.Decimal('123.4567')}];
  let log:any;let posts=0;let posted='';let originalClaim='';
  const tx:any={
    $queryRaw:async(q:any)=>{const sql=Array.isArray(q)?q.join(''):q.sql;return sql.includes('SELECT * FROM capital_goods_incoming_controls')?[control]:sql.includes('AS conflict')?[{conflict:false}]:[];},
    $queryRawUnsafe:async()=>[{id:7,wms_id:scope.reference,company_code:1370,company_name:'Receiving',customs_document_type:null,cust_doc_registration_no:'N',reg_date:null,is_non_facility:true,doc_number:'EV',doc_date:new Date(scope.date),shipper_name:'Supplier',type_code:'HIBE-M',item_code:'MACHINE',item_name:'Machine',unit:'PCS',quantity:items[0].qty,value_amount:items[0].amount}],
    $executeRaw:async(q:any,...v:any[])=>{const sql=q.join('');
      if(sql.includes("SET send_state = 'CLAIMED'")){control.send_state='CLAIMED';control.claim_id=v[0];originalClaim=v[0];control.tracking_log_id=v[1];control.lock_kind='SEZ';control.locked_version=1;}
      else if(sql.includes("SET send_state = 'FROZEN'"))control.send_state='FROZEN';
      else if(sql.includes("SET send_state = 'ARMED'")){control.send_state='ARMED';control.armed_at=new Date();}
      else if(sql.includes('SET send_state = ')){control.send_state=v[0];}
      return 1;},
    incoming_goods:{findMany:async()=>[header]},incoming_good_items:{findMany:async()=>items},
    companies:{findUnique:async()=>({status:'ACTIVE',deleted_at:null,company_type:'SEZ'}),findMany:async()=>[{code:1370},{code:1380}]},
    item_types:{findMany:async()=>[{item_type_code:'HIBE-M'}]},stock_daily_snapshot:{findMany:async()=>[]},
    insw_uom_mapping:{findMany:async()=>[{wms_uom:'PCS',insw_uom:'PCE',is_active:true}]},
    insw_tracking_log:{create:async({data}:any)=>{assert.equal(log,undefined);log={id:BigInt(9),...data};return log;},findUniqueOrThrow:async()=>log,
      updateMany:async({where,data}:any)=>{if(log.insw_status!==where.insw_status)return{count:0};Object.assign(log,data);return{count:1};},update:async({data}:any)=>{Object.assign(log,data);return log;}},
  };
  let tail=Promise.resolve();const db:any={$transaction:(fn:any)=>{const run=tail.then(()=>fn(tx));tail=run.catch(()=>undefined);return run;},insw_tracking_log:tx.insw_tracking_log};
  const prior=INSWIntegrationService.prototype.requestFrozenTransaction;
  INSWIntegrationService.prototype.requestFrozenTransaction=async function(body:string){posts++;posted=body;assert.equal(control.send_state,'ARMED');assert.equal(log.insw_status,'ARMED');return new Response('{"status":true}');};
  try{
    const result=await sendReceipt(db,actor,scope,1);assert.equal(result.state,'SUCCESS', JSON.stringify({ result, controlState: control.send_state, logState: log?.insw_status, posts }));assert.equal(posts,1);
    assert.equal(log.insw_request_payload,posted);assert.equal(log.metadata.payloadHash,sha256(posted));assert.equal(log.metadata.provenance,'LOCAL_CAPITAL_GOODS_IN_V2');
    assert.equal(log.metadata.claim,originalClaim);assert.equal(log.metadata.date,scope.date);assert.equal(log.transaction_type,'capital_goods_in');assert.equal(log.queue_attempt_id,null);assert.equal(log.retry_count,0);assert.equal(log.metadata.destination,'TEST');
    assert.equal(JSON.stringify(log.metadata).includes('offline-only-synthetic'),false);assert.equal(log.insw_response.state,'SUCCESS');
    await sendReceipt(db,actor,scope,1);assert.equal(posts,1);assert.equal(control.claim_id,originalClaim);
  }finally{INSWIntegrationService.prototype.requestFrozenTransaction=prior;}
});
