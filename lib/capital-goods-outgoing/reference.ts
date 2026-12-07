import { Prisma } from '@prisma/client';
import { fail } from '../capital-goods-incoming/contracts';

/** Calendar input is a document date; timestamp input uses the Jakarta day. */
export function outgoingDocumentDate(value: unknown): Date {
  if (typeof value !== 'string') fail('INVALID_DOCUMENT_DATE', 400);
  let day = value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(day)) fail('INVALID_DOCUMENT_DATE', 400);
    const instant = new Date(day);
    if (Number.isNaN(instant.getTime())) fail('INVALID_DOCUMENT_DATE', 400);
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
    const part = (type: string) => parts.find(p => p.type === type)!.value;
    day = `${part('year')}-${part('month')}-${part('day')}`;
  }
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) fail('INVALID_DOCUMENT_DATE', 400);
  return date;
}

export function outgoingReferenceAfter(company: number, date: Date, maximum: string): string {
  if (!Number.isSafeInteger(company) || company <= 0 || !/^\d+$/.test(maximum)) throw new Error('Invalid reference identity');
  const day = date.toISOString().slice(0, 10);
  const reference = `FO-${company}-${day.slice(2).replace(/-/g, '')}-${(BigInt(maximum) + BigInt(1)).toString().padStart(3, '0')}`;
  if (reference.length > 100) throw new Error('OUT reference exceeds source limit');
  return reference;
}

/** Call inside the source's Serializable save transaction, before insertion.
 * The existing company/reference/date unique constraint rejects exact collisions;
 * concurrent snapshot conflicts roll back the whole save. No uncertain retry.
 * Deleted source identities remain occupied. No delivery-history numbering scan.
 */
export async function allocateOutgoingReference(tx: Prisma.TransactionClient, company: number, date: Date): Promise<string> {
  const prefix = outgoingReferenceAfter(company, date, '0').slice(0, -3);
  const [row] = await tx.$queryRaw<{ maximum: string }[]>(Prisma.sql`
    SELECT COALESCE(max(CASE WHEN substring(wms_id FROM length(${prefix}) + 1) ~ '^[0-9]{3,}$'
      THEN substring(wms_id FROM length(${prefix}) + 1)::numeric END), 0)::text AS maximum
    FROM (SELECT wms_id FROM outgoing_goods
      WHERE company_code = ${company} AND outgoing_date = ${date}::date AND starts_with(wms_id, ${prefix})
      UNION ALL SELECT wms_id FROM capital_goods_outgoing_controls
      WHERE company_code = ${company} AND outgoing_date = ${date}::date AND starts_with(wms_id, ${prefix})) refs`);
  if (!row || !/^\d+$/.test(row.maximum)) throw new Error('OUT reference allocation unavailable');
  return outgoingReferenceAfter(company, date, row.maximum);
}
