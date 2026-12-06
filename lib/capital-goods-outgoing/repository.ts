import { Prisma } from '@prisma/client';
import { fail, type Actor, type Scope, type Control, type Owned } from './contracts';
export type DB = Prisma.TransactionClient;
export const localWorkflow = 'LOCAL_CAPITAL_GOODS_OUT_V1';
export const itemTypes = ['HIBE-M', 'HIBE-E', 'HIBE-T'];
export function tuple(s: Scope) { return { company_code: s.company, id: s.id, outgoing_date: new Date(s.date), wms_id: s.reference, deleted_at: null }; }
export function itemTuple(s: Scope) { return { outgoing_good_company: s.company, outgoing_good_id: s.id, outgoing_good_date: new Date(s.date), deleted_at: null }; }
export async function readOwned(db: DB, scope: Scope, lock = false): Promise<Owned> {
  const controls = await db.$queryRaw<Control[]>(Prisma.sql`SELECT * FROM capital_goods_outgoing_controls
    WHERE company_code = ${scope.company} AND outgoing_good_id = ${scope.id} AND outgoing_date = ${scope.date}::date
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
  if (controls.length !== 1 || controls[0].wms_id !== scope.reference) fail('OWNERSHIP_LINKAGE_MISMATCH', 404);
  if (lock) {
    await db.$queryRaw`SELECT id FROM outgoing_goods WHERE company_code = ${scope.company} AND id = ${scope.id} AND outgoing_date = ${scope.date}::date FOR UPDATE`;
    await db.$queryRaw`SELECT id FROM outgoing_good_items WHERE outgoing_good_company = ${scope.company}
      AND outgoing_good_id = ${scope.id} AND outgoing_good_date = ${scope.date}::date AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
  }
  const [headers, items] = await Promise.all([
    db.outgoing_goods.findMany({ where: tuple(scope), take: 2 }),
    db.outgoing_good_items.findMany({ where: itemTuple(scope), orderBy: { id: 'asc' } }),
  ]);
  if (headers.length !== 1 || headers[0].scrap_transaction_id !== null || !items.length || items.some(i => !itemTypes.includes(i.item_type) || i.scrap_transaction_item_id !== null)) fail('SOURCE_LINKAGE_MISMATCH');
  return { control: controls[0], header: headers[0], items };
}
/** Canonical business snapshot: no timestamps, no stock recovery semantics. */
export function sourceInput(o: Owned) {
  const h = o.header;
  return { wms_id: h.wms_id, outgoing_date: h.outgoing_date.toISOString().slice(0, 10), owner: h.owner,
    customs_document_type: h.customs_document_type, ppkek_number: h.ppkek_number,
    customs_registration_date: h.customs_registration_date?.toISOString().slice(0, 10) ?? null,
    is_non_facility: h.is_non_facility, outgoing_evidence_number: h.outgoing_evidence_number,
    invoice_number: h.invoice_number, invoice_date: h.invoice_date.toISOString().slice(0, 10), recipient_name: h.recipient_name,
    items: o.items.map(i => ({ id: i.id, item_type: i.item_type, item_code: i.item_code, item_name: i.item_name,
      incoming_ppkek_numbers: i.incoming_ppkek_numbers, hs_code: i.hs_code, uom: i.uom, qty: i.qty.toString(), currency: i.currency, amount: i.amount.toString() })) };
}
export async function validateMasters(db: DB, company: number, values: ReturnType<typeof sourceInput>[], invalid?: Set<number>, knownMappings?: { wms_uom: string }[]) {
  if (!values.length) return;
  const items = values.flatMap(v => v.items);
  const [companies, types, mappings] = await Promise.all([
    db.companies.findMany({ where: { code: { in: [...new Set([company, ...values.map(v => v.owner)])] }, status: 'ACTIVE', deleted_at: null }, select: { code: true } }),
    db.item_types.findMany({ where: { item_type_code: { in: [...new Set(items.map(i => i.item_type))] }, is_active: true }, select: { item_type_code: true } }),
    knownMappings ? Promise.resolve(knownMappings) : db.insw_uom_mapping.findMany({ where: { wms_uom: { in: [...new Set(items.map(i => i.uom.toUpperCase()))] }, is_active: true }, select: { wms_uom: true } }),
  ]);
  const owners = new Set(companies.map(c => c.code)), activeTypes = new Set(types.map(t => t.item_type_code)), uoms = new Set(mappings.map(m => m.wms_uom.toUpperCase()));
  values.forEach((v, index) => {
    if (!owners.has(company) || !owners.has(v.owner) || v.items.some(i => !itemTypes.includes(i.item_type) || !activeTypes.has(i.item_type) || !uoms.has(i.uom.toUpperCase()))) {
      if (invalid) invalid.add(index); else fail('INACTIVE_COMPANY_TYPE_OR_UOM', 400);
    }
  });
}
export async function assertSaveKey(db: DB, company: number, key: unknown): Promise<string> {
  if (typeof key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) fail('SAVE_KEY_REQUIRED', 400);
  const existing = await db.$queryRaw<{ save_key: string }[]>`SELECT save_key FROM capital_goods_outgoing_controls WHERE company_code = ${company} AND save_key = ${key}::uuid`;
  if (existing.length) fail('DUPLICATE_SAVE');
  return key;
}
export async function registerOutgoing(db: DB, actor: Actor, scope: Scope, key: string) {
  if (actor.company !== scope.company || !actor.grants.canView || !actor.grants.canCreate) fail('FORBIDDEN', 403);
  await db.$executeRaw`INSERT INTO capital_goods_outgoing_controls
    (company_code, outgoing_good_id, outgoing_date, wms_id, save_key, created_by, updated_by)
    VALUES (${scope.company}, ${scope.id}, ${scope.date}::date, ${scope.reference}, ${key}::uuid, ${actor.user}, ${actor.user})`;
}
