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
import * as stock from '../lib/capital-goods-outgoing/stock';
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
      Response, URL, Date, BigInt, Buffer, Set, Map, console: { log() {}, error() {} } });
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

type SourceDay = { code?: string; uom?: string; day: string; net?: string; reset?: string; snapshot?: boolean };
function offlineStock() {
  const fixture = { history: [] as SourceDay[], defaultOpening: '1000', failRefresh: false,
    queries: [] as { sql: string; input: any[] }[], query: async (q: Prisma.Sql): Promise<any[]> => {
      const input = JSON.parse(q.values[0] as string); fixture.queries.push({ sql: q.sql, input });
      if (q.sql.includes('SELECT count(*)::int AS refreshed')) return [{ refreshed: input.length }];
      assert.match(q.sql, /WITH requested/);
      const rows: any[] = [];
      for (const r of input) {
        const history = fixture.history.filter(h => (!h.code || h.code === r.item_code) && (!h.uom || h.uom === r.uom));
        const next = history.filter(h => h.reset !== undefined && h.day > r.last_day).map(h => h.day).sort()[0];
        const days = [...new Set([...history.map(h => h.day), ...r.days])].filter(d => !next || d < next).sort();
        let balance = new Prisma.Decimal(fixture.defaultOpening);
        for (const day of days) {
          const events = history.filter(h => h.day === day);
          const reset = events.find(h => h.reset !== undefined)?.reset;
          if (reset !== undefined) balance = new Prisma.Decimal(reset);
          const net = events.reduce((n, h) => n.plus(h.net ?? 0), new Prisma.Decimal(0));
          if (day >= r.first_day) rows.push({ identity: r.identity, day, opening: balance.toString(), reset: reset ?? null, net: net.toString() });
          balance = balance.plus(net);
        }
      }
      return rows.sort((a, b) => a.day.localeCompare(b.day) || a.identity - b.identity);
    } };
  return fixture;
}
function saveHarness() {
  const state = { headers: [] as any[], items: [] as any[], keys: [] as string[], snapshots: 0, providers: 0, refreshed: [] as any[] };
  const stockFixture = offlineStock();
  let collision = false; let maximum: string | undefined;
  const tx: any = {
    $queryRaw: async (q: any, ...v: any[]) => {
      const sql = Array.isArray(q) ? q.join('') : q.sql;
      if (sql.includes('WITH requested') || sql.includes('SELECT count(*)::int AS refreshed')) return stockFixture.query(q);
      if (sql.includes('SELECT save_key')) return state.keys.includes(v[1]) ? [{ save_key: v[1] }] : [];
      if (sql.includes('AS maximum')) return [{ maximum: maximum ?? String(state.headers.length) }];
      throw Error(`Unexpected save query ${sql}`);
    },
    $executeRaw: async (_q: any, ...v: any[]) => {
      if ((_q.sql ?? '').includes('UPDATE stock_daily_snapshot')) {
        const plan = JSON.parse(_q.values[0]);
        if (stockFixture.failRefresh) throw Error('synthetic calculation failure');
        state.snapshots += plan.length; state.refreshed.push(...plan); return plan.length;
      }
      if (state.keys.includes(v[4])) throw Object.assign(Error('duplicate key'), { code: 'P2002' }); state.keys.push(v[4]); return 1; },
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
        const before = { headers: [...state.headers], items: [...state.items], keys: [...state.keys], snapshots: state.snapshots, refreshed: [...state.refreshed] };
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
    '@/lib/capital-goods-outgoing/stock': stock,
    '@/lib/capital-goods-outgoing/repository': repository, '@/lib/capital-goods-outgoing/reference': reference,
    '@/lib/services/insw-service.factory': { createInswIntegrationService: () => ({ convertCapitalGoodsOutToINSWByWmsIds: async () => ({}), postPengeluaran: async () => { state.providers++; return { status: true }; } }) },
  };
  return { state, tx, db, imports, stockFixture, collision: () => { collision = true; }, maximum: (v: string) => { maximum = v; } };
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
  const stockFixture = offlineStock();
  const query = f.tx.$queryRaw;
  f.tx.$queryRaw = async (q: any, ...args: any[]) => {
    if ((q.sql ?? '').includes('WITH requested') || (q.sql ?? '').includes('SELECT count(*)::int AS refreshed')) return stockFixture.query(q);
    return query(q, ...args);
  };
  const execute = f.tx.$executeRaw;
  f.tx.$executeRaw = async (q: any, ...args: any[]) => (q.sql ?? '').includes('UPDATE stock_daily_snapshot') ? JSON.parse(q.values[0]).length : execute(q, ...args);
  const route = loadRoute('app/api/customs/capital-goods-transactions/[id]/route.ts', {
    '@/lib/capital-goods-outgoing/contracts': { ...contracts, authorize: async () => actor },
    '@/lib/capital-goods-outgoing/stock': stock,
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
  assert.equal((await put(body)).status, 200); assert.equal(checked.length, 0); assert.equal(stockFixture.queries[0].input[0].item_code, 'MACHINE-2'); assert.equal(updates[1].where.id, 2); assert.equal('wms_id' in updates[0].data, false);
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

// Production handlers + real managed stock helper; SQL rows and commit/rollback
// are synthetic doubles. They neither execute PostgreSQL nor contact providers.
async function managedSaveHarness() {
  const h = saveHarness();
  h.imports.zod = await import('zod');
  h.stockFixture.defaultOpening = '0';
  const route = loadRoute('app/api/customs/capital-goods-transactions/out/route.ts', h.imports);
  return { ...h, save: (qty: number, date = '2026-12-04', key = saveKey) => route.POST(manualRequest({ ...manualInput(key), qty, date })) };
}
const unchanged = (h: ReturnType<typeof saveHarness>) => ({ headers: h.state.headers.length, items: h.state.items.length, keys: h.state.keys.length, snapshots: h.state.snapshots });

test('S01 same-day sufficient Save commits source/control/stock; insufficient has no effects and exact error', async () => {
  for (const qty of [3, 6]) {
    const h = await managedSaveHarness(); h.stockFixture.history = [{ day: '2026-12-04', net: '5' }];
    const response = await h.save(qty); const body = await response.json();
    assert.equal(response.status, qty === 3 ? 201 : 400);
    if (qty === 3) { assert.deepEqual(unchanged(h), { headers: 1, items: 1, keys: 1, snapshots: 1 }); assert.equal(h.state.refreshed[0].closing, '2');
      h.stockFixture.history = [{ day: '2026-12-04', net: '0' }];
      assert.equal((await h.save(qty)).status, 409); // Idempotency precedes availability even after stock was consumed.
      assert.deepEqual(unchanged(h), { headers: 1, items: 1, keys: 1, snapshots: 1 });
    }
    else { assert.deepEqual(unchanged(h), { headers: 0, items: 0, keys: 0, snapshots: 0 }); assert.deepEqual(body.data, { itemCode: 'MACHINE', itemType: 'HIBE-M', uom: 'PCS', date: '2026-12-04', projectedBalance: '-1', shortfall: '1' }); }
  }
});

test('S02 synthetic Case A: stale Dec 5 snapshot cannot mask forward negative closing', async () => {
  const h = await managedSaveHarness();
  h.stockFixture.history = [{ day: '2026-12-04', net: '1' }, { day: '2026-12-05', net: '-1', snapshot: true }];
  const response = await h.save(1); const body = await response.json();
  assert.equal(response.status, 400); assert.equal(body.data.date, '2026-12-05'); assert.equal(body.data.projectedBalance, '-1');
  assert.deepEqual(unchanged(h), { headers: 0, items: 0, keys: 0, snapshots: 0 });
  assert.doesNotMatch(h.stockFixture.queries[0].sql, /SELECT closing_balance|Math.max|generate_series/);
});

test('S03/S06 sufficient backdate refreshes missing movement day and downstream snapshot; LPJ latest closing 2', async () => {
  const h = await managedSaveHarness();
  h.stockFixture.history = [{ day: '2026-12-04', net: '10' }, { day: '2026-12-05', net: '-5' }, { day: '2026-12-06', snapshot: true }];
  assert.equal((await h.save(3)).status, 201);
  assert.deepEqual(h.state.refreshed.map(p => [p.day, p.opening, p.closing]), [['2026-12-04', '0', '7'], ['2026-12-05', '7', '2'], ['2026-12-06', '2', '2']]);
  assert.equal(h.state.refreshed.at(-1).closing, '2'); // Existing LPJ latest-ending selection, modeled only.
});

test('S03 later replenishment cannot excuse an earlier negative; next baseline excludes unrelated deficit', async () => {
  const h = await managedSaveHarness();
  h.stockFixture.history = [{ day: '2026-12-04', net: '10' }, { day: '2026-12-05', net: '-9' }, { day: '2026-12-06', net: '20' }];
  const bad = await h.save(3); assert.equal(bad.status, 400); assert.equal((await bad.json()).data.date, '2026-12-05');
  h.stockFixture.history = [{ day: '2026-12-03', net: '10' }, { day: '2026-12-05', reset: '0', net: '-100' }];
  assert.equal((await h.save(3)).status, 201); assert.deepEqual(h.state.refreshed.map(p => p.day), ['2026-12-04']);
  assert.equal(h.state.refreshed[0].opening, '10');
});

test('S03 exact UOM and fractional signed balance preserve precision; resets inside multi-date changes clear earlier impact', async () => {
  const f = offlineStock(); f.defaultOpening = '0';
  f.history = [{ day: '2026-12-04', net: '0.3', uom: 'EA' }, { day: '2026-12-04', net: '100', uom: 'BOX' }, { day: '2026-12-05', reset: '1', uom: 'EA' }];
  const c = { itemType: 'HIBE-T', itemCode: 'A', itemName: 'A', uom: 'EA', date: new Date('2026-12-04'), deduction: '0.1' };
  const plan = await stock.planOutgoingStock({ $queryRaw: f.query } as never, 1370, [c, { ...c, date: new Date('2026-12-05'), deduction: '0.8' }]);
  assert.deepEqual(plan.map(p => [p.opening, p.closing]), [['0', '0.2'], ['1', '0.2']]);
  await assert.rejects(stock.planOutgoingStock({ $queryRaw: f.query } as never, 1370, [{ ...c, deduction: '0.4' }]), stock.OutStockError);
});

async function managedEditHarness(persisted = '10') {
  const f = fixture(); f.items[1].qty = new Prisma.Decimal(persisted);
  const history = offlineStock(); history.defaultOpening = '0';
  const state = { writes: 0, refresh: [] as any[] };
  f.db.outgoing_goods.findFirst = async () => ({ ...f.header, items: f.items.map(i => ({ ...i, qty: new Prisma.Decimal(10) })) }); // Deliberately stale outer read.
  const query = f.tx.$queryRaw;
  f.tx.$queryRaw = async (q: any, ...args: any[]) => {
    if ((q.sql ?? '').includes('capital_goods_outgoing_controls') && q.values.includes('2026-12-04')) return [];
    return (q.sql ?? '').includes('WITH requested') || (q.sql ?? '').includes('SELECT count(*)::int AS refreshed') ? history.query(q) : query(q, ...args);
  };
  f.tx.$executeRaw = async (q: any) => {
    if ((q.sql ?? '').includes('UPDATE stock_daily_snapshot')) {
      if (history.failRefresh) throw Error('synthetic refresh failure');
      const plan = JSON.parse(q.values[0]); state.refresh.push(...plan); return plan.length;
    }
    if ((Array.isArray(q) ? q.join('') : q.sql ?? '').includes('SET version = version + 1')) f.control.version++;
    return 1;
  };
  f.tx.outgoing_goods.update = async () => { state.writes++; return f.header; };
  f.tx.outgoing_good_items.update = async ({ where, data }: any) => { assert.equal(where.id, 2); state.writes++; f.items[1].qty = data.qty; return f.items[1]; };
  f.db.$transaction = async (fn: any) => {
    const before = { qty: f.items[1].qty, version: f.control.version, writes: state.writes, refresh: [...state.refresh] };
    try { return await fn(f.tx); } catch (e) { f.items[1].qty = before.qty; f.control.version = before.version; state.writes = before.writes; state.refresh = before.refresh; throw e; }
  };
  const route = loadRoute('app/api/customs/capital-goods-transactions/[id]/route.ts', {
    '@/lib/capital-goods-outgoing/stock': stock, '@/lib/capital-goods-outgoing/contracts': { ...contracts, authorize: async () => actor },
    '@/lib/capital-goods-outgoing/lifecycle': await import('../lib/capital-goods-outgoing/lifecycle'),
    'next/server': { NextResponse }, '@/lib/prisma': { prisma: f.db }, '@prisma/client': { Prisma },
    '@/lib/api-auth': { checkAuth: async () => ({ authenticated: true, session: { user: {} } }) },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }) },
    '@/lib/log-activity': { logActivity: async () => undefined },
    '@/lib/utils/stock-checker': { checkStockAvailability: async () => { throw Error('managed must not use legacy snapshot check'); } },
    '@/lib/validators/constants/customs-document-types': { OUTGOING_CUSTOMS_TYPES: ['BC27'] },
  });
  return { f, history, state, put: (qty: number, overrides = {}) => route.PUT(new Request('https://offline.invalid/edit', { method: 'PUT', body: JSON.stringify({ outgoing_date: scope.date, reference: scope.reference, version: 1, itemId: 2, qty, amount: 5, currency: 'IDR', ...overrides }) }), { params: Promise.resolve({ id: 'OUT-7-MACHINE-2-1' }) }) };
}

