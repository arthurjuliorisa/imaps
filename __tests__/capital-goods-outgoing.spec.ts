import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { allocateOutgoingReference, outgoingReferenceAfter, outgoingDocumentDate } from '../lib/capital-goods-outgoing/reference';
import { sendOutgoing, outgoingResendEvidence } from '../lib/capital-goods-outgoing/send';
import { submitOutgoing, mutationControl } from '../lib/capital-goods-outgoing/lifecycle';
import { statusBatch } from '../lib/capital-goods-outgoing/status';
import * as repository from '../lib/capital-goods-outgoing/repository';
import * as contracts from '../lib/capital-goods-outgoing/contracts';
import * as reference from '../lib/capital-goods-outgoing/reference';
import { INSWIntegrationService } from '../lib/services/insw-integration.service';
import { sha256 } from '../lib/capital-goods-incoming/send';
import { logResendEligibility } from '../lib/insw-log-actions';

const scope = { company: 1370, id: 7, date: '2026-12-05', reference: 'FO-1370-261205-001' };
const actor = { company: 1370, user: 'offline', grants: { canView: true, canCreate: true, canEdit: true } };
const saveKey = '11111111-1111-4111-8111-111111111111';
function loadRoute(path: string, imports: Record<string, unknown>) {
  const exports: any = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText,
    { exports, require: (name: string) => { assert.ok(name in imports, `Unexpected import ${name}`); return imports[name]; },
      Response, Date, BigInt, Buffer, Set, Map, console: { log() {}, error() {} } });
  return exports;
}
function fixture() {
  process.env.INSW_1370_USE_TEST_MODE = 'true';
  process.env.INSW_1370_API_KEY = 'offline-synthetic'; process.env.INSW_1370_UNIQUE_KEY_TEST = 'offline-synthetic';
  const control: any = { company_code: 1370, outgoing_good_id: 7, outgoing_date: new Date(scope.date), wms_id: scope.reference,
    save_key: saveKey, version: 1, lock_kind: null, locked_version: null, claim_id: null, tracking_log_id: null,
    send_state: 'NONE', armed_at: null, outcome_code: null };
  const header: any = { id: 7, company_code: 1370, wms_id: scope.reference, outgoing_date: new Date(scope.date), owner: 1380,
    customs_document_type: 'BC27', ppkek_number: 'PP', customs_registration_date: new Date(scope.date), is_non_facility: false,
    outgoing_evidence_number: 'EVIDENCE', invoice_number: 'INV', invoice_date: new Date(scope.date), recipient_name: 'Recipient', scrap_transaction_id: null, deleted_at: null };
  const items: any[] = [1, 2].map(n => ({ id: n, outgoing_good_company: 1370, outgoing_good_id: 7, outgoing_good_date: new Date(scope.date),
    item_type: 'HIBE-M', item_code: `MACHINE-${n}`, item_name: `Machine ${n}`, hs_code: null, incoming_ppkek_numbers: [`IN-${n}`],
    uom: 'PCS', qty: new Prisma.Decimal(`${n}.125`), currency: 'IDR', amount: new Prisma.Decimal('123.4567'), scrap_transaction_item_id: null }));
  const logs: any[] = []; const queries: string[] = []; let conflict = false; let owned = true; let type = 'SEZ'; let viewItems = items;
  const sqlOf = (q: any) => Array.isArray(q) ? q.join('') : q.sql;
  const tx: any = {
    $queryRaw: async (q: any) => {
      const sql = sqlOf(q); queries.push(sql);
      if (sql.includes('capital_goods_outgoing_controls')) return owned ? [control] : [];
      if (sql.includes('SELECT p.id FROM p')) return conflict ? [] : logs.map(l => ({ id: l.id }));
      if (sql.includes('SELECT p.id, p.date')) return conflict ? [{ id: 7, date: scope.date }] : [];
      return [];
    },
    $executeRaw: async (q: any, ...v: any[]) => {
      const sql = sqlOf(q); queries.push(sql); assert.doesNotMatch(sql, /stock|snapshot|INSERT INTO outgoing_good/);
      if (sql.includes("SET send_state = 'CLAIMED'")) Object.assign(control, { send_state: 'CLAIMED', claim_id: v[0], tracking_log_id: v[1], lock_kind: 'SEZ', locked_version: control.version, armed_at: null, outcome_code: null });
      else if (sql.includes("SET send_state = 'FROZEN'")) control.send_state = 'FROZEN';
      else if (sql.includes("SET send_state = 'ARMED'")) Object.assign(control, { send_state: 'ARMED', armed_at: new Date() });
      else if (sql.includes("SET send_state = 'PREP_FAILED'")) { if (['CLAIMED', 'FROZEN'].includes(control.send_state) && !control.armed_at) control.send_state = 'PREP_FAILED'; }
      else if (sql.includes('SET send_state = ')) Object.assign(control, { send_state: v[0], outcome_code: v[1] });
      else if (sql.includes("SET lock_kind = 'BZ'")) Object.assign(control, { lock_kind: 'BZ', locked_version: control.version });
      return 1;
    },
    $queryRawUnsafe: async (query: string, ...values: any[]) => {
      queries.push(query); assert.match(query, /AND id = \$3 AND doc_date = \$4::date/); assert.deepEqual(values, [1370, [scope.reference], 7, scope.date]);
      return viewItems.map(i => ({ id: 7, wms_id: scope.reference, company_code: 1370, company_name: 'Company', customs_document_type: 'BC27', cust_doc_registration_no: 'PP', reg_date: new Date(scope.date),
        is_non_facility: false, doc_number: 'EVIDENCE', doc_date: new Date(scope.date), recipient_name: header.recipient_name, type_code: i.item_type,
        item_code: i.item_code, item_name: i.item_name, unit: i.uom, quantity: i.qty, value_amount: i.amount }));
    },
    outgoing_goods: { findMany: async () => { queries.push('headers'); return [header]; } },
    outgoing_good_items: { findMany: async () => { queries.push('items'); return items; } },
    companies: { findUnique: async () => { queries.push('company'); return { status: 'ACTIVE', deleted_at: null, company_type: type }; }, findMany: async () => { queries.push('masters-companies'); return [{ code: 1370 }, { code: 1380 }]; } },
    item_types: { findMany: async () => { queries.push('masters-types'); return [{ item_type_code: 'HIBE-M' }]; } },
    insw_uom_mapping: { findMany: async () => { queries.push('mappings'); return [{ wms_uom: 'PCS', insw_uom: 'PCE', is_active: true }]; } },
    insw_tracking_log: {
      create: async ({ data }: any) => { const log = { id: BigInt(logs.length + 9), ...data, sent_at: null }; logs.push(log); return log; },
      findMany: async ({ where }: any) => { queries.push('logs'); return logs.filter(l => where.id.in.includes(l.id) && l.company_code === where.company_code); },
      findFirst: async () => logs[0], findUniqueOrThrow: async ({ where }: any) => logs.find(l => l.id === where.id),
      update: async ({ where, data }: any) => { const log = logs.find(l => l.id === where.id); Object.assign(log, data); return log; },
      updateMany: async ({ where, data }: any) => {
        const log = logs.find(l => l.id === where.id);
        if (!log || typeof where.insw_status === 'string' && log.insw_status !== where.insw_status || where.insw_status?.in && !where.insw_status.in.includes(log.insw_status)) return { count: 0 };
        Object.assign(log, data); return { count: 1 };
      },
    },
  };
  let tail = Promise.resolve();
  const db: any = { ...tx, $transaction: (fn: any) => { const run = tail.then(() => fn(tx)); tail = run.catch(() => undefined); return run; } };
  return { db, tx, control, header, items, logs, queries, conflict: (v: boolean) => { conflict = v; }, owned: (v: boolean) => { owned = v; }, type: (v: string) => { type = v; }, viewItems: (v: any[]) => { viewItems = v; } };
}
async function mockProvider(run: (posts: string[], setReply: (response: () => Response) => void) => Promise<void>) {
  const original = INSWIntegrationService.prototype.requestFrozenTransaction; const posts: string[] = [];
  let reply = () => Response.json({ status: false, code: '02', message: 'Data belum diproses.' }, { status: 400 });
  INSWIntegrationService.prototype.requestFrozenTransaction = async function(body: string) { posts.push(body); return reply(); };
  try { await run(posts, response => { reply = response; }); } finally { INSWIntegrationService.prototype.requestFrozenTransaction = original; }
}

