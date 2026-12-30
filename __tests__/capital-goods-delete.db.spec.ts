import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { deleteErrorResponse, deleteItems, previewDelete } from '../lib/capital-goods-delete/service';
import { isLegacyManualReference, type Direction } from '../lib/capital-goods-delete/contracts';
import { resolveMenuGrants, resolveOperatorGrants } from '../lib/menu-auth';
import { planOutgoingStock, refreshOutgoingStock } from '../lib/capital-goods-outgoing/stock';
import { statusBatch as outgoingStatus } from '../lib/capital-goods-outgoing/status';
import { statusBatch as incomingStatus } from '../lib/capital-goods-incoming/status';
import type { OutgoingDTO } from '../lib/capital-goods-outgoing/contracts';
import type { Actor, Scope } from '../lib/capital-goods-incoming/contracts';

/** PostgreSQL behavior. Runs only against a disposable local clone named uji_*:
 * CG_DELETE_TEST_DATABASE_URL=postgresql://.../uji_cg_delete node --import tsx --test __tests__/capital-goods-delete.db.spec.ts */
const url = process.env.CG_DELETE_TEST_DATABASE_URL ?? '';
const enabled = /@(localhost|127\.0\.0\.1):\d+\/uji_\w+(\?|$)/.test(url);
const skip = enabled ? false : 'CG_DELETE_TEST_DATABASE_URL is not a local uji_* database';
const db = new PrismaClient({ datasources: { db: { url: enabled ? url : 'postgresql://unused@localhost:1/unused' } } });
const run = Date.now().toString(36).toUpperCase();
let sequence = 0;
const grants = { canView: true, canCreate: false, canEdit: false, canDelete: true, canSend: false };
const actorFor = (company: number): Actor => ({ company, user: 'delete-test', grants });
const day = '2026-12-10';

before(() => {
  process.env.CG_IN_CUTOVER_VERIFIED = 'guards-drained-history-acl-uat';
  process.env.CG_IN_ENABLED_COMPANIES = '1310,1370,1380';
});
after(() => db.$disconnect());

