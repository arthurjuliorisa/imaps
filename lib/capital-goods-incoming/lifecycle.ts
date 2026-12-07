import type { PrismaClient } from '@prisma/client';
import { assertGate } from './auth';
import { fail, ReceiptError, type Actor, type ReceiptInput, type Scope } from './contracts';
import { validateReceipt, editableInput, realDate } from './validation';
import { assertNoOrphanDelivery, assertReferencesUnused, previewReferences, referenceAfter } from './namespace';
import { insertReceipts, transaction, validateMasters, readOwned, sourceInput, headerData, itemTuple, itemData } from './repository';
import { stockKeys } from './stock';
export function assertEdit(before: ReceiptInput, after: ReceiptInput) {
  const immutable = ['wms_id', 'incoming_date', 'customs_document_type', 'ppkek_number', 'customs_registration_date', 'is_non_facility'] as const;
  if (immutable.some(k => before[k] !== after[k])) fail('IMMUTABLE_RECEIPT_FIELDS', 400);
  const next = new Map(after.items.filter(i => i.id !== undefined).map(i => [i.id!, i]));
  const previous = new Set(before.items.map(i => i.id));
  if (after.items.some(i => i.id !== undefined && !previous.has(i.id))) fail('UNKNOWN_ITEM_ID', 400);
  for (const i of before.items) {
    const n = next.get(i.id!);
    if (!n || n.item_type !== i.item_type || n.item_code !== i.item_code || n.uom !== i.uom) fail('ITEM_REMOVAL_OR_REPLACEMENT', 400);
    // Fixed scale integer comparison avoids IEEE-754 loss.
    const scaled = (v: string) => BigInt(v.replace('.', '') + '0'.repeat(3 - (v.split('.')[1]?.length ?? 0)));
    if (scaled(n.qty) < scaled(i.qty)) fail('QUANTITY_DECREASE', 400);
  }
}
export function equalReceipt(a: ReceiptInput, b: ReceiptInput): boolean {
  const normalized = (v: ReceiptInput) => JSON.stringify([v.wms_id, v.incoming_date, v.owner, v.customs_document_type,
    v.ppkek_number, v.customs_registration_date, v.is_non_facility, v.incoming_evidence_number, v.invoice_number,
    v.invoice_date, v.shipper_name, [...v.items].sort((x, y) => (x.id ?? 0) - (y.id ?? 0)).map(i =>
      [i.id, i.item_type, i.item_code, i.item_name, i.hs_code, i.uom, i.qty, i.currency, i.amount])]);
  return normalized(a) === normalized(b);
}
/** Only the manual POST permits omission. Edit and Excel keep the exact-reference contract. */
export async function saveManualReceipt(db: PrismaClient, actor: Actor, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.prototype.hasOwnProperty.call(raw, 'wms_id')) {
    return saveReceipts(db, actor, [raw]);
  }
  const input = raw as Record<string, unknown>;
  // Validate all fields before SQL; this candidate is never persisted or returned.
  if (typeof input.incoming_date !== 'string' || !realDate(input.incoming_date)) fail('INVALID_RECEIPT', 400, { field: 'incoming_date' });
  const candidate = { ...input, wms_id: referenceAfter(actor.company, input.incoming_date, '0') };
  return persistReceipts(db, actor, [candidate], true);
}
export async function saveReceipts(db: PrismaClient, actor: Actor, raw: unknown[]) {
  return persistReceipts(db, actor, raw, false);
}
async function persistReceipts(db: PrismaClient, actor: Actor, raw: unknown[], allocate: boolean) {
  assertGate(actor.company);
  if (!actor.grants.canView || !actor.grants.canCreate) fail('FORBIDDEN', 403);
  if (!raw.length || raw.length > 100) fail('RECEIPT_GROUP_LIMIT', 400);
  const values = raw.map((r, index) => {
    try { return validateReceipt(r, actor.company); }
    catch (error) { if (error instanceof ReceiptError) fail(error.code, error.status, { ...error.context, receipt: index + 1 }); throw error; }
  });
  if (values.flatMap(v => v.items).length > 1000 || values.some(v => v.items.some(i => i.id !== undefined))) fail('INVALID_NEW_ITEMS', 400);
  if (new Set(values.map(v => v.wms_id)).size !== values.length) fail('DUPLICATE_REFERENCE', 400);
  try { return await transaction(db, async tx => {
    if (allocate) {
      // Allocation, history exclusion and all writes share one rollback boundary.
      // Concurrent allocators may select the same FI; existing unique constraints
      // reject one transaction in full. Never retry an uncertain commit.
      const [reference] = await previewReferences(tx, actor.company, [values[0].incoming_date]);
      values[0] = { ...values[0], wms_id: reference };
      // The next sequence is above every matching reference in the allocation scan.
      await assertNoOrphanDelivery(tx, actor.company);
    } else {
      await assertReferencesUnused(tx, actor.company, values.map(v => v.wms_id));
    }
    await validateMasters(tx, actor.company, values);
    return insertReceipts(tx, actor, values, (v, version) => stockKeys(actor.company, v, version));
  }); } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (['P2002', '23505'].includes(String(error.code)) || error.code === 'P2010' && 'meta' in error && (error.meta as { code?: string } | undefined)?.code === '23505')) fail('REFERENCE_CONFLICT');
    throw error;
  }
}
export async function editReceipt(db: PrismaClient, actor: Actor, scope: Scope, version: number, raw: unknown) {
  assertGate(actor.company);
  if (scope.company !== actor.company || !actor.grants.canView || !actor.grants.canEdit) fail('FORBIDDEN', 403);
  const next = validateReceipt(raw, actor.company);
  return transaction(db, async tx => {
    const o = await readOwned(tx, scope, true);
    if (o.items.some(i => i.item_type === 'HIBE')) fail('LEGACY_STOCK_RECOVERY_ONLY');
    if (o.control.version !== version || o.control.lock_kind || o.control.stock_state !== 'COMPLETE') fail('EDIT_NOT_ALLOWED');
    const before = sourceInput(o); assertEdit(before, next);
    await validateMasters(tx, actor.company, [next]);
    if (equalReceipt(before, next)) return { version, changed: false };
    const headerUpdate = await tx.incoming_goods.updateMany({ where: { company_code: scope.company, id: scope.id, incoming_date: new Date(scope.date), wms_id: scope.reference, deleted_at: null }, data: headerData(next, actor.company) });
    if (headerUpdate.count !== 1) fail('SOURCE_LINKAGE_MISMATCH');
    const added = itemData({ ...next, items: next.items.filter(i => i.id === undefined) }, scope);
    for (let n = 0; n < added.length; n += 100) await tx.incoming_good_items.createMany({ data: added.slice(n, n + 100) });
    // One set-based update for stable items, scoped to the complete source tuple.
    const existing = next.items.filter(i => i.id !== undefined);
    if (existing.length) {
      const { Prisma } = await import('@prisma/client');
      const changed = await tx.$executeRaw(Prisma.sql`UPDATE incoming_good_items i SET item_name = p.item_name, hs_code = p.hs_code,
        qty = p.qty::numeric, currency = p.currency::"Currency", amount = p.amount::numeric, updated_at = now()
        FROM jsonb_to_recordset(${JSON.stringify(existing)}::jsonb) AS p(id int, item_name text, hs_code text, qty text, currency text, amount text)
        WHERE i.incoming_good_company = ${scope.company} AND i.incoming_good_id = ${scope.id} AND i.incoming_good_date = ${scope.date}::date AND i.id = p.id AND i.deleted_at IS NULL`);
      if (changed !== existing.length) fail('ITEM_LINKAGE_MISMATCH');
    }
    const controlUpdate = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET version = ${version + 1}, stock_version = ${version + 1}, stock_state = 'PENDING',
      remaining_keys = ${JSON.stringify(stockKeys(actor.company, next, version + 1))}::jsonb, stock_error_code = NULL, stock_updated_at = now(), updated_at = now(), updated_by = ${actor.user}
      WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date AND wms_id = ${scope.reference} AND version = ${version} AND lock_kind IS NULL`;
    if (controlUpdate !== 1) fail('CONTROL_VERSION_CONFLICT');
    return { version: version + 1, changed: true };
  });
}
export async function submitReceipt(db: PrismaClient, actor: Actor, scope: Scope, version: number) {
  assertGate(actor.company);
  if (scope.company !== actor.company || actor.company !== 1310 || !actor.grants.canView || !actor.grants.canCreate || !actor.grants.canEdit) fail('FORBIDDEN', 403);
  return transaction(db, async tx => {
    const o = await readOwned(tx, scope, true);
    if (o.control.version !== version || o.control.lock_kind || o.items.some(i => i.item_type === 'HIBE')) fail('SUBMIT_NOT_ALLOWED');
    await validateMasters(tx, actor.company, [sourceInput(o)]);
    const company = await tx.companies.findUnique({ where: { code: actor.company } });
    if (company?.company_type !== 'BZ') fail('ACTIVE_BZ_REQUIRED');
    const controlUpdate = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET lock_kind = 'BZ', locked_by = ${actor.user}, locked_at = now(), locked_version = version,
      updated_by = ${actor.user}, updated_at = now() WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id}
      AND incoming_date = ${scope.date}::date AND wms_id = ${scope.reference} AND version = ${version} AND lock_kind IS NULL`;
    if (controlUpdate !== 1) fail('CONTROL_VERSION_CONFLICT');
    return { locked: true };
  });
}