test('FO convention, Jakarta day, sequence overflow, bounded allocation and deleted identities', async () => {
  assert.equal(outgoingDocumentDate('2026-12-04T18:00:00Z').toISOString().slice(0, 10), '2026-12-05');
  assert.equal(outgoingDocumentDate('2026-12-05').toISOString().slice(0, 10), '2026-12-05');
  for (const bad of ['2026-02-30', 'not-a-date', '2026-12-05T01:00:00']) assert.throws(() => outgoingDocumentDate(bad));
  assert.equal(outgoingReferenceAfter(1370, new Date(scope.date), '0'), scope.reference);
  assert.equal(outgoingReferenceAfter(1370, new Date(scope.date), '999'), 'FO-1370-261205-1000');
  const tx = { $queryRaw: async (q: Prisma.Sql) => { assert.match(q.sql, /company_code = .* AND outgoing_date =/); assert.doesNotMatch(q.sql, /deleted_at|incoming|tracking|queue|wms_transmission/); return [{ maximum: '7' }]; } };
  assert.equal(await allocateOutgoingReference(tx as never, 1370, new Date(scope.date)), 'FO-1370-261205-008');
  await assert.rejects(allocateOutgoingReference({ $queryRaw: async () => [] } as never, 1370, new Date(scope.date)));
});