test('S04 Edit 10 to 15 applies only delta 5; zero residual rejects atomically', async () => {
  for (const residual of [0, 5]) {
    const h = await managedEditHarness(); h.history.history = [{ day: scope.date, net: String(residual) }];
    const r = await h.put(15); assert.equal(r.status, residual === 5 ? 200 : 400);
    assert.equal(h.f.items[1].qty.toString(), residual === 5 ? '15' : '10');
    assert.equal(h.f.control.version, residual === 5 ? 2 : 1);
    assert.equal(h.state.refresh.length, residual === 5 ? 1 : 0);
    if (residual === 5) assert.equal(h.state.refresh[0].closing, '0');
  }
});

test('S04 persisted child wins over stale pre-read; stale tuple/version/child cannot bypass checks', async () => {
  const h = await managedEditHarness('12'); h.history.history = [{ day: scope.date, net: '3' }];
  assert.equal((await h.put(15)).status, 200); assert.equal(h.state.refresh[0].closing, '0'); // Delta 3, not stale delta 5.
  assert.equal((await h.put(15)).status, 409); assert.equal(h.state.writes, 2);
  const missing = await managedEditHarness(); missing.f.tx.$queryRaw = async () => [];
  assert.equal((await missing.put(15)).status, 409); assert.equal(missing.state.writes, 0);
  for (const overrides of [{ itemId: 99 }, { reference: 'wrong' }, { outgoing_date: '2026-12-04' }]) {
    const other = await managedEditHarness(); assert.notEqual((await other.put(15, overrides)).status, 200); assert.equal(other.state.writes, 0);
  }
});