type Line = { code: string; qty: number; name?: string; type?: string; ppkek?: string[] };
type Options = { company?: number; date?: string; control?: boolean; reference?: string; ppkek?: string; lock?: boolean; stock?: 'COMPLETE' | 'PENDING' };
/** Inserts a document and its stock through the same snapshot functions as the application. */
async function make(direction: Direction, lines: Line[], o: Options = {}): Promise<{ scope: Scope; ids: number[] }> {
  const { company = 1310, date = day, control = true, ppkek = `PP-${run}-${++sequence}` } = o;
  const reference = o.reference ?? `T${direction}-${run}-${++sequence}`;
  const common = { wms_id: reference, company_code: company, owner: company, ppkek_number: ppkek, timestamp: new Date() };
  const on = new Date(date);
  return db.$transaction(async tx => {
    const { id } = direction === 'IN'
      ? await tx.incoming_goods.create({ data: { ...common, incoming_evidence_number: 'EV', incoming_date: on, shipper_name: 'S' } })
      : await tx.outgoing_goods.create({ data: { ...common, outgoing_evidence_number: 'EV', outgoing_date: on, invoice_number: 'I', invoice_date: on, recipient_name: 'R' } });
    const plan = await planOutgoingStock(tx, company, lines.filter(l => !l.type).map(l => ({ itemType: 'HIBE-M', itemCode: l.code, itemName: l.name ?? 'Machine', uom: 'PCS', date: on, deduction: direction === 'IN' ? -l.qty : l.qty })));
    const ids: number[] = [];
    for (const l of lines) {
      const item = { item_type: l.type ?? 'HIBE-M', item_code: l.code, item_name: l.name ?? 'Machine', uom: 'PCS', qty: l.qty, currency: 'USD' as const, amount: 1 };
      ids.push((direction === 'IN'
        ? await tx.incoming_good_items.create({ data: { ...item, incoming_good_id: id, incoming_good_company: company, incoming_good_date: on } })
        : await tx.outgoing_good_items.create({ data: { ...item, outgoing_good_id: id, outgoing_good_company: company, outgoing_good_date: on, incoming_ppkek_numbers: l.ppkek ?? [] } })).id);
    }
    await refreshOutgoingStock(tx, company, plan);
    if (control && direction === 'IN') await tx.capital_goods_incoming_controls.create({ data: { company_code: company, incoming_good_id: id, incoming_date: on, wms_id: reference, created_by: 't', updated_by: 't',
      stock_state: o.stock ?? 'COMPLETE', remaining_keys: [], ...(o.lock ? { lock_kind: 'BZ', locked_by: 't', locked_at: new Date(), locked_version: 1 } : {}) } });
    if (control && direction === 'OUT') await tx.capital_goods_outgoing_controls.create({ data: { company_code: company, outgoing_good_id: id, outgoing_date: on, wms_id: reference, save_key: crypto.randomUUID(), created_by: 't', updated_by: 't',
      ...(o.lock ? { lock_kind: 'BZ', locked_by: 't', locked_at: new Date(), locked_version: 1 } : {}) } });
    return { scope: { company, id, date, reference }, ids };
  }, { timeout: 30000 });
}
const code = (name: string) => `${name}-${run}`;
const closing = async (item: string, date: string, company = 1310) => {
  const row = await db.stock_daily_snapshot.findFirst({ where: { company_code: company, item_code: item, snapshot_date: { lte: new Date(date) } }, orderBy: { snapshot_date: 'desc' } });
  return row ? Number(row.closing_balance) : null;
};
const active = async (direction: Direction, scope: Scope) => direction === 'IN'
  ? { header: await db.incoming_goods.count({ where: { id: scope.id, deleted_at: null } }), items: await db.incoming_good_items.count({ where: { incoming_good_id: scope.id, deleted_at: null } }) }
  : { header: await db.outgoing_goods.count({ where: { id: scope.id, deleted_at: null } }), items: await db.outgoing_good_items.count({ where: { outgoing_good_id: scope.id, deleted_at: null } }) };
const remove = (direction: Direction, d: { scope: Scope }, ids: number[], version: unknown = 1) => deleteItems(db, actorFor(d.scope.company), direction, d.scope, version, ids);
const rejects = (promise: Promise<unknown>, expected: string) => assert.rejects(promise, (e: { code?: string }) => { assert.equal(e.code, expected); return true; });

test('legacy manual references match only iMAPS generators', () => {
  for (const [d, r] of [['IN', 'CAPITAL-IN-1764900000000-0042'], ['OUT', 'HIBE-M-OUT-1764900000000-0042'], ['OUT', 'CG-1764900000000'], ['OUT', 'CG-IMPORT-1764900000000-a']] as const) assert.equal(isLegacyManualReference(d, r), true, r);
  for (const r of ['AMI0126042000001-01', 'FI-1370-261210-001', 'CG-1', 'SCRAP-IN-1764900000000-0042', '']) for (const d of ['IN', 'OUT'] as const) assert.equal(isLegacyManualReference(d, r), false, r);
});