test('explicit SEZ send uses exact activity-31 source, all children, frozen bytes and only one concurrent invocation', async () => mockProvider(async (posts, reply) => {
  const f = fixture(); reply(() => Response.json({ status: true }));
  const results = await Promise.all([sendOutgoing(f.db, actor, scope, 1), sendOutgoing(f.db, actor, scope, 1)]);
  assert.equal(results.filter(r => r.state === 'SUCCESS').length, 1); assert.equal(posts.length, 1);
  const payload = JSON.parse(posts[0]); assert.equal(payload.data[0].kdKegiatan, '31');
  assert.equal(payload.data[0].dokumenKegiatan[0].barangTransaksi.length, 2);
  assert.equal(payload.data[0].dokumenKegiatan[0].nomorDokKegiatan, scope.reference);
  assert.equal(f.logs[0].insw_request_payload, posts[0]); assert.equal(f.logs[0].metadata.payloadHash, sha256(posts[0]));
  assert.equal(f.control.lock_kind, 'SEZ'); assert.equal(f.control.send_state, 'SUCCESS');
  assert.equal(f.logs[0].queue_attempt_id, null); assert.equal(f.logs[0].transaction_type, 'capital_goods_out');
  await sendOutgoing(f.db, actor, scope, 1); assert.equal(posts.length, 1);
  assert.equal((await outgoingResendEvidence(f.db, 1370, [f.logs[0].id])).size, 0);
}));

test('missing child coverage, wrong ownership, stale versions, BZ and permission failures never invoke provider', async () => mockProvider(async posts => {
  for (const fault of ['coverage', 'ownership', 'version', 'BZ']) {
    const f = fixture();
    if (fault === 'coverage') f.viewItems(f.items.slice(0, 1));
    if (fault === 'ownership') f.owned(false);
    if (fault === 'version') f.control.version = 2;
    if (fault === 'BZ') f.type('BZ');
    assert.notEqual((await sendOutgoing(f.db, actor, scope, 1)).state, 'SUCCESS');
  }
  await assert.rejects(sendOutgoing(fixture().db, { ...actor, grants: { ...actor.grants, canEdit: false } }, scope, 1));
  await assert.rejects(sendOutgoing(fixture().db, { ...actor, company: 1310 }, scope, 1));
  assert.equal(posts.length, 0);
}));

test('BZ Submit locks locally, rejects duplicate/stale submission, and managed mutation bypass is blocked', async () => mockProvider(async posts => {
  const f = fixture(); f.type('BZ');
  assert.deepEqual(await submitOutgoing(f.db, actor, scope, 1), { locked: true });
  await assert.rejects(submitOutgoing(f.db, actor, scope, 1));
  await assert.rejects(mutationControl(f.tx, 1370, 7, { outgoing_date: scope.date, reference: scope.reference, version: 1 }, actor));
  f.control.lock_kind = null; f.control.version = 2;
  await assert.rejects(mutationControl(f.tx, 1370, 7, { outgoing_date: scope.date, reference: scope.reference, version: 1 }, actor));
  await assert.rejects(mutationControl(f.tx, 1370, 7, {}, actor));
  await assert.rejects(mutationControl(f.tx, 1370, 7, {}, undefined));
  f.owned(false); assert.equal(await mutationControl(f.tx, 1370, 7, {}, undefined), null);
  assert.equal(posts.length, 0);
}));

