import { Prisma, type PrismaClient } from '@prisma/client';
import { fail, ReceiptError, type ReceiptInput, type Scope, type StockKey } from './contracts';
import { errorResponse } from './error-response';
import { readOwned, sourceInput, transaction } from './repository';
export function stockKeys(company: number, v: ReceiptInput, version: number): StockKey[] {
  return v.items.map(i => ({ company, type: i.item_type, code: i.item_code, uom: i.uom, name: i.item_name, date: v.incoming_date, version }))
    .sort((a, b) => JSON.stringify([a.type, a.code, a.uom]).localeCompare(JSON.stringify([b.type, b.code, b.uom]), 'en'));
}
const signature = (k: StockKey) => JSON.stringify([k.company, k.version, k.date, k.type, k.code, k.uom, k.name]);

// Source validation allows at most 1,000 keys. Each transaction handles at most 100.
const BATCH_SIZE = 100;
const MAX_BATCHES = 10;
export const stockContinuationDeadline = () => Date.now() + 20_000;

/** After source commit, continue only from a confirmed checkpoint for this revision. */
export async function processSavedStock(db: PrismaClient, scope: Scope, version: number,
  deadline = stockContinuationDeadline(), signal?: AbortSignal) {
  let remaining: number | undefined;
  try {
    // Prisma's transaction defaults allow 2s to acquire and 5s to run. Keep
    // headroom before the route's 30s limit and leave each checkpoint durable.
    for (let batch = 0; batch < MAX_BATCHES && !signal?.aborted && Date.now() < deadline; batch++) {
      const result = await recoverStock(db, scope, version, remaining);
      if (result.state === 'COMPLETE') return result;
      if (result.remaining < 1 || remaining !== undefined && result.remaining >= remaining) fail('STOCK_PROGRESS_CHANGED');
      remaining = result.remaining;
    }
    if (remaining !== undefined) return { state: 'PENDING' as const, remaining };
    return { state: 'UNCONFIRMED' as const, remaining: null };
  } catch (error) {
    const failure = await errorResponse(error, 'save-stock').json() as { code: string; diagnostic?: string };
    // A read may confirm the outcome, but a thrown batch never authorizes the next one.
    const control = await db.capital_goods_incoming_controls.findFirst({
      where: { company_code: scope.company, incoming_good_id: scope.id, incoming_date: new Date(scope.date),
        wms_id: scope.reference, version, stock_version: version },
      select: { stock_state: true, remaining_keys: true },
    }).catch(() => null);
    if (control?.stock_state === 'COMPLETE') return { state: 'COMPLETE' as const, remaining: 0 };
    const state = control?.stock_state === 'FAILED' ? 'FAILED' as const : 'UNCONFIRMED' as const;
    return { state, remaining: Array.isArray(control?.remaining_keys) ? control.remaining_keys.length : null, ...failure };
  }
}

export async function recoverStock(db: PrismaClient, scope: Scope, version: number, expectedRemaining?: number) {
  let checkpoint: string | undefined;
  try {
    return await transaction(db, async tx => {
      const o = await readOwned(tx, scope, true);
      if (o.control.version !== version) fail('STALE_VERSION');
      if (expectedRemaining !== undefined && (o.control.stock_state !== 'PENDING' ||
        !Array.isArray(o.control.remaining_keys) || o.control.remaining_keys.length !== expectedRemaining)) fail('STOCK_PROGRESS_CHANGED');
      if (o.control.stock_state !== 'COMPLETE') checkpoint = JSON.stringify(o.control.remaining_keys);
      const all = stockKeys(scope.company, sourceInput(o), version);
      const known = new Set(all.map(k => signature(k)));
      const remaining = o.control.remaining_keys;
      if (!Array.isArray(remaining) || remaining.some(k => !known.has(signature(k)))) fail('STOCK_LINKAGE_MISMATCH');
      if (o.control.stock_state === 'COMPLETE') return { state: 'COMPLETE', remaining: 0 };
      if (!remaining.length) fail('STOCK_LINKAGE_MISMATCH');
      const pending = new Set(remaining.map(signature));
      if (pending.size !== remaining.length) fail('STOCK_LINKAGE_MISMATCH');
      const work = all.filter(k => pending.has(signature(k))).slice(0, BATCH_SIZE);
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
    if (checkpoint !== undefined && !(error instanceof ReceiptError && error.code === 'CONTROL_VERSION_CONFLICT')) {
      await db.$executeRaw`UPDATE capital_goods_incoming_controls SET stock_state = 'FAILED', stock_error_code = 'STOCK_CALCULATION_FAILED', stock_updated_at = now()
        WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date
          AND wms_id = ${scope.reference} AND version = ${version} AND stock_version = ${version} AND stock_state <> 'COMPLETE' AND remaining_keys = ${checkpoint}::jsonb`.catch(() => undefined);
    }
    throw error;
  }
}