test('partial IN delete keeps the other item, then deleting the rest removes the document; reference stays reserved', { skip }, async () => {
  const [a, b] = [code('PART-A'), code('PART-B')];
  const d = await make('IN', [{ code: a, qty: 5 }, { code: b, qty: 3 }]);
  const preview = await previewDelete(db, actorFor(1310), 'IN', d.scope);
  assert.equal(preview.blocked, null); assert.equal(preview.version, 1); assert.deepEqual(preview.items.map(i => i.id), d.ids);
  const first = await remove('IN', d, [d.ids[0]]);
  assert.equal(first.documentDeleted, false); assert.equal(first.version, 2);
  assert.deepEqual(await active('IN', d.scope), { header: 1, items: 1 });
  assert.equal(await closing(a, day), 0); assert.equal(await closing(b, day), 3);
  const status = await incomingStatus(db, { ...actorFor(1310), grants: { ...grants, canEdit: true } }, [d.scope]);
  const receipt = status.receipts[0]; assert.ok(receipt.owned);
  assert.equal(receipt.version, 2); assert.equal(receipt.receipt.items.length, 1); assert.equal(receipt.actions.delete, true); assert.equal(receipt.actions.edit, true);
  await rejects(remove('IN', d, [d.ids[1]], 1), 'DOCUMENT_CHANGED');
  assert.equal((await remove('IN', d, [d.ids[1]], 2)).documentDeleted, true);
  assert.deepEqual(await active('IN', d.scope), { header: 0, items: 0 }); assert.equal(await closing(b, day), 0);
  assert.equal(await db.capital_goods_incoming_controls.count({ where: { wms_id: d.scope.reference } }), 1);
  await rejects(remove('IN', d, [d.ids[1]], 3), 'DOCUMENT_NOT_FOUND');
});

test('IN whose stock was used later is refused without any change; allowed after its OUT is deleted', { skip }, async () => {
  const item = code('USED');
  const incoming = await make('IN', [{ code: item, qty: 5 }]);
  const outgoing = await make('OUT', [{ code: item, qty: 2 }], { date: '2026-12-15' });
  const refused = await remove('IN', incoming, incoming.ids).then(() => assert.fail('must be refused'), e => e);
  assert.equal(refused.code, 'STOCK_ALREADY_USED');
  const response = deleteErrorResponse(refused); assert.equal(response.status, 409);
  assert.match((await response.json()).message, /2026-12-15 would become -2/);
  assert.deepEqual(await active('IN', incoming.scope), { header: 1, items: 1 }); assert.equal(await closing(item, '2026-12-15'), 3);
  assert.equal((await db.capital_goods_incoming_controls.findFirstOrThrow({ where: { wms_id: incoming.scope.reference } })).version, 1);
  await remove('OUT', outgoing, outgoing.ids); assert.equal(await closing(item, '2026-12-15'), 5);
  await remove('IN', incoming, incoming.ids); assert.equal(await closing(item, '2026-12-15'), 0);
});

test('OUT partial delete returns stock on every later date', { skip }, async () => {
  const [a, b] = [code('OUT-A'), code('OUT-B')];
  await make('IN', [{ code: a, qty: 10 }, { code: b, qty: 10 }], { date: '2026-12-01' });
  const d = await make('OUT', [{ code: a, qty: 4 }, { code: b, qty: 1 }]);
  await make('OUT', [{ code: a, qty: 1 }], { date: '2026-12-20' });
  assert.equal(await closing(a, '2026-12-20'), 5);
  assert.equal((await remove('OUT', d, [d.ids[0]])).documentDeleted, false);
  assert.equal(await closing(a, day), 10); assert.equal(await closing(a, '2026-12-20'), 9); assert.equal(await closing(b, day), 9);
  const next = (await outgoingStatus(db, actorFor(1310), [d.scope])).transactions[0] as OutgoingDTO; assert.equal(next.owned, true);
  assert.equal(next.version, 2); assert.equal(next.document.items.length, 1); assert.deepEqual(next.actions, { edit: false, delete: true, send: false, submit: false });
});

test('an OUT that names the receipt PPKEK blocks its deletion even when other stock is sufficient', { skip }, async () => {
  const item = code('LINK'); const ppkek = `LINK-${run}`;
  await make('IN', [{ code: item, qty: 50 }], { date: '2026-12-01' });
  const d = await make('IN', [{ code: item, qty: 5 }], { ppkek });
  const out = await make('OUT', [{ code: item, qty: 1, ppkek: [ppkek] }], { date: '2026-12-15' });
  await rejects(remove('IN', d, d.ids), 'REFERENCED_BY_OUTGOING');
  await remove('OUT', out, out.ids); assert.equal((await remove('IN', d, d.ids)).documentDeleted, true);
  // HCI stores "-" as PPKEK: a placeholder is not a link between documents.
  const dash = await make('IN', [{ code: item, qty: 5 }], { ppkek: '-' });
  await make('OUT', [{ code: item, qty: 1, ppkek: ['-'] }], { date: '2026-12-15' });
  assert.equal((await remove('IN', dash, dash.ids)).documentDeleted, true);
});