test('controlled Logs Resend preserves parent evidence, reuses identical bytes, blocks double resend and has no stock writes', async () => mockProvider(async (posts, reply) => {
  const f = fixture(); await sendOutgoing(f.db, actor, scope, 1);
  const parent = f.logs[0], snapshot = structuredClone(parent);
  assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 1);
  const manual = { parent: parent.id, reason: 'Reviewed provider evidence', commitment: true };
  for (const bad of [{ ...manual, commitment: 'true' }, { ...manual, commitment: false }, { ...manual, reason: '' }, { ...manual, reason: 'x'.repeat(501) }]) await assert.rejects(sendOutgoing(f.db, actor, scope, 1, bad as any));
  for (const [key, value] of [['payloadHash', 'corrupt'], ['sourceHash', 'wrong'], ['destinationBinding', 'wrong'], ['date', '2026-12-04'], ['version', 2], ['mappingHash', 'wrong']]) {
    const original = parent.metadata[key as string]; parent.metadata[key as string] = value; assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 0); parent.metadata[key as string] = original;
  }
  f.conflict(true); assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 0); f.conflict(false);
  for (const state of ['SUCCESS', 'ARMED', 'CLAIMED', 'FROZEN', 'PREP_FAILED']) { const prior = f.control.send_state; f.control.send_state = state; assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 0); f.control.send_state = prior; }
  reply(() => Response.json({ status: true }));
  const results = await Promise.all([sendOutgoing(f.db, actor, scope, 1, manual), sendOutgoing(f.db, actor, scope, 1, manual)]);
  assert.equal(results.filter(r => r.state === 'SUCCESS').length, 1); assert.equal(posts.length, 2); assert.equal(posts[1], posts[0]);
  assert.deepEqual(parent, snapshot); assert.notEqual(f.logs[1].id, parent.id); assert.equal(f.logs[1].metadata.manual_resend.parent_tracking_id, String(parent.id));
  assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 0);
}));

for (const response of [() => Response.json({ status: false, code: '02', message: 'Atas nomor dokumen kegiatan FO-1370-261205-001 sudah pernah dikirim.' }, { status: 400 }), () => new Response(null, { status: 400 })]) {
  test('known duplicate or missing response evidence does not authorize OUT resend', async () => mockProvider(async (_posts, reply) => {
    const f = fixture(); reply(response); await sendOutgoing(f.db, actor, scope, 1);
    assert.equal((await outgoingResendEvidence(f.db, 1370, [f.logs[0].id])).size, 0);
  }));
}

test('status is an exact batched ownership projection; locked View needs no history query', async () => {
  const f = fixture(); const result = await statusBatch(f.db, actor, [scope]);
  const dto: any = result.transactions[0]; assert.equal(dto.owned, true); assert.equal(dto.actions.send, true); assert.equal(dto.document.items.length, 2);
  const history = () => f.queries.filter(q => q.includes('WITH p AS MATERIALIZED')).length;
  assert.equal(history(), 1); assert.ok(f.queries.length <= 8, String(f.queries.length));
  f.queries.length = 0; f.control.lock_kind = 'SEZ'; f.control.send_state = 'SUCCESS';
  const locked: any = (await statusBatch(f.db, actor, Array(100).fill(scope))).transactions[0];
  assert.equal(locked.actions.edit, false); assert.equal(locked.document.items.length, 2); assert.equal(history(), 0);
  assert.equal(f.queries.filter(q => q === 'headers').length, 1); assert.equal(f.queries.filter(q => q === 'items').length, 1);
  f.queries.length = 0; f.owned(false); assert.equal((await statusBatch(f.db, actor, [scope])).transactions[0].owned, false);
  assert.equal(f.queries.includes('headers'), false); assert.equal(history(), 0);
});

