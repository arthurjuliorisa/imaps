import { Prisma } from '@prisma/client';

export type ScrapDirection = 'IN' | 'OUT';
export const documentNumberLimit = (direction: ScrapDirection) => direction === 'IN' ? 100 : 50;
export class ScrapDocumentNumberError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}
export function normalizeDocumentNumber(value: unknown, direction: ScrapDirection): string {
  if (value == null) return '';
  if (typeof value !== 'string') throw new ScrapDocumentNumberError('Document Number must be text');
  const text = value.trim();
  if (Array.from(text).length > documentNumberLimit(direction)) {
    throw new ScrapDocumentNumberError(`Document Number cannot exceed ${documentNumberLimit(direction)} characters`);
  }
  return text;
}
/** Date must already have passed normalizeScrapDate and existing future-date validation. */
export function scrapNumberPrefix(company: number, direction: ScrapDirection, date: Date): string {
  const day = `${String(date.getUTCFullYear()).slice(-2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`;
  return `${direction === 'IN' ? 'SI' : 'SO'}-${company}-${day}-`;
}
export function nextScrapNumber(prefix: string, maximum: string, direction: ScrapDirection): string {
  const number = `${prefix}${(BigInt(maximum) + BigInt(1)).toString().padStart(3, '0')}`;
  return normalizeDocumentNumber(number, direction);
}

/** Allocate an import in file order, independently for each calendar day. */
export function allocateScrapImportNumbers(company: number, dates: Date[], maxima: Map<string, string>): string[] {
  const next = new Map(maxima);
  return dates.map(date => {
    const day = date.toISOString().slice(0, 10);
    const maximum = next.get(day) ?? '0';
    const number = nextScrapNumber(scrapNumberPrefix(company, 'IN', date), maximum, 'IN');
    next.set(day, (BigInt(maximum) + BigInt(1)).toString());
    return number;
  });
}

/** One aggregate for all requested days; no deleted filter. All mutating callers MUST
 * read and write within Serializable, and surface serialization failure for retry.
 * SSI predicate reads (including empty buckets), not advisory locks, protect peers.
 * All participating writers, including CEISA Scrap OUT, use this predicate protocol. */
export async function scrapNumberMaxima(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, company: number, direction: ScrapDirection, dates: Date[]): Promise<Map<string, string>> {
  const unique = [...new Map(dates.map(date => [date.toISOString().slice(0, 10), date])).values()];
  const maxima = new Map<string, string>();
  // Bound parameter count and predicate size without per-row lookups.
  for (let offset = 0; offset < unique.length; offset += 300) {
    for (const [day, maximum] of await scrapNumberMaximaChunk(tx, company, direction, unique.slice(offset, offset + 300))) maxima.set(day, maximum);
  }
  return maxima;
}
async function scrapNumberMaximaChunk(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, company: number, direction: ScrapDirection, dates: Date[]): Promise<Map<string, string>> {
  const days = [...new Set(dates.map(date => date.toISOString().slice(0, 10)))];
  if (!days.length) return new Map();
  const buckets = days.map(day => Prisma.sql`(${day}::date, ${scrapNumberPrefix(company, direction, new Date(day))}::text)`);
  const rows = await tx.$queryRaw<Array<{ day: string; maximum: string }>>(Prisma.sql`
    WITH buckets(day, prefix) AS (VALUES ${Prisma.join(buckets)}), documents AS (
      SELECT transaction_date AS day, document_number AS number FROM scrap_transactions
      WHERE company_code = ${company} AND transaction_type = ${direction}
        AND transaction_date IN (${Prisma.join(days.map(day => Prisma.sql`${day}::date`))})
      UNION ALL
      SELECT g.outgoing_date, g.outgoing_evidence_number FROM outgoing_goods g
      WHERE ${direction} = 'OUT' AND g.company_code = ${company}
        AND g.outgoing_date IN (${Prisma.join(days.map(day => Prisma.sql`${day}::date`))})
        AND EXISTS (SELECT 1 FROM outgoing_good_items i WHERE i.outgoing_good_id = g.id
          AND i.outgoing_good_company = g.company_code AND i.outgoing_good_date = g.outgoing_date AND i.item_type = 'SCRAP')
    )
    SELECT to_char(b.day, 'YYYY-MM-DD') AS day,
      COALESCE(MAX(CASE WHEN d.number ~ ('^' || b.prefix || '[0-9]+$')
        THEN substring(d.number FROM length(b.prefix) + 1)::numeric END), 0)::text AS maximum
    FROM buckets b LEFT JOIN documents d ON d.day = b.day GROUP BY b.day
  `);
  return new Map(rows.map(row => [row.day, row.maximum]));
}
export async function selectScrapDocumentNumber(tx: Prisma.TransactionClient, company: number, direction: ScrapDirection, date: Date, value: unknown, intent?: 'automatic' | 'manual', exclude?: { scrapId: number; outgoingId?: number; current: string }) {
  // Preserve historical text byte-for-byte when submitted unchanged, even overlength legacy OUT values.
  if (exclude && value === exclude.current) return exclude.current;
  const manual = normalizeDocumentNumber(value, direction);
  if (exclude && (!manual || manual === exclude.current)) return exclude.current;
  if (!exclude && (intent === 'automatic' || !manual)) {
    const maxima = await scrapNumberMaxima(tx, company, direction, [date]);
    return nextScrapNumber(scrapNumberPrefix(company, direction, date), maxima.get(date.toISOString().slice(0, 10)) ?? '0', direction);
  }
  const duplicate = await tx.scrap_transactions.findFirst({ where: {
    company_code: company, transaction_type: direction, transaction_date: date, document_number: manual,
    ...(exclude ? { id: { not: exclude.scrapId } } : {}),
  }, select: { id: true } });
  const outgoingDuplicate = direction === 'OUT' && await tx.outgoing_goods.findFirst({ where: {
    company_code: company, outgoing_date: date, outgoing_evidence_number: manual,
    items: { some: { item_type: 'SCRAP' } },
    ...(exclude?.outgoingId ? { id: { not: exclude.outgoingId } } : {}),
  }, select: { id: true } });
  if (duplicate || outgoingDuplicate) throw new ScrapDocumentNumberError('Document Number already exists for this company, direction and transaction date', 409);
  return manual;
}
export function scrapNumberError(error: unknown): { status: number; body: { message: string; errors: { field: string; message: string }[]; retryable?: boolean } } | null {
  if (error instanceof ScrapDocumentNumberError) return { status: error.status, body: { message: error.message, errors: [{ field: 'transactionNumber', message: error.message }] } };
  if ((error as { code?: string })?.code === 'P2034' || (error as { meta?: { code?: string } })?.meta?.code === '40001') {
    return { status: 409, body: { message: 'Transaction conflict detected. Please retry.', retryable: true, errors: [] } };
  }
  return null;
}
