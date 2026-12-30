import { Prisma, type PrismaClient } from '@prisma/client';
import { assertGate } from '../capital-goods-incoming/auth';
import { fail, expectedVersion, ReceiptError, type Actor, type Scope } from '../capital-goods-incoming/contracts';
import { incomingHistoryExists } from '../capital-goods-incoming/namespace';
import { deliveryConflicts } from '../capital-goods-outgoing/history';
import { itemTypes } from '../capital-goods-outgoing/repository';
import { OutStockError, planOutgoingStock, refreshOutgoingStock, type StockChange } from '../capital-goods-outgoing/stock';
import { deleteMessages, isLegacyManualReference, type DeleteItem, type DeletePreview, type DeleteResult, type Direction } from './contracts';

type DB = Prisma.TransactionClient;
type ControlRow = { wms_id: string; version: number; lock_kind: string | null; send_state: string; stock_state: string };
type Source = { control: ControlRow | null; ppkek: string; scrap: boolean; items: DeleteItem[] };

// Constant identifiers only; request values are always bound parameters.
const raw = Prisma.raw;
const tables = {
  IN: { header: raw('incoming_goods'), item: raw('incoming_good_items'), control: raw('capital_goods_incoming_controls'),
    headerId: raw('incoming_good_id'), headerDate: raw('incoming_date'), itemCompany: raw('incoming_good_company'), itemDate: raw('incoming_good_date'),
    stockState: raw('stock_state'), scrap: raw('false') },
  OUT: { header: raw('outgoing_goods'), item: raw('outgoing_good_items'), control: raw('capital_goods_outgoing_controls'),
    headerId: raw('outgoing_good_id'), headerDate: raw('outgoing_date'), itemCompany: raw('outgoing_good_company'), itemDate: raw('outgoing_good_date'),
    stockState: raw(`'COMPLETE'`), scrap: raw('scrap_transaction_id IS NOT NULL') },
};

async function load(db: DB, direction: Direction, scope: Scope, lock: boolean): Promise<Source> {
  const t = tables[direction];
  const forUpdate = lock ? Prisma.sql`FOR UPDATE` : Prisma.empty;
  // Same lock order as Edit, Submit and Send: control, header, items.
  const controls = await db.$queryRaw<ControlRow[]>(Prisma.sql`SELECT wms_id, version, lock_kind, send_state, ${t.stockState} AS stock_state
    FROM ${t.control} WHERE company_code = ${scope.company} AND ${t.headerId} = ${scope.id} AND ${t.headerDate} = ${scope.date}::date ${forUpdate}`);
  const headers = await db.$queryRaw<{ ppkek_number: string; scrap: boolean }[]>(Prisma.sql`SELECT ppkek_number, ${t.scrap} AS scrap
    FROM ${t.header} WHERE company_code = ${scope.company} AND id = ${scope.id} AND ${t.headerDate} = ${scope.date}::date
      AND wms_id = ${scope.reference} AND deleted_at IS NULL ${forUpdate}`);
  const items = await db.$queryRaw<DeleteItem[]>(Prisma.sql`SELECT id, item_type, item_code, item_name, uom, qty::text AS qty, currency::text AS currency, amount::text AS amount
    FROM ${t.item} WHERE ${t.itemCompany} = ${scope.company} AND ${t.headerId} = ${scope.id} AND ${t.itemDate} = ${scope.date}::date
      AND deleted_at IS NULL ORDER BY id ${forUpdate}`);
  if (headers.length !== 1 || !items.length || controls.length && controls[0].wms_id !== scope.reference) fail('DOCUMENT_NOT_FOUND', 404);
  return { control: controls[0] ?? null, ppkek: headers[0].ppkek_number, scrap: headers[0].scrap, items };
}