test('mixed Logs screening skips success and queue-linked OUT and never performs history work for legacy failures', async () => {
  let reads = 0; let histories = 0;
  const db: any = { insw_tracking_log: { findMany: async () => { reads++; return [{ transaction_id: 7, queue_attempt_id: null, retry_count: 0, insw_activity_code: '31', insw_status: 'FAILED', metadata: null }]; } },
    $queryRaw: async () => { histories++; return []; } };
  assert.equal((await logResendEligibility(db, 1370, [{ id: '1', transaction_type: 'capital_goods_out', insw_status: 'SUCCESS', queue_attempt_id: null }])).size, 0);
  assert.equal(reads, 0); assert.equal(histories, 0);
  assert.equal((await logResendEligibility(db, 1370, [{ id: '2', transaction_type: 'capital_goods_out', insw_status: 'FAILED', queue_attempt_id: null }])).size, 0);
  assert.equal(reads, 1); assert.equal(histories, 0);
});

function saveHarness() {
  const state = { headers: [] as any[], items: [] as any[], keys: [] as string[], snapshots: 0, providers: 0 };
  let collision = false; let maximum: string | undefined;
  const tx: any = {
    $queryRaw: async (q: any, ...v: any[]) => {
      const sql = Array.isArray(q) ? q.join('') : q.sql;
      if (sql.includes('SELECT save_key')) return state.keys.includes(v[1]) ? [{ save_key: v[1] }] : [];
      if (sql.includes('AS maximum')) return [{ maximum: maximum ?? String(state.headers.length) }];
      throw Error(`Unexpected save query ${sql}`);
    },
    $executeRaw: async (_q: any, ...v: any[]) => { if (state.keys.includes(v[4])) throw Object.assign(Error('duplicate key'), { code: 'P2002' }); state.keys.push(v[4]); return 1; },
    outgoing_goods: { create: async ({ data }: any) => {
      if (collision || state.headers.some(h => h.wms_id === data.wms_id)) throw Object.assign(Error('duplicate reference'), { code: 'P2002' });
      const h = { id: state.headers.length + 1, ...data }; state.headers.push(h); return h;
    } },
    outgoing_good_items: { create: async ({ data }: any) => { state.items.push(data); return data; }, createMany: async ({ data }: any) => { state.items.push(...data); return { count: data.length }; } },
  };
  let tail = Promise.resolve();
  const db: any = {
    $transaction: (fn: any, options: any) => {
      assert.equal(options.isolationLevel, 'Serializable');
      const run = tail.then(async () => {
        const before = { headers: [...state.headers], items: [...state.items], keys: [...state.keys] };
        try { return await fn(tx); } catch (e) { Object.assign(state, before); throw e; }
      }); tail = run.catch(() => undefined); return run;
    },
    $executeRawUnsafe: async () => { state.snapshots++; return 1; },
    companies: { findUnique: async () => ({ status: 'ACTIVE', deleted_at: null, company_type: 'SEZ' }) },
    item_types: { findMany: async () => [{ item_type_code: 'HIBE-M' }] },
  };
  const imports: Record<string, any> = {
    'next/server': { NextResponse }, '@/lib/prisma': { prisma: db }, '@prisma/client': { Prisma },
    '@/lib/api-auth': { checkAuth: async () => ({ authenticated: true, session: { user: { id: 'offline', companyCode: '1370' } } }) },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }) },
    '@/lib/log-activity': { logActivity: async () => undefined },
    '@/lib/utils/stock-checker': { checkStockAvailability: async () => ({ available: true }), checkBatchStockAvailability: async () => ({ allAvailable: true }), acquireStockIdentityLocks: async () => undefined },
    '@/lib/capital-goods-outgoing/contracts': { ...contracts, authorize: async () => actor },
    '@/lib/capital-goods-outgoing/repository': repository, '@/lib/capital-goods-outgoing/reference': reference,
    '@/lib/services/insw-service.factory': { createInswIntegrationService: () => ({ convertCapitalGoodsOutToINSWByWmsIds: async () => ({}), postPengeluaran: async () => { state.providers++; return { status: true }; } }) },
  };
  return { state, tx, db, imports, collision: () => { collision = true; }, maximum: (v: string) => { maximum = v; } };
}
const manualInput = (key = saveKey) => ({ workflow: repository.localWorkflow, saveKey: key, date: scope.date, itemType: 'HIBE-M', itemCode: 'MACHINE', itemName: 'Machine',
  uom: 'PCS', qty: 1, currency: 'IDR', amount: 5, recipientName: 'Recipient', outgoingEvidenceNumber: 'USER-EVIDENCE' });
