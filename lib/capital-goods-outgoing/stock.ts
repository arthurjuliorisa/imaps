import { Prisma } from '@prisma/client';
import { ReceiptError } from './contracts';
import { itemTypes, type DB } from './repository';

export type StockChange = { itemType: string; itemCode: string; itemName: string; uom: string; date: Date; deduction: Prisma.Decimal.Value };
type Candidate = Omit<StockChange, 'date' | 'deduction'> & { day: string; deduction: string };
type Day = { identity: number; day: string; opening: string; reset: string | null; net: string };
export type RefreshDay = Candidate & { opening: string; closing: string; net: string };
export class OutStockError extends ReceiptError {
  constructor(readonly detail: { itemCode: string; itemType: string; uom: string; date: string; projectedBalance: string; shortfall: string }) {
    super('INSUFFICIENT_STOCK', 400);
    this.message = `Stock tidak cukup: ${detail.itemCode} (${detail.itemType}, ${detail.uom}) pada ${detail.date}. Projected balance: ${detail.projectedBalance}; shortfall: ${detail.shortfall} ${detail.uom}.`;
  }
}

/** One source scan batch per request, never a snapshot-derived availability check.
 * Source predicates/signs follow 05_item_level_snapshot_functions.sql for HIBE:
 * receipts, issues and adjustments use active children; usage/production also
 * require active headers. SCRAP sources only contribute to SCRAP identities.
 * No global client, provider fallback, per-line query, or calendar-day expansion.
 */