/** Why this document cannot be deleted at all, before looking at individual items. */
async function blockedReason(db: DB, direction: Direction, scope: Scope, source: Source): Promise<string | null> {
  const { control } = source;
  if (source.scrap || source.items.some(i => !itemTypes.includes(i.item_type))) return 'NOT_MANUAL_INPUT';
  if (!control && !isLegacyManualReference(direction, scope.reference)) return 'NOT_MANUAL_INPUT';
  if (control && (control.lock_kind || control.send_state !== 'NONE')) return 'DOCUMENT_LOCKED';
  if (control && control.stock_state !== 'COMPLETE') return 'STOCK_NOT_READY';
  // Exact history for this document only; unrelated orphan logs must not block a deletion.
  const history = direction === 'IN' ? await incomingHistoryExists(db, scope.company, scope.reference, scope.id)
    : (await deliveryConflicts(db, [scope])).size > 0;
  return history ? 'DELIVERY_HISTORY_EXISTS' : null;
}

function assertAccess(actor: Actor, scope: Scope) {
  if (scope.company !== actor.company || !actor.grants.canView || !actor.grants.canDelete) fail('FORBIDDEN', 403);
}

export async function previewDelete(db: PrismaClient, actor: Actor, direction: Direction, scope: Scope): Promise<DeletePreview> {
  assertAccess(actor, scope);
  return db.$transaction(async tx => {
    const source = await load(tx, direction, scope, false);
    const blocked = await blockedReason(tx, direction, scope, source);
    return { direction, reference: scope.reference, date: scope.date, version: source.control?.version ?? null,
      blocked, message: blocked && deleteMessages[blocked], items: source.items };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

/** Outgoing documents name the incoming PPKEK they draw from. Another active receipt of the same item under that PPKEK keeps the link valid. */
async function assertNotReferenced(db: DB, scope: Scope, ppkek: string, selected: DeleteItem[]) {
  // Blank, '-' and 'N' are placeholders, not document numbers.
  if (!/[0-9A-Za-z]/.test(ppkek) || ppkek.trim() === 'N') return;
  const [used] = await db.$queryRaw<{ wms_id: string; item_code: string }[]>(Prisma.sql`
    SELECT h.wms_id, o.item_code FROM jsonb_to_recordset(${JSON.stringify(selected)}::jsonb) AS s(item_type text, item_code text, uom text)
    JOIN outgoing_good_items o ON o.outgoing_good_company = ${scope.company} AND o.item_type = s.item_type AND o.item_code = s.item_code
      AND o.uom = s.uom AND o.deleted_at IS NULL AND ${ppkek} = ANY(o.incoming_ppkek_numbers)
    JOIN outgoing_goods h ON h.company_code = o.outgoing_good_company AND h.id = o.outgoing_good_id AND h.outgoing_date = o.outgoing_good_date AND h.deleted_at IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM incoming_good_items i
      JOIN incoming_goods g ON g.company_code = i.incoming_good_company AND g.id = i.incoming_good_id AND g.incoming_date = i.incoming_good_date AND g.deleted_at IS NULL
      WHERE i.incoming_good_company = ${scope.company} AND i.item_type = s.item_type AND i.item_code = s.item_code AND i.uom = s.uom
        AND i.deleted_at IS NULL AND g.ppkek_number = ${ppkek} AND i.id <> ALL(${selected.map(i => i.id)}::int[]))
    ORDER BY h.wms_id LIMIT 1`);
  if (used) throw new DeleteBlockedError('REFERENCED_BY_OUTGOING', `Outgoing ${used.wms_id} uses item ${used.item_code} from this incoming document. Delete the outgoing transaction first.`);
}

export class DeleteBlockedError extends ReceiptError {
  constructor(code: string, message: string) { super(code, 409); this.message = message; }
}

export async function deleteItems(db: PrismaClient, actor: Actor, direction: Direction, scope: Scope, version: unknown, rawIds: unknown): Promise<DeleteResult> {
  assertAccess(actor, scope);
  if (!Array.isArray(rawIds) || !rawIds.length || rawIds.length > 1000 || rawIds.some(id => !Number.isSafeInteger(id) || id <= 0)) fail('SELECT_ITEMS', 400);
  const ids = new Set(rawIds as number[]);
  const t = tables[direction];
  try {
    return await db.$transaction(async tx => {
      const source = await load(tx, direction, scope, true);
      if (source.control) {
        if (direction === 'IN') assertGate(actor.company);
        if (source.control.version !== expectedVersion(version)) fail('DOCUMENT_CHANGED');
      }
      const blocked = await blockedReason(tx, direction, scope, source);
      if (blocked) fail(blocked);
      const selected = source.items.filter(i => ids.has(i.id));
      if (selected.length !== ids.size) fail('ITEMS_CHANGED');
      if (direction === 'IN') await assertNotReferenced(tx, scope, source.ppkek, selected);

      // Removing IN takes stock away (validated for every later date); removing OUT gives it back.
      const names = new Map<string, string>();
      const changes: StockChange[] = selected.map(i => {
        const key = JSON.stringify([i.item_type, i.item_code, i.uom]);
        if (!names.has(key)) names.set(key, i.item_name);
        const qty = new Prisma.Decimal(i.qty);
        return { itemType: i.item_type, itemCode: i.item_code, itemName: names.get(key)!, uom: i.uom, date: new Date(scope.date), deduction: direction === 'IN' ? qty : qty.negated() };
      });
      const plan = await planOutgoingStock(tx, scope.company, changes);

      const documentDeleted = selected.length === source.items.length;
      const removed = await tx.$executeRaw(Prisma.sql`UPDATE ${t.item} SET deleted_at = now(), updated_at = now()
        WHERE ${t.itemCompany} = ${scope.company} AND ${t.headerId} = ${scope.id} AND ${t.itemDate} = ${scope.date}::date
          AND id = ANY(${selected.map(i => i.id)}::int[]) AND deleted_at IS NULL`);
      if (removed !== selected.length) fail('ITEMS_CHANGED');
      if (documentDeleted) {
        const header = await tx.$executeRaw(Prisma.sql`UPDATE ${t.header} SET deleted_at = now(), updated_at = now()
          WHERE company_code = ${scope.company} AND id = ${scope.id} AND ${t.headerDate} = ${scope.date}::date AND wms_id = ${scope.reference} AND deleted_at IS NULL`);
        if (header !== 1) fail('DOCUMENT_CHANGED');
      }
      if (source.control) {
        // The control row stays: its reference must never be allocated again.
        const updated = await tx.$executeRaw(Prisma.sql`UPDATE ${t.control} SET version = version + 1,
          ${direction === 'IN' ? Prisma.sql`stock_version = version + 1, stock_updated_at = now(),` : Prisma.empty} updated_at = now(), updated_by = ${actor.user}
          WHERE company_code = ${scope.company} AND ${t.headerId} = ${scope.id} AND ${t.headerDate} = ${scope.date}::date AND wms_id = ${scope.reference}
            AND version = ${source.control.version} AND lock_kind IS NULL AND send_state = 'NONE'`);
        if (updated !== 1) fail('DOCUMENT_CHANGED');
      }
      await refreshOutgoingStock(tx, scope.company, plan);
      return { success: true as const, direction, reference: scope.reference, documentDeleted, version: source.control ? source.control.version + 1 : null, deleted: selected };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  } catch (error) {
    if (error instanceof OutStockError) throw new DeleteBlockedError('STOCK_ALREADY_USED',
      `${error.detail.itemCode} (${error.detail.uom}) cannot be deleted: its stock was already used. Balance on ${error.detail.date} would become ${error.detail.projectedBalance}. Delete the related outgoing transaction first.`);
    const e = error as { code?: string; meta?: { code?: string } };
    if (e?.code === 'P2034' || e?.code === 'P2010' && ['40001', '40P01'].includes(e.meta?.code ?? '')) fail('DOCUMENT_CHANGED');
    throw error;
  }
}

export function deleteErrorResponse(error: unknown): Response {
  if (error instanceof ReceiptError) return Response.json({ success: false, code: error.code,
    message: error instanceof DeleteBlockedError ? error.message : deleteMessages[error.code] ?? 'The transaction could not be deleted. Refresh the list and try again.' }, { status: error.status });
  // Never log bound values or SQL; the code is enough to find the failure.
  console.error('[capital-goods-delete]', { code: (error as { code?: string })?.code ?? 'UNEXPECTED_EXCEPTION' });
  return Response.json({ success: false, code: 'REVIEW_REQUIRED', message: 'The deletion could not be confirmed. Refresh the list to check the transaction before trying again.' }, { status: 500 });
}