const manualRequest = (value: unknown) => new Request('https://offline.invalid/api/customs/capital-goods-transactions/out', { method: 'POST', body: JSON.stringify(value) });

test('manual UI Save registers exact source once, never posts; legacy callers retain their send behavior', async () => {
  const { z } = await import('zod'); const h = saveHarness(); h.imports.zod = { z };
  const route = loadRoute('app/api/customs/capital-goods-transactions/out/route.ts', h.imports);
  assert.equal((await route.POST(manualRequest(manualInput()))).status, 201);
  assert.equal(h.state.headers.length, 1); assert.equal(h.state.items.length, 1); assert.equal(h.state.keys.length, 1); assert.equal(h.state.providers, 0);
  assert.equal(h.state.headers[0].wms_id, scope.reference); assert.equal(h.state.headers[0].outgoing_evidence_number, 'USER-EVIDENCE');
  assert.equal(h.state.snapshots, 1);
  assert.equal((await route.POST(manualRequest(manualInput()))).status, 409);
  assert.equal(h.state.headers.length, 1); assert.equal(h.state.snapshots, 1);
  const { workflow: _workflow, saveKey: _key, ...legacy } = manualInput();
  assert.equal((await route.POST(manualRequest(legacy))).status, 201);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.state.headers[1].wms_id, /^HIBE-M-OUT-/); assert.equal(h.state.providers, 1); assert.equal(h.state.keys.length, 1);
});

test('local concurrent Save fixture yields distinct FO values; exact duplicate and allocator collisions roll back', async () => {
  const { z } = await import('zod'); const h = saveHarness(); h.imports.zod = { z };
  const route = loadRoute('app/api/customs/capital-goods-transactions/out/route.ts', h.imports);
  const keys = [saveKey, '22222222-2222-4222-8222-222222222222'];
  const responses = await Promise.all(keys.map(k => route.POST(manualRequest(manualInput(k)))));
  assert.deepEqual(responses.map(r => r.status), [201, 201]); assert.deepEqual(h.state.headers.map(h => h.wms_id), [scope.reference, 'FO-1370-261205-002']);
  h.maximum('0'); // Simulates a second allocator snapshot choosing an occupied identity.
  const before = { headers: h.state.headers.length, items: h.state.items.length, keys: h.state.keys.length, snapshots: h.state.snapshots };
  assert.equal((await route.POST(manualRequest(manualInput('33333333-3333-4333-8333-333333333333')))).status, 409);
  assert.deepEqual({ headers: h.state.headers.length, items: h.state.items.length, keys: h.state.keys.length, snapshots: h.state.snapshots }, before);
  // This double serializes transactions. Actual PostgreSQL SSI/unique behavior is a pending physical check.
});

test('existing CEISA UI import keeps one document/all lines and workbook evidence; duplicate Confirm cannot reapply stock', async () => {
  const { z } = await import('zod'); const scrap = await import('../lib/scrap-validation'); const number = await import('../lib/scrap-document-number');
  const h = saveHarness();
  const workbook: any = { docType: '27', ppkekNumber: 'PP', docNumber: 'WORKBOOK-DOC', docDate: scope.date, regDate: scope.date, currency: 'IDR', recipientName: 'Workbook Recipient',
    items: [1, 2].map(n => ({ itemCode: `MACHINE-${n}`, itemName: `Machine ${n}`, unit: 'PCS', quantity: n, valueAmount: 5, incomingPpkekNumbers: [`ORIGINAL-${n}`] })) };
  Object.assign(h.imports, { zod: { z }, '@/lib/ceisa40ExcelParser': { parseCeisa40Excel: async () => workbook, validateParsedData: () => [] }, '@/lib/scrap-validation': scrap, '@/lib/scrap-document-number': number });
  const route = loadRoute('app/api/customs/import-ceisa-excel/route.ts', h.imports);
  const values: any = { transactionType: 'CAPITAL_GOODS', direction: 'OUT', itemType: 'HIBE-M', workflow: repository.localWorkflow, saveKey, file: { name: 'original.xlsx', arrayBuffer: async () => new ArrayBuffer(1) } };
  const request: any = { formData: async () => ({ get: (key: string) => values[key] ?? null }) };
  const response = await route.POST(request); assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.headers.length, 1); assert.equal(h.state.items.length, 2); assert.equal(h.state.keys.length, 1); assert.equal(h.state.providers, 0);
  assert.equal(h.state.headers[0].wms_id, scope.reference); assert.equal(h.state.headers[0].invoice_number, workbook.docNumber); assert.equal(h.state.headers[0].outgoing_evidence_number, workbook.docNumber);
  assert.deepEqual(h.state.items.map(i => i.incoming_ppkek_numbers), [['ORIGINAL-1'], ['ORIGINAL-2']]);
  const snapshots = h.state.snapshots;
  assert.equal((await route.POST(request)).status, 409); assert.equal(h.state.snapshots, snapshots); assert.equal(h.state.items.length, 2);
});