test('locked, pending stock, WMS, mixed-item and history documents are blocked in preview and delete', { skip }, async () => {
  const legacy = () => `CAPITAL-IN-${Date.now()}-${String(++sequence).padStart(4, '0')}`;
  const history = legacy();
  const activity = await db.activity_logs.create({ data: { action: 'TEST', description: 'test', status: 'success' } });
  await db.wms_transmission_logs.create({ data: { activity_log_id: activity.id, action: 'WMS_PROCESS_INCOMING_GOODS', wms_id: history, company_code: 1310, transmission_status: 'SUCCESS', summary: 'test', expires_at: new Date() } });
  const outHistory = `CG-${Date.now()}`;
  await db.insw_tracking_log.create({ data: { transaction_type: 'outgoing', wms_id: outHistory, company_code: 1370, insw_status: 'SUCCESS' } });
  await make('IN', [{ code: code('BLOCK'), qty: 9 }], { company: 1370, date: '2026-12-01' });
  const cases: [Direction, Awaited<ReturnType<typeof make>>, string][] = [
    ['IN', await make('IN', [{ code: code('BLOCK'), qty: 1 }], { lock: true }), 'DOCUMENT_LOCKED'],
    ['IN', await make('IN', [{ code: code('BLOCK'), qty: 1 }], { control: false, reference: `AMI-${run}` }), 'NOT_MANUAL_INPUT'],
    ['IN', await make('IN', [{ code: code('BLOCK'), qty: 1 }, { code: code('MIX'), qty: 1, type: 'ROH' }], { control: false, reference: legacy() }), 'NOT_MANUAL_INPUT'],
    ['IN', await make('IN', [{ code: code('BLOCK'), qty: 1 }], { control: false, reference: history }), 'DELIVERY_HISTORY_EXISTS'],
    ['OUT', await make('OUT', [{ code: code('BLOCK'), qty: 1 }], { company: 1370, control: false, reference: outHistory }), 'DELIVERY_HISTORY_EXISTS'],
    ['IN', await make('IN', [{ code: code('BLOCK'), qty: 1 }], { stock: 'PENDING' }), 'STOCK_NOT_READY'],
  ];
  for (const [direction, d, expected] of cases) {
    const preview = await previewDelete(db, actorFor(d.scope.company), direction, d.scope);
    assert.equal(preview.blocked, expected); assert.ok(preview.message);
    const stored = await active(direction, d.scope);
    await rejects(remove(direction, d, [d.ids[0]]), expected);
    assert.deepEqual(await active(direction, d.scope), stored);
  }
});

test('legacy manual documents without a control can be deleted', { skip }, async () => {
  const item = code('LEGACY');
  const d = await make('IN', [{ code: item, qty: 2 }], { control: false, reference: `CAPITAL-IN-${Date.now()}-9999` });
  assert.equal((await previewDelete(db, actorFor(1310), 'IN', d.scope)).version, null);
  const result = await remove('IN', d, d.ids, null); assert.equal(result.documentDeleted, true); assert.equal(result.version, null);
  assert.equal(await closing(item, day), 0);
});

