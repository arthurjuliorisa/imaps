import { Prisma, type PrismaClient } from '@prisma/client';
import { fail, type ReceiptInput, type Scope, type StockKey } from './contracts';
import { readOwned, sourceInput, transaction } from './repository';
export function stockKeys(company: number, v: ReceiptInput, version: number): StockKey[] {
  return v.items.map(i => ({ company, type: i.item_type, code: i.item_code, uom: i.uom, name: i.item_name, date: v.incoming_date, version }))
    .sort((a, b) => JSON.stringify([a.type, a.code, a.uom]).localeCompare(JSON.stringify([b.type, b.code, b.uom]), 'en'));
}
const signature = (k: StockKey) => JSON.stringify([k.company, k.version, k.date, k.type, k.code, k.uom, k.name]);
export async function recoverStock(db: PrismaClient, scope: Scope, version: number) {
  try {
    return await transaction(db, async tx => {
      const o = await readOwned(tx, scope, true);
      if (o.control.version !== version) fail('STALE_VERSION');
      const all = stockKeys(scope.company, sourceInput(o), version);
      const known = new Set(all.map(k => signature(k)));
      const remaining = o.control.remaining_keys;
      if (!Array.isArray(remaining) || remaining.some(k => !known.has(signature(k)))) fail('STOCK_LINKAGE_MISMATCH');
      if (o.control.stock_state === 'COMPLETE') return { state: 'COMPLETE', remaining: 0 };
      if (!remaining.length) fail('STOCK_LINKAGE_MISMATCH');
      const pending = new Set(remaining.map(signature));
      if (pending.size !== remaining.length) fail('STOCK_LINKAGE_MISMATCH');
      const work = all.filter(k => pending.has(signature(k))).slice(0, 100);
      for (const k of work) {
        const identity = ['stock_daily_snapshot_cascade', k.company, k.type, k.code, k.uom].join('|');
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))::text`;
      }
      for (const k of work) {
        await tx.$queryRaw`SELECT * FROM upsert_item_stock_snapshot(${k.company}::int, ${k.type}::varchar, ${k.code}::varchar, ${k.name}::varchar, ${k.uom}::varchar, ${k.date}::date)`;
        await tx.$queryRaw`SELECT recalculate_item_snapshots_from_date(${k.company}::int, ${k.type}::varchar, ${k.code}::varchar, ${k.uom}::varchar, ${k.date}::date)`;
        await tx.$queryRaw`SELECT * FROM sync_item_description_from_payload(${k.company}::int, ${k.type}::varchar, ${k.code}::varchar, ${k.uom}::varchar, ${k.name}::varchar)`;
      }
      const completed = new Set(work.map(k => signature(k)));
      const next = remaining.filter(k => !completed.has(signature(k)));
      const state = next.length ? 'PENDING' : 'COMPLETE';
      const count = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET remaining_keys = ${JSON.stringify(next)}::jsonb,
        stock_state = ${state}, stock_error_code = NULL, stock_updated_at = now()
        WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date
          AND wms_id = ${scope.reference} AND version = ${version} AND stock_version = ${version}`;
      if (count !== 1) fail('CONTROL_VERSION_CONFLICT');
      return { state, remaining: next.length };
    });
  } catch (error) {
    // A failed calculation/removal transaction keeps its durable keys. Never mark a
    // newer version failed, and never expose SQL/provider messages to a client.
    if (!(error instanceof Error && ['STALE_VERSION', 'OWNERSHIP_LINKAGE_MISMATCH', 'SOURCE_LINKAGE_MISMATCH'].includes(error.message))) {
      await db.$executeRaw`UPDATE capital_goods_incoming_controls SET stock_state = 'FAILED', stock_error_code = 'STOCK_CALCULATION_FAILED', stock_updated_at = now()
        WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date
          AND wms_id = ${scope.reference} AND version = ${version} AND stock_version = ${version} AND stock_state <> 'COMPLETE'`.catch(() => undefined);
    }
    throw error;
  }
}