test('S04/S06 decrease keeps existing deficit behavior; unchanged makes no stock query or refresh', async () => {
  for (const qty of [9, 10]) {
    const h = await managedEditHarness(); h.history.history = [{ day: scope.date, net: '-20' }, { day: '2026-12-06', snapshot: true }];
    assert.equal((await h.put(qty)).status, 200);
    if (qty === 9) assert.deepEqual(h.state.refresh.map(p => p.closing), ['-19', '-19']);
    else { assert.equal(h.history.queries.length, 0); assert.equal(h.state.refresh.length, 0); }
  }
});

async function managedImportHarness(items: any[], docDate = '2026-12-04') {
  const h = saveHarness(); h.stockFixture.defaultOpening = '0';
  const workbook: any = { docType: '27', ppkekNumber: 'PP', docNumber: 'OFFLINE', docDate, regDate: docDate, currency: 'IDR', recipientName: 'Recipient', items };
  Object.assign(h.imports, { zod: await import('zod'), '@/lib/ceisa40ExcelParser': { parseCeisa40Excel: async () => workbook, validateParsedData: () => [] }, '@/lib/scrap-validation': await import('../lib/scrap-validation'), '@/lib/scrap-document-number': await import('../lib/scrap-document-number') });
  const route = loadRoute('app/api/customs/import-ceisa-excel/route.ts', h.imports);
  const values: any = { transactionType: 'CAPITAL_GOODS', direction: 'OUT', itemType: 'HIBE-M', workflow: repository.localWorkflow, saveKey, file: { name: 'synthetic.xlsx', arrayBuffer: async () => new ArrayBuffer(1) } };
  return { ...h, run: () => route.POST({ formData: async () => ({ get: (key: string) => values[key] ?? null }) }) };
}
const importLine = (quantity: number, unit = 'EA', itemCode = 'A') => ({ quantity, unit, itemCode, itemName: 'Item', valueAmount: 1, incomingPpkekNumbers: [] });