export async function planOutgoingStock(db: DB, company: number, changes: StockChange[]): Promise<RefreshDay[]> {
  if (!Number.isSafeInteger(company) || company <= 0) throw new Error('Invalid stock company');
  const grouped = new Map<string, Candidate>();
  for (const c of changes) {
    if (!itemTypes.includes(c.itemType) || !c.itemCode.trim() || !c.uom.trim() || Number.isNaN(c.date.getTime())) throw new Error('Invalid OUT stock identity/date');
    const day = c.date.toISOString().slice(0, 10);
    const qty = new Prisma.Decimal(c.deduction);
    if (!qty.isFinite()) throw new Error('Invalid OUT stock quantity');
    const key = JSON.stringify([c.itemType, c.itemCode, c.uom, day]);
    const previous = grouped.get(key);
    if (previous && previous.itemName !== c.itemName) throw new Error(`Inconsistent item name for '${c.itemCode}' (${c.uom})`);
    grouped.set(key, { itemType: c.itemType, itemCode: c.itemCode, itemName: c.itemName, uom: c.uom, day,
      deduction: qty.plus(previous?.deduction ?? 0).toString() });
  }
  const candidates = [...grouped.values()].filter(c => !new Prisma.Decimal(c.deduction).isZero());
  if (!candidates.length) return [];
  const identities: Candidate[][] = [];
  const indices = new Map<string, number>();
  for (const c of candidates) {
    const key = JSON.stringify([c.itemType, c.itemCode, c.uom]);
    if (!indices.has(key)) { indices.set(key, identities.length); identities.push([]); }
    identities[indices.get(key)!].push(c);
  }
  const input = identities.map((values, identity) => ({ identity, item_type: values[0].itemType, item_code: values[0].itemCode, uom: values[0].uom,
    first_day: values.map(v => v.day).sort()[0], last_day: values.map(v => v.day).sort().at(-1), days: values.map(v => v.day) }));
  const rows = await db.$queryRaw<Day[]>(Prisma.sql`
    WITH requested AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
      AS r(identity int, item_type text, item_code text, uom text, first_day date, last_day date, days jsonb)
    ), bounds AS (
      SELECT r.*, b.start_day, n.end_day FROM requested r
      LEFT JOIN LATERAL (SELECT max(balance_date) AS start_day FROM beginning_balances
        WHERE company_code = ${company} AND item_type = r.item_type AND item_code = r.item_code AND uom = r.uom
          AND deleted_at IS NULL AND balance_date <= r.first_day) b ON true
      LEFT JOIN LATERAL (SELECT min(balance_date) AS end_day FROM beginning_balances
        WHERE company_code = ${company} AND item_type = r.item_type AND item_code = r.item_code AND uom = r.uom
          AND deleted_at IS NULL AND balance_date > r.last_day) n ON true
    ), movements AS (
      SELECT r.identity, i.incoming_good_date AS day, i.qty AS net FROM bounds r
      JOIN incoming_good_items i ON i.incoming_good_company = ${company} AND i.item_type = r.item_type
        AND i.item_code = r.item_code AND i.uom = r.uom AND i.deleted_at IS NULL
        AND (r.start_day IS NULL OR i.incoming_good_date >= r.start_day) AND (r.end_day IS NULL OR i.incoming_good_date < r.end_day)
      UNION ALL
      SELECT r.identity, i.outgoing_good_date, -i.qty FROM bounds r
      JOIN outgoing_good_items i ON i.outgoing_good_company = ${company} AND i.item_type = r.item_type
        AND i.item_code = r.item_code AND i.uom = r.uom AND i.deleted_at IS NULL
        AND (r.start_day IS NULL OR i.outgoing_good_date >= r.start_day) AND (r.end_day IS NULL OR i.outgoing_good_date < r.end_day)
      UNION ALL
      SELECT r.identity, i.material_usage_date, CASE WHEN h.reversal = 'Y' THEN i.qty ELSE -i.qty END FROM bounds r
      JOIN material_usage_items i ON i.material_usage_company = ${company} AND i.item_type = r.item_type
        AND i.item_code = r.item_code AND i.uom = r.uom AND i.deleted_at IS NULL
        AND (r.start_day IS NULL OR i.material_usage_date >= r.start_day) AND (r.end_day IS NULL OR i.material_usage_date < r.end_day)
      JOIN material_usages h ON h.company_code = i.material_usage_company AND h.id = i.material_usage_id
        AND h.transaction_date = i.material_usage_date AND h.deleted_at IS NULL
      UNION ALL
      SELECT r.identity, i.production_output_date, CASE WHEN h.reversal = 'Y' THEN -i.qty ELSE i.qty END FROM bounds r
      JOIN production_output_items i ON i.production_output_company = ${company} AND i.item_type = r.item_type
        AND i.item_code = r.item_code AND i.uom = r.uom AND i.deleted_at IS NULL
        AND (r.start_day IS NULL OR i.production_output_date >= r.start_day) AND (r.end_day IS NULL OR i.production_output_date < r.end_day)
      JOIN production_outputs h ON h.company_code = i.production_output_company AND h.id = i.production_output_id
        AND h.transaction_date = i.production_output_date AND h.deleted_at IS NULL
      UNION ALL
      SELECT r.identity, i.adjustment_date, CASE WHEN i.adjustment_type = 'GAIN' THEN i.qty ELSE -i.qty END FROM bounds r
      JOIN adjustment_items i ON i.adjustment_company = ${company} AND i.item_type = r.item_type
        AND i.item_code = r.item_code AND i.uom = r.uom AND i.deleted_at IS NULL
        AND (r.start_day IS NULL OR i.adjustment_date >= r.start_day) AND (r.end_day IS NULL OR i.adjustment_date < r.end_day)
    ), daily AS (
      SELECT identity, day, sum(net) AS net FROM movements GROUP BY identity, day
    ), dates AS (
      SELECT identity, day FROM daily
      UNION SELECT r.identity, d::date FROM bounds r CROSS JOIN LATERAL jsonb_array_elements_text(r.days) d
      UNION SELECT r.identity, s.snapshot_date FROM bounds r JOIN stock_daily_snapshot s
        ON s.company_code = ${company} AND s.item_type = r.item_type AND s.item_code = r.item_code AND s.uom = r.uom
        AND s.snapshot_date >= r.first_day AND (r.end_day IS NULL OR s.snapshot_date < r.end_day)
      UNION SELECT r.identity, b.balance_date FROM bounds r JOIN beginning_balances b
        ON b.company_code = ${company} AND b.item_type = r.item_type AND b.item_code = r.item_code AND b.uom = r.uom
        AND b.deleted_at IS NULL AND (r.start_day IS NULL OR b.balance_date >= r.start_day) AND (r.end_day IS NULL OR b.balance_date < r.end_day)
    ), history AS (
      SELECT d.*, coalesce(m.net, 0) AS net, b.qty AS reset,
        count(b.qty) OVER (PARTITION BY d.identity ORDER BY d.day) AS segment
      FROM dates d JOIN bounds r USING (identity)
      LEFT JOIN daily m USING (identity, day)
      LEFT JOIN beginning_balances b ON b.company_code = ${company} AND b.item_type = r.item_type
        AND b.item_code = r.item_code AND b.uom = r.uom AND b.deleted_at IS NULL AND b.balance_date = d.day
    ), balances AS (
      SELECT *, coalesce(max(reset) OVER (PARTITION BY identity, segment), 0)
        + coalesce(sum(net) OVER (PARTITION BY identity, segment ORDER BY day ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS opening
      FROM history
    )
    SELECT h.identity, h.day::text, h.opening::text, h.reset::text, h.net::text FROM balances h JOIN bounds r USING (identity)
    WHERE h.day >= r.first_day ORDER BY h.day, h.identity
  `);
  if (!rows.length) throw new Error('OUT stock history unavailable');
  const changesByDay = identities.map(values => new Map(values.map(c => [c.day, c])));
  const impacts = identities.map(() => new Prisma.Decimal(0));
  const seen = new Set<string>();
  const plan = rows.map(row => {
    const values = identities[row.identity];
    if (!values) throw new Error('Unexpected OUT stock identity');
    if (row.reset !== null) impacts[row.identity] = new Prisma.Decimal(0);
    const change = changesByDay[row.identity].get(row.day);
    const deduction = new Prisma.Decimal(change?.deduction ?? 0);
    const opening = new Prisma.Decimal(row.opening).minus(impacts[row.identity]);
    impacts[row.identity] = impacts[row.identity].plus(deduction);
    const net = new Prisma.Decimal(row.net).minus(deduction);
    const closing = opening.plus(net);
    if (impacts[row.identity].gt(0) && closing.lt(0)) throw new OutStockError({ itemCode: values[0].itemCode, itemType: values[0].itemType,
      uom: values[0].uom, date: row.day, projectedBalance: closing.toString(), shortfall: closing.negated().toString() });
    seen.add(`${row.identity}|${row.day}`);
    return { ...values[0], day: row.day, opening: opening.toString(), closing: closing.toString(), net: net.toString() };
  });
  input.forEach(r => r.days.forEach(day => { if (!seen.has(`${r.identity}|${day}`)) throw new Error('Incomplete OUT stock history'); }));
  return plan;
}

