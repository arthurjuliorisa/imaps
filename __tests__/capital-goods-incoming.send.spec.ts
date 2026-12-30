import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { NextResponse } from 'next/server';
import { ReceiptError, scopeFrom, expectedVersion } from '../lib/capital-goods-incoming/contracts';
import * as coordination from '../lib/insw-queue/wms-coordination';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capitalGoodsResendEvidence, sendReceipt, performSingleAttempt, boundedOutcome, sha256, type Frozen, type Outcome } from '../lib/capital-goods-incoming/send';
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
    repairSuccess: async (_f: Frozen, _o: Outcome) => { repair++; },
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
  assert.equal(outcome.state, expected); assert.deepEqual(outcome.response, body); assert.equal(outcome.evidence.state, 'COMPLETE');
});
test('streamed overflow cancels and bounds persisted evidence', async () => {
  let cancelled = false; const stream = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(33000)); }, cancel() { cancelled = true; } });
  const outcome = await boundedOutcome(new Response(stream), payload, new AbortController().signal);
  assert.equal(outcome.code, 'RESPONSE_LIMIT'); assert.equal(cancelled, true); assert.ok(JSON.stringify(outcome).length < 350);
  assert.equal(outcome.response, null); assert.equal(outcome.evidence.state, 'TOO_LARGE');
});
test('cancelled response cannot claim delivery success', async () => {
  const controller = new AbortController(); controller.abort();
  const r = await boundedOutcome(new Response(new ReadableStream({ start() {} })), payload, controller.signal);
  assert.equal(r.state, 'UNKNOWN');
  assert.equal(r.response, null); assert.equal(r.evidence.state, 'INCOMPLETE');
});

for (const raw of ['{"status":false,"message":', '<html>Bad Request</html>', 'API rate limit exceeded']) {
  test(`non-JSON provider content is retained truthfully: ${raw}`, async () => {
    const outcome = await boundedOutcome(new Response(raw, { status: 400 }), payload, new AbortController().signal);
    assert.deepEqual(outcome.response, { rawResponse: raw }); assert.equal(outcome.evidence.format, 'TEXT');
    assert.equal(outcome.evidence.state, 'COMPLETE'); assert.equal(outcome.state, 'UNKNOWN');
  });
}
test('empty and JSON null evidence are distinct, neither fabricates a provider message', async () => {
  const empty = await boundedOutcome(new Response(null, { status: 400 }), payload, new AbortController().signal);
  const jsonNull = await boundedOutcome(Response.json(null, { status: 400 }), payload, new AbortController().signal);
  assert.equal(empty.evidence.state, 'EMPTY'); assert.equal(empty.response, null);
  assert.equal(jsonNull.evidence.state, 'COMPLETE'); assert.equal(jsonNull.evidence.format, 'JSON'); assert.equal(jsonNull.response, null);
});
test('broken response stream retains no fabricated complete response', async () => {
  let pulls = 0;
  const stream = new ReadableStream({ pull(c) { if (pulls++ === 0) c.enqueue(new TextEncoder().encode('{"status":')); else c.error(Error('truncated')); } });
  const outcome = await boundedOutcome(new Response(stream), payload, new AbortController().signal);
  assert.equal(outcome.code, 'RESPONSE_READ_FAILED'); assert.equal(outcome.evidence.state, 'INCOMPLETE'); assert.equal(outcome.response, null);
});
test('exact response limit is retained, overflow is never parsed or persisted as complete', async () => {
  const raw = JSON.stringify({ status: true, padding: 'x'.repeat(65508) });
  assert.equal(Buffer.byteLength(raw), 65536);
  const complete = await boundedOutcome(new Response(raw), payload, new AbortController().signal);
  assert.equal(complete.state, 'SUCCESS'); assert.equal(complete.evidence.state, 'COMPLETE'); assert.deepEqual(complete.response, JSON.parse(raw));
  const overflow = await boundedOutcome(new Response(raw + ' '), payload, new AbortController().signal);
  assert.equal(overflow.code, 'RESPONSE_LIMIT'); assert.equal(overflow.response, null);
});
test('transport unavailability persists diagnostic evidence once without an invented provider response', async () => {
  const h = harness('transport'); let outcome: Outcome | undefined;
  const save = h.steps.outcome; h.steps.outcome = async (f, o) => { outcome = o; await save(f, o); };
  await performSingleAttempt(h.steps); await performSingleAttempt(h.steps);
  assert.equal(h.count(), 1); assert.equal(outcome?.response, null); assert.equal(outcome?.evidence.state, 'UNAVAILABLE');
});
test('raw transaction transport seam sends exact UTF-8 frozen bytes with unchanged hash', async () => {
  const { INSWIntegrationService } = await import('../lib/services/insw-integration.service');
  const service = new INSWIntegrationService('synthetic-only', 'synthetic-only', true);
  const body = ' { "data": [{"namaEntitas":"Mesin ü <text>"}] }\n'; const hash = sha256(body); let calls = 0;
  await service.requestFrozenTransaction(body, new AbortController().signal, async (_endpoint, init) => {
    calls++; assert.deepEqual(Buffer.from(init.body as string), Buffer.from(body)); assert.equal(sha256(init.body as string), hash);
    assert.equal(init.method, 'POST'); assert.equal((init.headers as Record<string, string>)['Content-Type'], 'application/json');
    return Response.json({ status: true });
  });
  assert.equal(calls, 1); assert.equal(sha256(body), hash);
});