test('permission, company, selection and concurrency are enforced', { skip }, async () => {
  const d = await make('IN', [{ code: code('GUARD'), qty: 5 }, { code: code('GUARD2'), qty: 5 }]);
  await rejects(deleteItems(db, { ...actorFor(1310), grants: { ...grants, canDelete: false, canEdit: true } }, 'IN', d.scope, 1, d.ids), 'FORBIDDEN');
  await rejects(previewDelete(db, { ...actorFor(1310), grants: { ...grants, canDelete: false } }, 'IN', d.scope), 'FORBIDDEN');
  await rejects(deleteItems(db, actorFor(1370), 'IN', d.scope, 1, d.ids), 'FORBIDDEN');
  for (const ids of [[], ['1'], [0], null]) await rejects(deleteItems(db, actorFor(1310), 'IN', d.scope, 1, ids), 'SELECT_ITEMS');
  await rejects(remove('IN', d, [d.ids[0], 2147483000]), 'ITEMS_CHANGED');
  await rejects(remove('IN', d, d.ids, null), 'EXPECTED_VERSION_REQUIRED');
  await rejects(remove('IN', { scope: { ...d.scope, reference: 'OTHER' } }, d.ids), 'DOCUMENT_NOT_FOUND');
  const results = await Promise.allSettled([remove('IN', d, [d.ids[0]]), remove('IN', d, [d.ids[1]])]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason.code, 'DOCUMENT_CHANGED');
  assert.deepEqual(await active('IN', d.scope), { header: 1, items: 1 });
});

test('SEND is stored and resolved separately from EDIT; ADMIN keeps full access', { skip }, async () => {
  const user = await db.users.create({ data: { username: `send-${run}`, email: `send-${run}@test.invalid`, password: 'x', full_name: 'Send', company_code: 1370 } });
  const path = '/customs/capital-goods-transactions';
  const menu = await db.menus.findFirstOrThrow({ where: { menu_path: path } });
  const session = (role: string) => ({ user: { id: user.id, role } }) as Parameters<typeof resolveMenuGrants>[0];
  const access = await db.user_access_menus.create({ data: { user_id: user.id, menu_id: menu.id, can_view: true, can_edit: true } });
  if (menu.parent_id) await db.user_access_menus.create({ data: { user_id: user.id, menu_id: menu.parent_id, can_view: true } });
  assert.deepEqual(await resolveMenuGrants(session('USER'), path, db), { canView: true, canCreate: false, canEdit: true, canDelete: false, canSend: false });
  await db.user_access_menus.update({ where: { id: access.id }, data: { can_send: true, can_edit: false } });
  assert.deepEqual(await resolveMenuGrants(session('USER'), path, db), { canView: true, canCreate: false, canEdit: false, canDelete: false, canSend: true });
  assert.equal((await resolveMenuGrants(session('ADMIN'), path, db)).canSend, true);
  assert.equal((await resolveOperatorGrants(session('SUPER_ADMIN'), path)).canSend, true);
  await db.users.delete({ where: { id: user.id } });
});

test('deleted items leave the mutation and incoming reports', { skip }, async () => {
  const [gone, kept] = [code('RPT-A'), code('RPT-B')];
  const d = await make('IN', [{ code: gone, qty: 5 }, { code: kept, qty: 3 }]);
  await remove('IN', d, [d.ids[0]]);
  const incoming = await db.$queryRaw<{ item_code: string }[]>`SELECT item_code FROM vw_laporan_pemasukan WHERE company_code = 1310 AND wms_id = ${d.scope.reference}`;
  assert.deepEqual(incoming.map(r => r.item_code), [kept]);
  const mutation = await db.$queryRaw<{ item_code: string; closing: number }[]>`SELECT item_code, closing_balance::float8 AS closing
    FROM fn_calculate_lpj_bahan_baku(ARRAY['HIBE-M','HIBE-E','HIBE-T'], '2026-12-01'::date, '2026-12-28'::date) WHERE company_code = 1310 AND item_code IN (${gone}, ${kept}) ORDER BY item_code`;
  assert.equal(mutation.find(r => r.item_code === kept)?.closing, 3);
  assert.equal(mutation.find(r => r.item_code === gone)?.closing ?? 0, 0);
});