test('S05 repeated CEISA identities aggregate while multiple UOMs remain isolated', async () => {
  for (const ea of [6, 4]) {
    const h = await managedImportHarness([importLine(2), importLine(3), importLine(1, 'BOX')]);
    h.stockFixture.history = [{ day: '2026-12-04', net: String(ea), uom: 'EA' }, { day: '2026-12-04', net: '2', uom: 'BOX' }];
    const r = await h.run(); assert.equal(r.status, ea === 6 ? 201 : 400);
    if (ea === 6) { assert.equal(h.state.items.length, 3); assert.equal(h.state.headers.length, 1); assert.deepEqual(h.state.refreshed.map(p => [p.uom, p.closing]), [['EA', '1'], ['BOX', '1']]); }
    else assert.deepEqual(unchanged(h), { headers: 0, items: 0, keys: 0, snapshots: 0 });
    assert.equal(h.stockFixture.queries[0].input.length, 2);
  }
});

test('S06 calculation failure rolls back Save, changed Edit, and all import lines/control', async () => {
  const save = await managedSaveHarness(); save.stockFixture.defaultOpening = '100'; save.stockFixture.failRefresh = true;
  assert.equal((await save.save(1)).status, 500); assert.deepEqual(unchanged(save), { headers: 0, items: 0, keys: 0, snapshots: 0 });
  const edit = await managedEditHarness(); edit.history.defaultOpening = '100'; edit.history.failRefresh = true;
  assert.equal((await edit.put(15)).status, 500); assert.equal(edit.f.items[1].qty.toString(), '10'); assert.equal(edit.f.control.version, 1); assert.equal(edit.state.writes, 0);
  const imp = await managedImportHarness([importLine(1), importLine(2, 'BOX')]); imp.stockFixture.defaultOpening = '100'; imp.stockFixture.failRefresh = true;
  assert.equal((await imp.run()).status, 500); assert.deepEqual(unchanged(imp), { headers: 0, items: 0, keys: 0, snapshots: 0 });
  await assert.rejects(stock.refreshOutgoingStock({ $queryRaw: async () => [{ refreshed: 1 }], $executeRaw: async () => 0 } as never, 1370,
    [{ itemType: 'HIBE-T', itemCode: 'A', itemName: 'A', uom: 'EA', day: '2026-12-04', deduction: '1', opening: '2', closing: '1', net: '-1' }]), /mismatch/);
});