test('managed edit selects exact child, preserves the immutable reference, and enforces lock on the actual legacy endpoint', async () => {
  const f = fixture(); const updates: any[] = [];
  f.db.outgoing_goods.findFirst = async () => ({ ...f.header, items: f.items });
  f.tx.outgoing_goods.update = async (args: any) => { updates.push(args); return f.header; };
  f.tx.outgoing_good_items.update = async (args: any) => { updates.push(args); return f.items[1]; };
  f.db.$executeRawUnsafe = async () => 1;
  const checked: number[] = [];
  const route = loadRoute('app/api/customs/capital-goods-transactions/[id]/route.ts', {
    '@/lib/capital-goods-outgoing/contracts': { ...contracts, authorize: async () => actor },
    '@/lib/capital-goods-outgoing/lifecycle': await import('../lib/capital-goods-outgoing/lifecycle'),
    'next/server': { NextResponse }, '@/lib/prisma': { prisma: f.db }, '@prisma/client': { Prisma },
    '@/lib/api-auth': { checkAuth: async () => ({ authenticated: true, session: { user: {} } }) },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }) },
    '@/lib/log-activity': { logActivity: async () => undefined },
    '@/lib/utils/stock-checker': { checkStockAvailability: async (_c: number, _i: string, _t: string, qty: number) => { checked.push(qty); return { available: true, currentStock: 100 }; } },
    '@/lib/validators/constants/customs-document-types': { OUTGOING_CUSTOMS_TYPES: ['BC27'] },
  });
  const body = { outgoing_date: scope.date, reference: scope.reference, version: 1, itemId: 2, qty: 3.125, currency: 'IDR', amount: 5, recipientName: 'Recipient', documentType: 'BC27' };
  const put = (value: any) => route.PUT(new Request('https://offline.invalid/api/customs/capital-goods-transactions/OUT-7-MACHINE-2-1', { method: 'PUT', body: JSON.stringify(value) }), { params: Promise.resolve({ id: 'OUT-7-MACHINE-2-1' }) });
  assert.equal((await put(body)).status, 200); assert.equal(checked[0], 1); assert.equal(updates[1].where.id, 2); assert.equal('wms_id' in updates[0].data, false);
  const before = updates.length; f.control.lock_kind = 'SEZ'; f.control.send_state = 'SUCCESS';
  assert.equal((await put(body)).status, 409); assert.equal(updates.length, before);
  const deleted = await route.DELETE(new Request('https://offline.invalid/api/customs/capital-goods-transactions/OUT-7-MACHINE-2-1', { method: 'DELETE', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'OUT-7-MACHINE-2-1' }) });
  assert.equal(deleted.status, 409); assert.equal(updates.length, before);
  f.control.lock_kind = null; f.control.send_state = 'NONE';
  assert.equal((await put({ ...body, itemId: undefined })).status, 400); assert.equal(updates.length, before);
});

for (const manual of [false, true]) test(`lost claim/arm/outcome acknowledgement cannot replay ${manual ? 'Resend' : 'Send'}`, async () => mockProvider(async (posts, reply) => {
  for (const phase of [1, 3, 4]) {
    const f = fixture();
    let parent: any;
    if (manual) { await sendOutgoing(f.db, actor, scope, 1); parent = { parent: f.logs[0].id, reason: 'Reviewed failure', commitment: true }; }
    const original = f.db.$transaction; let transactions = 0; const before = posts.length;
    f.db.$transaction = async (fn: any) => {
      transactions++;
      if (transactions === phase && phase === 4) throw Error('lost outcome transaction');
      const result = await original(fn);
      if (transactions === phase) throw Error('unacknowledged commit');
      return result;
    };
    reply(() => Response.json({ status: true }));
    assert.equal((await sendOutgoing(f.db, actor, scope, 1, parent)).state, 'UNKNOWN');
    f.db.$transaction = original;
    await sendOutgoing(f.db, actor, scope, 1, parent);
    assert.equal(posts.length - before, phase === 4 ? 1 : 0);
    assert.notEqual(f.control.lock_kind, null);
    if (manual) assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.parent])).size, 0);
    reply(() => Response.json({ status: false, code: '02', message: 'Data belum diproses.' }, { status: 400 }));
  }
}));