const providerCases: { http: number; response: { status: boolean; code: string; message: string; data?: object; httpStatus?: number; httpStatusText?: string }; state: string; code: string; bookkeepingFailure?: boolean; conflict?: boolean }[] = [
  { http: 200, response: { status: true, code: '01', message: 'Data berhasil dikirim', data: { id: 'synthetic-response' } }, state: 'SUCCESS', code: 'REMOTE_SUCCESS' },
  { http: 400, response: { status: false, code: '02', message: 'data barang MACHINE tidak ada' }, state: 'REJECTED', code: 'MISSING_ITEM_VALIDATION' },
  { http: 400, response: { status: false, code: '02', message: 'Data belum diproses.' }, state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02' },
  { http: 400, response: { status: false, code: '02', message: 'Data belum diproses.' }, state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02', bookkeepingFailure: true },
  { http: 200, response: { status: true, code: '01', message: 'Data berhasil dikirim' }, state: 'SUCCESS', code: 'REMOTE_SUCCESS', bookkeepingFailure: true },
  { http: 400, response: { status: false, code: '02', message: 'Data belum diproses.', httpStatus: 999, httpStatusText: 'provider value', data: { retained: true } }, state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02', conflict: true },
  { http: 400, response: { status: false, code: '02', message: 'Validasi dokumen kegiatan gagal' }, state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02' },
];
for (const provider of providerCases) test(`production Send atomically retains ${provider.state}/${provider.code} with exact frozen bytes and no repeat (bookkeepingFailure=${!!provider.bookkeepingFailure})`, async () => {
  const { sendReceipt } = await import('../lib/capital-goods-incoming/send');
  const { INSWIntegrationService } = await import('../lib/services/insw-integration.service');
  const { Prisma } = await import('@prisma/client');
  process.env.CG_IN_CUTOVER_VERIFIED='guards-drained-history-acl-uat';process.env.CG_IN_ENABLED_COMPANIES='1370';process.env.CG_IN_SEND_ENABLED_COMPANIES='1370';
  process.env.INSW_1370_USE_TEST_MODE='true';process.env.INSW_1370_API_KEY='offline-only-synthetic';process.env.INSW_1370_UNIQUE_KEY_TEST='offline-only-synthetic';
  const scope={company:1370,id:7,date:'2026-12-02',reference:'FI-1370-261202-001'};const actor={company:1370,user:'offline',grants:{canView:true,canCreate:true,canEdit:true,canDelete:true,canSend:true}};
  const control:any={company_code:1370,incoming_good_id:7,incoming_date:new Date(scope.date),wms_id:scope.reference,version:1,stock_version:1,stock_state:'COMPLETE',remaining_keys:[],send_state:'NONE',lock_kind:null,claim_id:null,tracking_log_id:null};
  const header:any={id:7,company_code:1370,wms_id:scope.reference,incoming_date:new Date(scope.date),owner:1380,customs_document_type:null,ppkek_number:'N',customs_registration_date:null,is_non_facility:true,incoming_evidence_number:'EV',invoice_number:null,invoice_date:null,shipper_name:'Supplier'};
  const items:any[]=[{id:1,incoming_good_id:7,incoming_good_company:1370,incoming_good_date:new Date(scope.date),item_type:'HIBE-M',item_code:'MACHINE',item_name:'Machine',hs_code:null,uom:'PCS',qty:new Prisma.Decimal('1.125'),currency:'IDR',amount:new Prisma.Decimal('123.4567')}];
  let conflictingHistory=false;const history:any[]=[];let log:any;let posts=0;let posted='';let originalClaim='';let trackingReads=0;let outcomeWrites=0;
  const tx:any={
    $queryRaw:async(q:any)=>{const sql=Array.isArray(q)?q.join(''):q.sql;return sql.includes('SELECT * FROM capital_goods_incoming_controls')?[control]:sql.includes('AS conflict')?[{conflict:false}]:sql.includes('WITH p AS MATERIALIZED')?(conflictingHistory?[]:history.filter(l=>l.id!==control.tracking_log_id || ['UNKNOWN','REJECTED'].includes(control.send_state)).map(l=>({id:l.id}))):[];},
    $queryRawUnsafe:async()=>[{id:7,wms_id:scope.reference,company_code:1370,company_name:'Receiving',customs_document_type:null,cust_doc_registration_no:'N',reg_date:null,is_non_facility:true,doc_number:'EV',doc_date:new Date(scope.date),shipper_name:'Supplier',type_code:'HIBE-M',item_code:'MACHINE',item_name:'Machine',unit:'PCS',quantity:items[0].qty,value_amount:items[0].amount}],
    $executeRaw:async(q:any,...v:any[])=>{const sql=q.join('');
      if(sql.includes("SET send_state = 'CLAIMED'")){control.send_state='CLAIMED';control.claim_id=v[0];originalClaim=v[0];control.tracking_log_id=v[1];control.lock_kind='SEZ';control.locked_version=1;control.armed_at=null;control.outcome_code=null;}
      else if(sql.includes("SET send_state = 'FROZEN'"))control.send_state='FROZEN';
      else if(sql.includes("SET send_state = 'ARMED'")){control.send_state='ARMED';control.armed_at=new Date();}
      else if(sql.includes("SET send_state = 'PREP_FAILED'")){if(['CLAIMED','FROZEN'].includes(control.send_state)&&!control.armed_at)control.send_state='PREP_FAILED';}
      else if(sql.includes('SET send_state = ')){control.send_state=v[0];control.outcome_code=v[1];}
      return 1;},
    capital_goods_incoming_controls:{findMany:async()=>[control]},
    incoming_goods:{findMany:async()=>[header]},incoming_good_items:{findMany:async()=>items},
    companies:{findUnique:async()=>({status:'ACTIVE',deleted_at:null,company_type:'SEZ'}),findMany:async()=>[{code:1370},{code:1380}]},
    item_types:{findMany:async()=>[{item_type_code:'HIBE-M'}]},stock_daily_snapshot:{findMany:async()=>[]},
    insw_uom_mapping:{findMany:async()=>[{wms_uom:'PCS',insw_uom:'PCE',is_active:true}]},
    insw_tracking_log:{create:async({data}:any)=>{log={id:BigInt(9+history.length),...data};history.push(log);return log;},findMany:async({where}:any)=>history.filter(l=>where.id.in.includes(l.id)&&l.company_code===where.company_code),findFirst:async()=>log,findUniqueOrThrow:async()=>{trackingReads++;return log;},
      updateMany:async({where,data}:any)=>{if(log.insw_status!==where.insw_status)return{count:0};if(where.insw_status==='ARMED' && log.id===BigInt(9)){outcomeWrites++;if(provider.bookkeepingFailure && outcomeWrites===1)throw Error('offline bookkeeping failed');assert.deepEqual(provider.conflict ? data.insw_response.data : Object.fromEntries(Object.entries(data.insw_response).filter(([key])=>!['httpStatus','httpStatusText','contentType'].includes(key))),provider.response);assert.equal(data.insw_response.httpStatus,provider.http);assert.equal(data.insw_response.httpStatusText,provider.http===400?'Bad Request':'OK');assert.equal(data.insw_response.contentType,'application/json; charset=utf-8');assert.equal(data.insw_status,provider.state==='SUCCESS'?'SUCCESS':'FAILED');assert.equal(data.metadata.capitalGoodsInOutcome.code,provider.code);assert.equal(data.metadata.capitalGoodsInOutcome.state,provider.state);}Object.assign(log,data);return{count:1};},update:async({data}:any)=>{Object.assign(log,data);return log;}},
  };
  let tail=Promise.resolve();const db:any={...tx,$transaction:(fn:any)=>{const run=tail.then(()=>fn(tx));tail=run.catch(()=>undefined);return run;},insw_tracking_log:tx.insw_tracking_log};
  const prior=INSWIntegrationService.prototype.requestFrozenTransaction;
  INSWIntegrationService.prototype.requestFrozenTransaction=async function(body:string){posts++;posted=body;assert.equal(control.send_state,'ARMED');assert.equal(log.insw_status,'ARMED');return new Response(JSON.stringify(provider.response),{status:provider.http,statusText:provider.http===400?'Bad Request':'OK',headers:{'content-type':'application/json; charset=utf-8'}});};
  try{
    const result=await sendReceipt(db,actor,scope,1);assert.equal(result.state,provider.bookkeepingFailure?'UNKNOWN':provider.state, JSON.stringify({ result, controlState: control.send_state, logState: log?.insw_status, posts }));assert.equal(posts,1);
    assert.equal(log.insw_request_payload,posted);assert.equal(log.metadata.payloadHash,sha256(posted));assert.equal(log.metadata.provenance,'LOCAL_CAPITAL_GOODS_IN_V2');
    assert.equal(log.metadata.claim,originalClaim);assert.equal(log.metadata.date,scope.date);assert.equal(log.transaction_type,'capital_goods_in');assert.equal(log.queue_attempt_id,null);assert.equal(log.retry_count,0);assert.equal(log.metadata.destination,'TEST');
    assert.equal(JSON.stringify(log.metadata).includes('offline-only-synthetic'),false);
    if (!provider.bookkeepingFailure || provider.state === 'SUCCESS') {
      assert.deepEqual(provider.conflict ? log.insw_response.data : Object.fromEntries(Object.entries(log.insw_response).filter(([key])=>!['httpStatus','httpStatusText','contentType'].includes(key))),provider.response);
      assert.equal(log.insw_response.httpStatus,provider.http);assert.equal(log.insw_response.httpStatusText,provider.http===400?'Bad Request':'OK');
      assert.equal(log.insw_response.contentType,'application/json; charset=utf-8');
      assert.equal(log.insw_error,provider.bookkeepingFailure?'CONTROL_BOOKKEEPING_REVIEW_REQUIRED':provider.state==='SUCCESS'?null:provider.response.message);
      assert.equal(log.metadata.capitalGoodsInOutcome.http,provider.http);assert.equal(log.metadata.capitalGoodsInOutcome.state,provider.state);
      assert.equal(log.metadata.capitalGoodsInOutcome.evidence.state,'COMPLETE');assert.equal('response' in log.metadata.capitalGoodsInOutcome,false);
      assert.equal(log.insw_status,provider.state==='SUCCESS'?'SUCCESS':'FAILED');
    } else { assert.equal(log.insw_status,'ARMED');assert.equal(log.insw_response,undefined);assert.equal(log.metadata.capitalGoodsInOutcome,undefined); }
    assert.ok(log.metadata.frozenAt);assert.ok(log.metadata.armedAt);assert.equal(log.metadata.mayInvoke,true);assert.equal(trackingReads,1);
    assert.equal(outcomeWrites,provider.bookkeepingFailure && provider.state==='SUCCESS'?2:1);
    assert.equal(control.send_state,provider.bookkeepingFailure?'ARMED':provider.state);assert.equal(control.lock_kind,'SEZ');
    await sendReceipt(db,actor,scope,1);assert.equal(posts,1);assert.equal(control.claim_id,originalClaim);
    if (provider.code === 'UNRECOGNIZED_CODE_02' && !provider.bookkeepingFailure && !provider.conflict && provider.response.message === 'Data belum diproses.') {
      const { logResendEligibility } = await import('../lib/insw-log-actions');
      const parent = history[0]; const priorEvidence = structuredClone(parent); const priorBody = parent.insw_request_payload;
      assert.equal((await logResendEligibility(db,1370,[parent])).has(String(parent.id)),true);
      // A mixed page must retain the actionable direct failure while excluding
      // success, incomplete evidence and synthetic queue rows from history work.
      const successful = { ...structuredClone(parent), id: BigInt(100), insw_status: 'SUCCESS' };
      const incomplete = { ...structuredClone(parent), id: BigInt(101) };
      incomplete.metadata.capitalGoodsInOutcome.evidence.state = 'UNAVAILABLE';
      const historyQueries: any[] = [];
      const logReads: any[] = [];
      const mixedDb = { ...db,
        insw_tracking_log: { ...db.insw_tracking_log, findMany: async (args: any) => {
          logReads.push(args.where);
          return [parent, successful, incomplete].filter(l => args.where.id.in.includes(l.id) && l.company_code === args.where.company_code);
        } },
        $queryRaw: async (query: any) => {
          if (query.sql.includes('WITH p AS MATERIALIZED')) historyQueries.push(query);
          return db.$queryRaw(query);
        },
      };
      const mixed = [parent, successful, incomplete,
        { id: 'queue:pending', transaction_type: 'incoming', insw_status: 'NO_ATTEMPT_LOG', queue_attempt_id: null },
        { id: '102', transaction_type: 'incoming', insw_status: 'FAILED', queue_attempt_id: 'ordinary-attempt' }];
      for (const copies of [1, 10]) {
        historyQueries.length = 0; logReads.length = 0;
        assert.deepEqual([...await logResendEligibility(mixedDb,1370,Array.from({ length: copies }, () => mixed).flat())], [String(parent.id)]);
        assert.equal(logReads.length, 1);
        assert.equal(logReads[0].company_code, 1370);
        assert.deepEqual(new Set(logReads[0].id.in), new Set([parent.id, incomplete.id]));
        assert.equal(historyQueries.length, 1);
        assert.deepEqual(historyQueries[0].values.filter(Array.isArray), [[parent.id]]);
      }
      const eligible = () => capitalGoodsResendEvidence(db,1370,[parent.id]);
      for (const [key,value] of [['payloadHash','corrupt'],['destination','REAL'],['destinationBinding','wrong-account'],['sourceHash','bad'],['mappingHash','bad'],['date','2026-12-03'],['version',2],['armedAt',null]] as const) {
        const priorValue=parent.metadata[key]; parent.metadata[key]=value; assert.equal((await eligible()).size,0,key);parent.metadata[key]=priorValue;
      }
      const binding=parent.metadata.destinationBinding; delete parent.metadata.destinationBinding;assert.equal((await eligible()).size,0);parent.metadata.destinationBinding=binding;
      const outcome=parent.metadata.capitalGoodsInOutcome;delete parent.metadata.capitalGoodsInOutcome;assert.equal((await eligible()).size,0);parent.metadata.capitalGoodsInOutcome=outcome;
      const response=parent.insw_response;parent.insw_response=null;assert.equal((await eligible()).size,0);parent.insw_response=response;
      for (const state of ['ARMED','CLAIMED','FROZEN','PREP_FAILED','SUCCESS']) {const original=control.send_state;control.send_state=state;assert.equal((await eligible()).size,0,state);control.send_state=original;}
      for (const [key,value] of [['stock_state','PENDING'],['locked_version',2],['tracking_log_id',BigInt(8)]]) {const original=control[key as string];control[key as string]=value;assert.equal((await eligible()).size,0,String(key));control[key as string]=original;}
      const mode=process.env.INSW_1370_USE_TEST_MODE;process.env.INSW_1370_USE_TEST_MODE='false';process.env.INSW_1370_UNIQUE_KEY_REAL='different';assert.equal((await eligible()).size,0);process.env.INSW_1370_USE_TEST_MODE=mode;
      const key=process.env.INSW_1370_UNIQUE_KEY_TEST;process.env.INSW_1370_UNIQUE_KEY_TEST='changed-account';assert.equal((await eligible()).size,0);process.env.INSW_1370_UNIQUE_KEY_TEST=key;
      const gate=process.env.CG_IN_SEND_ENABLED_COMPANIES;process.env.CG_IN_SEND_ENABLED_COMPANIES='';assert.equal((await eligible()).size,0);process.env.CG_IN_SEND_ENABLED_COMPANIES=gate;
      const manual={parent:parent.id,reason:'Cause reviewed; accept duplicate risk',commitment:true};
      // SQL result double: physical history/queue conflict evaluation is deferred.
      conflictingHistory=true;assert.equal((await eligible()).size,0);
      await sendReceipt(db,actor,scope,1,manual);assert.equal(posts,1);assert.equal(history.length,1);conflictingHistory=false;

      for (const invalid of [{...manual,reason:''},{...manual,reason:'x'.repeat(501)},{...manual,commitment:false},{...manual,commitment:'true'}]) {
        await assert.rejects(sendReceipt(db,actor,scope,1,invalid as any));
      }
      await assert.rejects(sendReceipt(db,{...actor,company:1380},scope,1,manual));
      await assert.rejects(sendReceipt(db,{...actor,grants:{...actor.grants,canSend:false}},scope,1,manual));
      INSWIntegrationService.prototype.requestFrozenTransaction=async function(body:string){posts++;assert.equal(body,priorBody);assert.equal(control.send_state,'ARMED');return Response.json({status:true,code:'01'});};
      const originalTransaction=db.$transaction; const beforeControl=structuredClone(control);
      for(const fault of ['claim-commit','arm-commit','outcome-write']) {
        let phase=0;const startPosts:number=posts;
        db.$transaction=async(fn:any)=>{
          phase++;const step=phase;
          if(fault==='outcome-write'&&step===4)throw Error('lost outcome transaction');
          const result=await originalTransaction(fn);
          if(fault==='claim-commit'&&step===1 || fault==='arm-commit'&&step===3)throw Error('unacknowledged commit');
          return result;
        };
        const result=await sendReceipt(db,actor,scope,1,manual);assert.equal(result.state,'UNKNOWN',fault);
        assert.equal(posts-startPosts,fault==='outcome-write'?1:0,fault);
        assert.equal((await eligible()).size,0,fault);assert.deepEqual(parent,priorEvidence);
        if(fault==='outcome-write'){assert.equal(log.insw_status,'SUCCESS');assert.equal(log.insw_error,'CONTROL_BOOKKEEPING_REVIEW_REQUIRED');assert.equal(control.send_state,'ARMED');}
        db.$transaction=originalTransaction;await sendReceipt(db,actor,scope,1,manual);assert.equal(posts-startPosts,fault==='outcome-write'?1:0);
        // Restore only the in-memory double between independent fault scenarios.
        Object.assign(control,structuredClone(beforeControl));history.splice(1);log=parent;posts=startPosts;
      }
      // Execute the actual existing endpoint with auth/company/transport doubles.
      let authenticated=true;let requestCompany=1370;let requestType='capital_goods_in';let queueCalls=0;
      db.insw_tracking_log.findFirst=async({where}:any)=>where.company_code===1370?{...parent,transaction_type:requestType}:null;
      const exports:any={};const imports:any={
        '@/lib/capital-goods-incoming/send':{capitalGoodsResendEvidence,sendReceipt},
        '@/lib/capital-goods-outgoing/send':await import('../lib/capital-goods-outgoing/send'),
        '@/lib/capital-goods-incoming/contracts':{ReceiptError,scopeFrom,expectedVersion},
        '@/lib/insw-queue/wms-coordination':{...coordination,resendWmsLog:async()=>{queueCalls++;return{status:'accepted'};}},
        'next/server':{NextResponse},'@/lib/prisma':{prisma:db},
        '@/lib/insw-auth':{checkInswAuth:async(action:string)=>{assert.equal(action,'send');return authenticated
          ?{authenticated:true,session:{user:{id:actor.user}},grants:{canView:true,canCreate:false,canEdit:false,canDelete:true,canSend:true}}
          :{authenticated:false,response:NextResponse.json({},{status:403})};}},
        '@/lib/company-validation':{validateCompanyCode:()=>({success:true,companyCode:requestCompany})},
      };
      vm.runInNewContext(ts.transpileModule(readFileSync('app/api/insw/logs/[id]/resend/route.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,
        {exports,require:(name:string)=>{assert.ok(name in imports,name);return imports[name];},BigInt,console:{error(){}}});
      const post=(body:any={reason:manual.reason,commitment:true})=>exports.POST(new Request('https://offline.invalid/api/insw/logs/9/resend',
        {method:'POST',body:JSON.stringify(body)}),{params:Promise.resolve({id:String(parent.id)})});
      for(const body of [{},{reason:'x',commitment:'true'},{reason:' x',commitment:true},{reason:'x'.repeat(501),commitment:true}])assert.equal((await post(body)).status,400);
      authenticated=false;assert.equal((await post()).status,403);authenticated=true;
      requestCompany=1380;assert.equal((await post()).status,404);requestCompany=1370;
      const savedHash=parent.metadata.payloadHash;parent.metadata.payloadHash='corrupt';assert.equal((await post()).status,409);parent.metadata.payloadHash=savedHash;
      for(const type of ['scrap_in','scrap_out','capital_goods_out']){requestType=type;assert.equal((await post()).status,409);}
      for(const type of coordination.wmsLogTypes){requestType=type;assert.equal((await post()).status,202);}assert.equal(queueCalls,6);
      requestType='capital_goods_in';
      // Existing harness serializes transactions; this is mocked concurrency.
      const responses=await Promise.all([post(),post()]);
      assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
      const results=await Promise.all(responses.map(r=>r.json()));

      assert.equal(results.filter(r=>r.state==='SUCCESS'&&r.delivery==='direct').length,1);assert.equal(posts,2);assert.equal(history.length,2);
      assert.deepEqual(parent,priorEvidence);assert.notEqual(log.id,parent.id);assert.equal(control.tracking_log_id,log.id);
      assert.equal(log.insw_request_payload,priorBody);assert.equal(log.metadata.payloadHash,parent.metadata.payloadHash);
      assert.equal(log.metadata.manual_resend.parent_tracking_id,String(parent.id));assert.equal(log.metadata.manual_resend.commitment,true);
      assert.equal(log.metadata.manual_resend.operator,actor.user);assert.equal(log.queue_attempt_id,null);assert.equal(control.stock_state,'COMPLETE');
      assert.equal((await eligible()).size,0);assert.equal((await capitalGoodsResendEvidence(db,1370,[log.id])).size,0);
      await sendReceipt(db,actor,scope,1,manual);assert.equal(posts,2);
    }

  }finally{INSWIntegrationService.prototype.requestFrozenTransaction=prior;}
});

for (const response of [Response.json({ code: '02', status: false, message: 'Data belum diproses.' }, { status: 400 }), Response.json({ status: false }, { status: 401 })]) {
  test(`lost non-success outcome ${response.status} stays locked for review without expanded repair or another invocation`, async () => {
    const h = harness('outcome', response);
    assert.deepEqual(await performSingleAttempt(h.steps), { state: 'UNKNOWN', code: 'OUTCOME_REVIEW_REQUIRED' });
    await performSingleAttempt(h.steps);
    assert.equal(h.count(), 1); assert.equal(h.repairs(), 0); assert.equal(h.state(), 'ARMED');
  });
}

test('reported fixture preserves direct response evidence with separate actual HTTP metadata', async () => {
  const { INSWIntegrationService } = await import('../lib/services/insw-integration.service');
  const provider = { code: '02', status: false, message: 'Data belum diproses.' };
  const makeResponse = () => new Response(JSON.stringify(provider), { status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json; charset=utf-8' } });
  const outcome = await boundedOutcome(makeResponse(), payload, new AbortController().signal);
  // Exercise the existing production reader used by Scrap postPemasukan, offline.
  const direct = await (new INSWIntegrationService('synthetic', 'synthetic', true) as any).readINSWResponse(makeResponse());
  assert.deepEqual(outcome.response, provider);
  assert.equal(outcome.http, direct.httpStatus); assert.equal(outcome.evidence.statusText, direct.httpStatusText);
  assert.equal(outcome.evidence.contentType, direct.contentType);
  assert.deepEqual(direct, { ...provider, httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json; charset=utf-8' });
  assert.deepEqual(outcome.response, provider); assert.equal(outcome.state, 'UNKNOWN');
});

test('protected direct reader retains existing success, JSON, text and malformed response behavior', async () => {
  const { INSWIntegrationService } = await import('../lib/services/insw-integration.service');
  const service = new INSWIntegrationService('synthetic', 'synthetic', true) as any;
  for (const [raw, http, contentType, expected] of [
    ['{"status":true}', 200, 'application/json', { status: true }],
    ['null', 200, 'text/plain', null],
    ['{"status":false,"message":"Failed"}', 400, 'application/json', { status: false, message: 'Failed', httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json' }],
    ['broken', 400, 'application/json', { code: '400', status: false, message: 'Bad Request', data: null, httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json', rawResponse: 'broken' }],
  ] as const) {
    assert.deepEqual(await service.readINSWResponse(new Response(raw, { status: http, statusText: http === 400 ? 'Bad Request' : 'OK', headers: { 'content-type': contentType } })), expected);
  }
  await assert.rejects(service.readINSWResponse(new Response('broken', { status: 200 })));
});

test('transport deadline retains UNKNOWN without inventing HTTP evidence or permitting a second send', async () => {
  const h = harness(); let retained: Outcome | undefined;
  h.steps.request = async (_body: string, signal?: AbortSignal) => {
    await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(Error('timeout')), { once: true }));
    throw Error('unreachable');
  };
  const save = h.steps.outcome;
  h.steps.outcome = async (f, o) => { retained = o; await save(f, o); };
  await performSingleAttempt(h.steps, 1);
  assert.equal(retained?.state, 'UNKNOWN'); assert.equal(retained?.code, 'DEADLINE_OR_CANCELLATION');
  assert.equal(retained?.http, null); assert.equal(retained?.response, null); assert.equal(retained?.evidence.state, 'UNAVAILABLE');
  assert.equal((await performSingleAttempt(h.steps)).code, 'EXISTING_CLAIM_READ_STATUS');
});

test('nonactionable mixed Logs page skips eligibility reads and preserves WMS failure eligibility lookup', async () => {
  const { logResendEligibility } = await import('../lib/insw-log-actions');
  const logs = Array.from({ length: 50 }, (_, i) => ({
    id: String(i + 2),
    transaction_type: i % 2 ? 'capital_goods_in' : 'incoming',
    insw_status: i % 3 === 0 ? 'FAILED' : 'SUCCESS',
    queue_attempt_id: i % 2 ? 'historical-linked-attempt' : null,
  }));
  let queries = 0;
  const db = {
    insw_tracking_log: { findMany: async () => { throw Error('Unexpected Capital Goods payload read'); } },
    $queryRaw: async () => { queries++; return []; },
  };
  assert.equal((await logResendEligibility(db as never, 1370, logs)).size, 0);
  assert.equal(queries, 0);
  assert.equal((await logResendEligibility(db as never, 1370, [
    ...logs.slice(1), { id: '1', transaction_type: 'incoming', insw_status: 'FAILED' },
  ])).size, 0);
  assert.equal(queries, 1);
});