test('S08 200 repeated import lines/two identities and years of backdate use one source and two refresh statements', async () => {
  const h = await managedImportHarness(Array.from({ length: 200 }, (_, i) => importLine(1, i % 2 ? 'EA' : 'BOX')), '2020-01-01');
  h.stockFixture.history = [{ day: '2020-01-01', net: '200' }, { day: '2026-12-05', net: '-50' }, { day: '2026-12-06', snapshot: true }];
  assert.equal((await h.run()).status, 201);
  assert.equal(h.stockFixture.queries.length, 2); // Source and upsert batch; update is the third stock statement.
  assert.equal(h.stockFixture.queries[0].input.length, 2);
  assert.equal(h.stockFixture.queries[1].input.length, 6); // Three event dates per identity, no calendar-day loop.
  assert.equal(h.state.items.length, 200); assert.equal(h.state.snapshots, 6);
  const sql = h.stockFixture.queries[0].sql;
  for (const table of ['incoming_good_items', 'outgoing_good_items', 'material_usage_items', 'production_output_items', 'adjustment_items', 'beginning_balances', 'stock_daily_snapshot']) assert.ok(sql.includes(table));
  assert.match(sql, /sum\(net\)/); assert.match(sql, /balance_date > r.last_day/); assert.match(sql, /snapshot_date < r.end_day/);
  assert.doesNotMatch(sql, /generate_series|SELECT closing_balance/);
});


test('S07 missing stock evidence fails closed without fallback; zero change needs no database', async () => {
  const c = { itemType: 'HIBE-T', itemCode: 'A', itemName: 'Item', uom: 'EA', date: new Date('2026-12-04'), deduction: '1' };
  let reads = 0;
  const db = { $queryRaw: async () => { reads++; return []; } } as never;
  await assert.rejects(stock.planOutgoingStock(db, 1370, [c]), /history unavailable/);
  assert.equal(reads, 1);
  assert.deepEqual(await stock.planOutgoingStock({} as never, 1370, [{ ...c, deduction: '0' }]), []);
  await assert.rejects(stock.planOutgoingStock(db, 1370, [{ ...c, uom: '' }]), /identity/);
  assert.equal(reads, 1);
});