/** Bounded cascade: the deployed cascade has no end bound and misses absent
 * movement dates. Reuse its per-date calculation, with source-derived openings
 * so even a stale predecessor cannot contaminate this interval. Two statements
 * regardless of date/line count; both MUST use the source transaction client.
 */
export async function refreshOutgoingStock(db: DB, company: number, plan: RefreshDay[]): Promise<void> {
  if (!plan.length) return;
  const payload = JSON.stringify(plan);
  const [calculation] = await db.$queryRaw<{ refreshed: number }[]>(Prisma.sql`
    SELECT count(*)::int AS refreshed FROM (
      SELECT * FROM jsonb_to_recordset(${payload}::jsonb)
      AS p("itemType" text, "itemCode" text, "itemName" text, uom text, day date)
      ORDER BY day, "itemType", "itemCode", uom
    ) p CROSS JOIN LATERAL upsert_item_stock_snapshot(${company}::int, p."itemType"::varchar,
      p."itemCode"::varchar, p."itemName"::varchar, p.uom::varchar, p.day) calculated
  `);
  if (calculation?.refreshed !== plan.length) throw new Error('Incomplete OUT snapshot calculation; transaction rolled back');
  const updated = await db.$executeRaw(Prisma.sql`
    UPDATE stock_daily_snapshot s SET opening_balance = p.opening, closing_balance = p.closing
    FROM jsonb_to_recordset(${payload}::jsonb)
    AS p("itemType" text, "itemCode" text, uom text, day date, opening numeric, closing numeric, net numeric)
    WHERE s.company_code = ${company} AND s.item_type = p."itemType" AND s.item_code = p."itemCode" AND s.uom = p.uom AND s.snapshot_date = p.day
      AND s.incoming_qty - s.outgoing_qty - s.material_usage_qty + s.production_qty + s.adjustment_qty = p.net
  `);
  if (updated !== plan.length) throw new Error('OUT snapshot calculation mismatch; transaction rolled back');
}
