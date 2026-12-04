import { Prisma, type PrismaClient } from '@prisma/client';
import { mapCustomsDocumentType } from '../customs/customs-document-type-mapper';
import type { CustomsDocumentTypeValue } from '../validators/constants/customs-document-types';
import { fail, type Scope, type Control, type ReceiptInput, type Actor } from './contracts';
export type DB = Prisma.TransactionClient;
export function tuple(scope: Scope) {
  return { company_code: scope.company, id: scope.id, incoming_date: new Date(scope.date), wms_id: scope.reference, deleted_at: null };
}
export function itemTuple(scope: Scope) {
  return { incoming_good_company: scope.company, incoming_good_id: scope.id, incoming_good_date: new Date(scope.date), deleted_at: null };
}
export async function readOwned(db: DB, scope: Scope, lock = false) {
  const controls = await db.$queryRaw<Control[]>(Prisma.sql`SELECT * FROM capital_goods_incoming_controls
    WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
  if (controls.length !== 1 || controls[0].wms_id !== scope.reference) fail('OWNERSHIP_LINKAGE_MISMATCH', 404);
  if (lock) {
    await db.$queryRaw`SELECT id FROM incoming_goods WHERE company_code = ${scope.company} AND id = ${scope.id}
      AND incoming_date = ${scope.date}::date FOR UPDATE`;
    await db.$queryRaw`SELECT id FROM incoming_good_items WHERE incoming_good_company = ${scope.company}
      AND incoming_good_id = ${scope.id} AND incoming_good_date = ${scope.date}::date AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
  }
  const headers = await db.incoming_goods.findMany({ where: tuple(scope), take: 2 });
  const items = await db.incoming_good_items.findMany({ where: itemTuple(scope), orderBy: { id: 'asc' } });
  if (headers.length !== 1 || !items.length || controls[0].stock_version !== controls[0].version) fail('SOURCE_LINKAGE_MISMATCH');
  return { control: controls[0], header: headers[0], items };
}
export type Owned = Awaited<ReturnType<typeof readOwned>>;
export function sourceInput(o: Owned): ReceiptInput {
  const h = o.header;
  return { wms_id: h.wms_id, incoming_date: h.incoming_date.toISOString().slice(0, 10), owner: h.owner,
    customs_document_type: h.customs_document_type, ppkek_number: h.ppkek_number,
    customs_registration_date: h.customs_registration_date?.toISOString().slice(0, 10) ?? null,
    is_non_facility: h.is_non_facility, incoming_evidence_number: h.incoming_evidence_number,
    invoice_number: h.invoice_number, invoice_date: h.invoice_date?.toISOString().slice(0, 10) ?? null,
    shipper_name: h.shipper_name, items: o.items.map(i => ({ id: i.id, item_type: i.item_type as ReceiptInput['items'][number]['item_type'],
      item_code: i.item_code, item_name: i.item_name, hs_code: i.hs_code, uom: i.uom, qty: i.qty.toString(),
      currency: i.currency, amount: i.amount.toString() })) };
}
export function headerData(v: ReceiptInput, company: number) {
  return { company_code: company, wms_id: v.wms_id, incoming_date: new Date(v.incoming_date), owner: v.owner,
    customs_document_type: v.customs_document_type === null ? null : mapCustomsDocumentType(v.customs_document_type as CustomsDocumentTypeValue),
    ppkek_number: v.ppkek_number, customs_registration_date: v.customs_registration_date ? new Date(v.customs_registration_date) : null,
    is_non_facility: v.is_non_facility, incoming_evidence_number: v.incoming_evidence_number, invoice_number: v.invoice_number,
    invoice_date: v.invoice_date ? new Date(v.invoice_date) : null, shipper_name: v.shipper_name, timestamp: new Date() };
}
export function itemData(v: ReceiptInput, scope: Scope) {
  return v.items.map(({ id: _id, ...i }) => ({ ...i, incoming_good_id: scope.id, incoming_good_company: scope.company,
    incoming_good_date: new Date(scope.date), qty: new Prisma.Decimal(i.qty), amount: new Prisma.Decimal(i.amount) }));
}
/** Batch company/type/UOM and existing identity consistency lookups, independent of receipt count. */
export async function validateMasters(db: DB, company: number, receipts: ReceiptInput[], invalidReceipts?: Set<number>) {
  const owners = [...new Set([company, ...receipts.map(r => r.owner)])];
  const items = receipts.flatMap(r => r.items);
  const [companies, types, mappings, stock] = await Promise.all([
    db.companies.findMany({ where: { code: { in: owners }, status: 'ACTIVE', deleted_at: null }, select: { code: true } }),
    db.item_types.findMany({ where: { item_type_code: { in: [...new Set(items.map(i => i.item_type))] }, is_active: true }, select: { item_type_code: true } }),
    db.insw_uom_mapping.findMany({ where: { wms_uom: { in: [...new Set(items.map(i => i.uom.toUpperCase()))] }, is_active: true }, select: { wms_uom: true } }),
    db.$queryRaw<{ item_type: string; item_code: string; uom: string }[]>(Prisma.sql`SELECT DISTINCT item_type, item_code, uom FROM stock_daily_snapshot
      WHERE company_code = ${company} AND item_code = ANY(${[...new Set(items.map(i => i.item_code))]}::text[])`),
  ]);
  const companySet = new Set(companies.map(c => c.code)); const typeSet = new Set(types.map(t => t.item_type_code));
  const uoms = new Set(mappings.map(m => m.wms_uom.toUpperCase()));
  const stockTypes = new Map<string, Set<string>>();
  for (const i of stock) {
    const key = JSON.stringify([i.item_code, i.uom]);
    const set = stockTypes.get(key) ?? new Set<string>(); set.add(i.item_type); stockTypes.set(key, set);
  }
  if (!companySet.has(company)) fail('INACTIVE_COMPANY_OR_OWNER', 400);
  const inactiveReceipt = receipts.findIndex(r => !companySet.has(r.owner));
  if (inactiveReceipt >= 0 && !invalidReceipts) fail('INACTIVE_COMPANY_OR_OWNER', 400, { receipt: inactiveReceipt + 1, field: 'owner' });
  if (invalidReceipts) receipts.forEach((r, index) => { if (!companySet.has(r.owner)) invalidReceipts.add(index); });
  for (const [receiptIndex, receipt] of receipts.entries()) for (const [itemIndex, i] of receipt.items.entries()) {
    const context = { receipt: receiptIndex + 1, item: itemIndex + 1 };
    if (!typeSet.has(i.item_type) || !uoms.has(i.uom.toUpperCase())) {
      if (invalidReceipts) invalidReceipts.add(receiptIndex);
      else fail('INACTIVE_TYPE_OR_UOM', 400, { ...context, field: !typeSet.has(i.item_type) ? 'item_type' : 'uom' });
    }
    const prior = stockTypes.get(JSON.stringify([i.item_code, i.uom]));
    if (prior && [...prior].some(t => t !== i.item_type)) {
      if (invalidReceipts) invalidReceipts.add(receiptIndex);
      else fail('ITEM_TYPE_CONFLICT', 400, { ...context, field: 'item_type' });
    }
  }
}
export async function transaction<T>(db: PrismaClient, work: (tx: DB) => Promise<T>): Promise<T> {
  // No external effects in this transaction; commit errors never authorize HTTP.
  return db.$transaction(work);
}
export async function insertReceipts(db: DB, actor: Actor, receipts: ReceiptInput[], keys: (v: ReceiptInput, version: number) => unknown) {
  const scopes: Scope[] = [];
  const batch = receipts;
  const inserted = await db.incoming_goods.createManyAndReturn({ data: batch.map(v => headerData(v, actor.company)), select: { id: true, wms_id: true, incoming_date: true } });
  const byRef = new Map(inserted.map(h => [h.wms_id, h]));
  const allItems: Prisma.incoming_good_itemsCreateManyInput[] = [];
  const controls: Prisma.Sql[] = [];
  for (const v of batch) {
    const h = byRef.get(v.wms_id); if (!h) fail('INCOMPLETE_INSERT');
    const scope = { company: actor.company, id: h.id, date: v.incoming_date, reference: v.wms_id };
    scopes.push(scope); allItems.push(...itemData(v, scope));
    controls.push(Prisma.sql`(${actor.company}, ${h.id}, ${v.incoming_date}::date, ${v.wms_id}, ${actor.user}, ${actor.user}, ${JSON.stringify(keys(v, 1))}::jsonb)`);
  }
  for (let n = 0; n < allItems.length; n += 100) await db.incoming_good_items.createMany({ data: allItems.slice(n, n + 100) });
  await db.$executeRaw(Prisma.sql`INSERT INTO capital_goods_incoming_controls
    (company_code, incoming_good_id, incoming_date, wms_id, created_by, updated_by, remaining_keys) VALUES ${Prisma.join(controls)}`);
  return scopes;
}