test('managed manual evidence is trimmed, independent of FO/invoice, required and control-free; legacy blank fallback remains', async () => {
  const { z } = await import('zod');
  for (const evidence of [undefined, null, '', '   ', 'x'.repeat(51), 'bad\nnumber', 42]) {
    const h = saveHarness(); h.imports.zod = { z };
    const route = loadRoute('app/api/customs/capital-goods-transactions/out/route.ts', h.imports);
    const response = await route.POST(manualRequest({ ...manualInput(), outgoingEvidenceNumber: evidence }));
    assert.equal(response.status, 400); assert.equal((await response.json()).code, 'INVALID_EVIDENCE_NUMBER');
    assert.equal(h.state.headers.length, 0); assert.equal(h.state.snapshots, 0);
  }
  const h = saveHarness(); h.imports.zod = { z };
  const route = loadRoute('app/api/customs/capital-goods-transactions/out/route.ts', h.imports);
  assert.equal((await route.POST(manualRequest({ ...manualInput(), outgoingEvidenceNumber: '  SURAT-JALAN  ' }))).status, 201);
  const header = h.state.headers[0];
  assert.equal(header.wms_id, scope.reference); assert.equal(header.outgoing_evidence_number, 'SURAT-JALAN');
  assert.notEqual(header.invoice_number, header.wms_id); assert.notEqual(header.invoice_number, header.outgoing_evidence_number);
  const { workflow, saveKey: key, ...legacy } = manualInput();
  assert.equal((await route.POST(manualRequest({ ...legacy, outgoingEvidenceNumber: '' }))).status, 201);
  assert.equal(h.state.headers[1].outgoing_evidence_number, h.state.headers[1].wms_id);
});

test('evidence-only header edit persists/read-backs independently, skips stock, and respects current version and finalization', async () => {
  const h = await managedEditHarness();
  h.f.tx.outgoing_goods.update = async ({ data }: any) => { Object.assign(h.f.header, data); return h.f.header; };
  assert.equal((await h.put(10, { outgoingEvidenceNumber: '  NEW-EVIDENCE  ' })).status, 200);
  assert.equal(repository.sourceInput({ header: h.f.header, items: h.f.items, control: h.f.control }).outgoing_evidence_number, 'NEW-EVIDENCE');
  assert.equal(h.f.header.wms_id, scope.reference); assert.equal(h.f.header.invoice_number, 'INV');
  assert.equal(h.history.queries.length, 0); assert.equal(h.state.refresh.length, 0);
  assert.equal((await h.put(10, { outgoingEvidenceNumber: 'STALE' })).status, 409);
  for (const state of ['SEZ', 'BZ', 'FROZEN']) {
    const locked = await managedEditHarness();
    if (state === 'FROZEN') locked.f.control.send_state = state; else locked.f.control.lock_kind = state;
    assert.equal((await locked.put(10, { outgoingEvidenceNumber: 'LOCKED' })).status, 409);
    assert.equal(locked.state.writes, 0); assert.equal(locked.f.header.outgoing_evidence_number, 'EVIDENCE');
  }
  for (const evidence of ['', 'x'.repeat(51), 'bad\nnumber']) {
    const invalid = await managedEditHarness();
    assert.equal((await invalid.put(10, { outgoingEvidenceNumber: evidence })).status, 400);
    assert.equal(invalid.f.control.version, 1); assert.equal(invalid.state.writes, 0);
  }
});