test('existing Logs endpoint enforces OUT reason/Boolean commitment, company scope and authorization without queue fallback', async () => mockProvider(async (posts, reply) => {
  const f = fixture(); await sendOutgoing(f.db, actor, scope, 1);
  let authenticated = true; let company = 1370; let queueCalls = 0;
  f.db.insw_tracking_log.findFirst = async ({ where }: any) => where.company_code === 1370 ? f.logs[0] : null;
  const incoming = await import('../lib/capital-goods-incoming/contracts');
  const coordination = await import('../lib/insw-queue/wms-coordination');
  const route = loadRoute('app/api/insw/logs/[id]/resend/route.ts', {
    '@/lib/capital-goods-incoming/send': { sendReceipt: () => { throw Error('wrong activity'); } },
    '@/lib/capital-goods-outgoing/send': { sendOutgoing }, '@/lib/capital-goods-incoming/contracts': incoming,
    '@/lib/insw-queue/wms-coordination': { ...coordination, resendWmsLog: () => { queueCalls++; throw Error('wrong queue'); } },
    'next/server': { NextResponse }, '@/lib/prisma': { prisma: f.db },
    '@/lib/insw-auth': { checkInswAuth: async () => authenticated ? { authenticated: true, session: { user: { id: 'offline' } }, grants: actor.grants } : { authenticated: false, response: Response.json({}, { status: 403 }) } },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: company }) },
  });
  const post = (body: unknown = { reason: 'Reviewed failure', commitment: true }) => route.POST(new Request('https://offline.invalid/api/insw/logs/9/resend', { method: 'POST', body: JSON.stringify(body) }), { params: Promise.resolve({ id: '9' }) });
  for (const body of [{}, { reason: 'x', commitment: 'true' }, { reason: ' x', commitment: true }, { reason: 'x'.repeat(501), commitment: true }]) assert.equal((await post(body)).status, 400);
  authenticated = false; assert.equal((await post()).status, 403); authenticated = true;
  company = 1380; assert.equal((await post()).status, 404); company = 1370;
  reply(() => Response.json({ status: true }));
  const response = await post(); assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.delivery, 'direct'); assert.equal(result.state, 'SUCCESS'); assert.equal(posts.length, 2); assert.equal(queueCalls, 0);
  assert.equal((await post()).status, 409); assert.equal(posts.length, 2);
}));

test('mixed IN/OUT/ordinary Logs uses one OUT history batch and constant reads at 1 and 20 repeated candidates', async () => mockProvider(async () => {
  const f = fixture(); await sendOutgoing(f.db, actor, scope, 1);
  const parent = f.logs[0];
  const mixed = [parent, { id: '100', transaction_type: 'capital_goods_in', insw_status: 'SUCCESS', queue_attempt_id: null },
    { id: '101', transaction_type: 'outgoing', insw_status: 'SUCCESS', queue_attempt_id: null },
    { id: 'queue:waiting', transaction_type: 'outgoing', insw_status: 'NO_ATTEMPT_LOG', queue_attempt_id: null }];
  for (const copies of [1, 20]) {
    f.queries.length = 0;
    assert.deepEqual([...await logResendEligibility(f.db, 1370, Array.from({ length: copies }, () => mixed).flat())], [String(parent.id)]);
    assert.equal(f.queries.length, 9);
    assert.equal(f.queries.filter(q => q.includes('WITH p AS MATERIALIZED')).length, 1);
    assert.equal(f.queries.filter(q => q === 'mappings').length, 1);
  }
  f.control.send_state = 'SUCCESS'; f.queries.length = 0;
  assert.equal((await outgoingResendEvidence(f.db, 1370, [parent.id])).size, 0);
  assert.equal(f.queries.includes('headers'), false); assert.equal(f.queries.some(q => q.includes('WITH p AS MATERIALIZED')), false);
}));