test('DATE range uses explicit calendar parameters for both count/page and mixed IN/OUT, independent of creation date', async () => {
  const rows = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'].flatMap(day => ['IN', 'OUT'].map((type, n) => ({
    id: n + 1, transaction_type: type, wms_id: `${type}-${day}`, source_item_id: n + 10,
    company_code: 1370, doc_date: day, transaction_date: day, sort_date: day, created_at: '2026-12-06T23:59:59Z', item_code: 'M',
  })));
  for (const [start, end, expected] of [['2026-12-03','2026-12-03',2], ['2026-12-02','2026-12-03',4], ['2026-12-03','2026-12-04',4], ['2026-12-04','2026-12-04',2]]) {
    const queries: any[] = [];
    const route = loadRoute('app/api/customs/capital-goods-transactions/route.ts', {
      'next/server': { NextResponse }, '@/lib/prisma': { prisma: { $queryRawUnsafe: async (sql: string, ...params: any[]) => {
        queries.push({ sql, params }); assert.deepEqual(params.slice(0,4), [1370, '%M%', start, end]);
        for (const col of ['ig.incoming_date', 'og.outgoing_date']) {
          assert.ok(sql.includes(`${col} >= $3::date`)); assert.ok(sql.includes(`${col} <= $4::date`));
        }
        assert.doesNotMatch(sql, /created_at\s*[<>]=|DATE\(ig\.|DATE\(og\./);
        const filtered = rows.filter(r => r.doc_date >= params[2] && r.doc_date <= params[3]);
        return sql.includes('COUNT(*)') ? [{ total: BigInt(filtered.length) }] : filtered.slice(params[5], params[5] + params[4]);
      } } },
      '@/lib/api-auth': { checkAuth: async () => ({ authenticated: true, session: { user: {} } }) },
      '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }) },
      '@/lib/bigint-serializer': { serializeBigInt: (v: any) => v },
      '@/lib/customs/reporting-uom': { loadReportingUomLookup: async () => () => 'PCE' },
    });
    const response = await route.GET(new Request(`https://offline.invalid/list?startDate=${start}&endDate=${end}&search=M&page=1&pageSize=10`));
    assert.equal(response.status, 200); const body = await response.json();
    assert.equal(body.data.length, expected); assert.equal(body.pagination.totalRecords, expected);
    assert.equal(queries.length, 2); assert.deepEqual(queries[1].params.slice(-2), [10,0]);
    if (start === end) assert.ok(body.data.every((r: any) => r.docDate === start));
  }
  // DATE has no time component: Jakarta midnight is the prior UTC day at 17:00.
  const jakartaDay = (instant: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date(instant));
  assert.equal(jakartaDay('2026-12-02T16:59:59.999Z'), '2026-12-02');
  assert.equal(jakartaDay('2026-12-02T17:00:00.000Z'), '2026-12-03');
  assert.equal(jakartaDay('2026-12-03T16:59:59.999Z'), '2026-12-03');
  assert.equal(jakartaDay('2026-12-03T17:00:00.000Z'), '2026-12-04');
});

test('four converter paths serialize WMS identity rather than deliberately different evidence/invoice', async () => {
  const queries: string[] = [];
  const db: any = { $queryRawUnsafe: async (sql: string) => { queries.push(sql); return [{ id: 7, wms_id: 'DOCUMENT-WMS', doc_number: 'DELIVERY-EVIDENCE', invoice_number: 'INVOICE-DIFFERENT',
    doc_date: new Date(scope.date), reg_date: new Date(scope.date), company_code: 1370, company_name: 'Company', shipper_name: 'Supplier', recipient_name: 'Recipient',
    is_non_facility: true, type_code: 'HIBE-M', item_code: 'M', item_name: 'Machine', unit: 'PCS', quantity: 1, value_amount: 2 }]; },
    insw_uom_mapping: { findMany: async () => [{ wms_uom: 'PCS', insw_uom: 'PCE', is_active: true }] } };
  const converter = new INSWIntegrationService('offline', 'offline', true, db);
  for (const [name, activity, convert] of [
    ['regular IN','30', () => converter.convertPemasukanToINSW(1370,[7])],
    ['regular OUT','31', () => converter.convertPengeluaranToINSWByIds(1370,[7])],
    ['CG IN','30', () => converter.convertPemasukanToINSW(1370,[7],scope.date)],
    ['CG OUT','31', () => converter.convertCapitalGoodsOutToINSWByWmsIds(1370,['DOCUMENT-WMS'],{ id: 7, date: scope.date })],
  ] as const) {
    const payload = JSON.parse(JSON.stringify(await convert()));
    assert.equal(String(payload.data[0].kdKegiatan), activity, name);
    assert.equal(payload.data[0].dokumenKegiatan[0].nomorDokKegiatan, 'DOCUMENT-WMS', name);
    assert.ok(!JSON.stringify(payload).includes('INVOICE-DIFFERENT'));
  }
  assert.equal(queries.length, 4);
  assert.match(queries[2], /doc_date = \$3::date/); assert.match(queries[3], /id = \$3 AND doc_date = \$4::date/);
});
