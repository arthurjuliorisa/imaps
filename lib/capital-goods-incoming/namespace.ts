import { Prisma, type PrismaClient } from '@prisma/client';
import { fail } from './contracts';
export const JS_TRIM = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
export function foldedReference(value: string): string {
  return value.trim().replace(/[a-z]/g, c => c.toUpperCase());
}
export function reservedReference(value: unknown): boolean {
  return typeof value === 'string' && foldedReference(value).startsWith('FI-');
}
export function canonicalReference(value: string, company: number, date: string): void {
  const prefix = `FI-${company}-${date.slice(2).replace(/-/g, '')}-`;
  const sequence = value.slice(prefix.length);
  if (value.length > 100 || !value.startsWith(prefix) || !/^\d{3,}$/.test(sequence) || BigInt(sequence) <= BigInt(0)
    || BigInt(sequence).toString().padStart(3, '0') !== sequence) fail('NONCANONICAL_FI', 400);
}
export function referenceAfter(company: number, date: string, maximum: string): string {
  const ref = `FI-${company}-${date.slice(2).replace(/-/g, '')}-${(BigInt(maximum) + BigInt(1)).toString().padStart(3, '0')}`;
  canonicalReference(ref, company, date); return ref;
}
type DB = Prisma.TransactionClient | PrismaClient;
// PostgreSQL btrim's default differs from JS trim. Explicit characters + ASCII
// translate preserve the exact namespace equivalence without locale case folding.
export const sqlFold = (v: Prisma.Sql): Prisma.Sql => Prisma.sql`translate(btrim(${v}, ${JS_TRIM}), 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')`;
function history(company: number) {
  return Prisma.sql`
    SELECT wms_id AS ref FROM incoming_goods WHERE company_code = ${company}
    UNION ALL SELECT wms_id FROM capital_goods_incoming_controls WHERE company_code = ${company}
    UNION ALL SELECT wms_id FROM wms_transmission_logs WHERE company_code = ${company} OR company_code IS NULL
    UNION ALL SELECT wms_request_payload->>'wms_id' FROM wms_transmission_logs
      WHERE company_code = ${company} OR company_code IS NULL OR wms_request_payload->>'company_code' = ${String(company)}
    UNION ALL SELECT wms_reference FROM insw_queue_cycle WHERE company_code = ${company} AND operation = 'INCOMING'
    UNION ALL SELECT frozen_payload#>>'{data,0,dokumenKegiatan,0,nomorDokKegiatan}' FROM insw_queue_cycle WHERE company_code = ${company} AND operation = 'INCOMING'
    UNION ALL SELECT wms_id FROM insw_tracking_log WHERE company_code = ${company}
    UNION ALL SELECT metadata->>'reference' FROM insw_tracking_log WHERE company_code = ${company}
    UNION ALL SELECT value #>> '{}' FROM insw_tracking_log t CROSS JOIN LATERAL
      jsonb_path_query(t.insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value) WHERE t.company_code = ${company}
    UNION ALL SELECT value #>> '{}' FROM insw_queue_cycle q CROSS JOIN LATERAL
      jsonb_path_query(q.frozen_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value) WHERE q.company_code = ${company} AND q.operation = 'INCOMING'`;
}
export async function previewReferences(db: DB, company: number, dates: string[]): Promise<string[]> {
  if (!dates.length || dates.length > 100) return fail('BATCH_LIMIT', 400);
  const prefixes = dates.map(date => `FI-${company}-${date.slice(2).replace(/-/g, '')}-`);
  const rows = await db.$queryRaw<{ prefix: string; maximum: string }[]>(Prisma.sql`
    WITH history AS (${history(company)}), refs AS (SELECT ${sqlFold(Prisma.sql`ref`)} AS ref FROM history)
    SELECT p.prefix, COALESCE(max(CASE WHEN substring(r.ref FROM length(p.prefix)+1) ~ '^[0-9]{3,}$'
      THEN substring(r.ref FROM length(p.prefix)+1)::numeric END), 0)::text AS maximum
    FROM unnest(${prefixes}::text[]) p(prefix) LEFT JOIN refs r ON starts_with(r.ref, p.prefix) GROUP BY p.prefix`);
  const maxima = new Map(rows.map(r => [r.prefix, BigInt(r.maximum)]));
  return dates.map((date, n) => {
    const max = maxima.get(prefixes[n]) ?? BigInt(0); maxima.set(prefixes[n], max + BigInt(1));
    return referenceAfter(company, date, max.toString());
  });
}
export async function assertReferencesUnused(db: DB, company: number, references: string[]): Promise<void> {
  const rows = await db.$queryRaw<{ conflict: boolean }[]>(Prisma.sql`
    WITH history AS (${history(company)}) SELECT EXISTS(SELECT 1 FROM history
      WHERE ${sqlFold(Prisma.sql`ref`)} = ANY(${references.map(foldedReference)}::text[])) AS conflict`);
  if (rows[0]?.conflict !== false) fail('REFERENCE_HISTORY_CONFLICT');
  await assertNoOrphanDelivery(db, company);
}
/** A WMS incoming log with no WMS identity is ambiguous delivery history, except one
 * request shape: the incoming-goods route logs SYSTEM_ERROR without a payload only when
 * the body never became an object (unparsable JSON or a literal null), so the service never ran.
 * Persistence needs a validated object payload, which is then stored. Retry logs never use
 * SYSTEM_ERROR, so they stay covered. Expiry is not evidence. The exemption must never be NULL
 * (error_type is nullable), or a NULL would silently drop the row from the check. */
export function unidentifiedIncomingWmsLog(alias?: 'w'): Prisma.Sql {
  const c = (column: string) => Prisma.raw(alias ? `${alias}.${column}` : column);
  return Prisma.sql`(${c('action')} LIKE 'WMS_PROCESS_INCOMING_GOODS%' AND ${c('wms_id')} IS NULL AND ${c('wms_request_payload')}->>'wms_id' IS NULL
    AND NOT (${c('action')} = 'WMS_PROCESS_INCOMING_GOODS' AND ${c('transmission_status')} = 'ERROR' AND coalesce(${c('error_type')}, '') = 'SYSTEM_ERROR'
      AND (${c('wms_request_payload')} IS NULL OR jsonb_typeof(${c('wms_request_payload')}) = 'null')))`;
}
export async function assertNoOrphanDelivery(db: DB, company: number) {
  const [row] = await db.$queryRaw<{ conflict: boolean }[]>`SELECT
    EXISTS(SELECT 1 FROM insw_queue_cycle WHERE company_code = ${company} AND operation = 'INCOMING'
      AND (wms_reference IS NULL OR frozen_payload#>>'{data,0,dokumenKegiatan,0,nomorDokKegiatan}' IS NULL))
    OR EXISTS(SELECT 1 FROM insw_tracking_log WHERE company_code = ${company} AND transaction_type IN ('incoming','capital_goods_in') AND (wms_id IS NULL OR wms_id = ''))
    OR EXISTS(SELECT 1 FROM wms_transmission_logs WHERE (company_code = ${company} OR company_code IS NULL)
      AND ${unidentifiedIncomingWmsLog()})
    AS conflict`;
  if (row?.conflict !== false) fail('ORPHAN_HISTORY_REVIEW_REQUIRED');
}
/** Exact WMS or INSW history of one incoming document. Unknown evidence counts as history. */
export async function incomingHistoryExists(db: DB, company: number, reference: string, id: number, tracking: bigint | null = null): Promise<boolean> {
  const ref = foldedReference(reference);
  const [row] = await db.$queryRaw<{ conflict: boolean }[]>(Prisma.sql`SELECT
    EXISTS(SELECT 1 FROM wms_transmission_logs WHERE (company_code = ${company} OR company_code IS NULL OR wms_request_payload->>'company_code' = ${String(company)})
      AND (${sqlFold(Prisma.sql`wms_id`)} = ${ref} OR ${sqlFold(Prisma.sql`wms_request_payload->>'wms_id'`)} = ${ref}))
    OR EXISTS(SELECT 1 FROM insw_queue_cycle WHERE company_code = ${company} AND operation = 'INCOMING'
      AND (${sqlFold(Prisma.sql`wms_reference`)} = ${ref} OR ${sqlFold(Prisma.sql`frozen_payload#>>'{data,0,dokumenKegiatan,0,nomorDokKegiatan}'`)} = ${ref}
        OR EXISTS(SELECT 1 FROM jsonb_path_query(frozen_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value) WHERE ${sqlFold(Prisma.sql`value #>> '{}'`)} = ${ref})))
    OR EXISTS(SELECT 1 FROM insw_tracking_log WHERE company_code = ${company} AND (${tracking}::bigint IS NULL OR id <> ${tracking})
      AND (${sqlFold(Prisma.sql`wms_id`)} = ${ref} OR transaction_type IN ('incoming','capital_goods_in') AND transaction_id = ${id}
        OR ${sqlFold(Prisma.sql`metadata->>'reference'`)} = ${ref}
        OR EXISTS(SELECT 1 FROM jsonb_path_query(insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value) WHERE ${sqlFold(Prisma.sql`value #>> '{}'`)} = ${ref}))) AS conflict`);
  return row?.conflict !== false;
}
export async function assertNoWmsHistory(db: DB, company: number, reference: string, id: number, tracking: bigint | null = null) {
  if (await incomingHistoryExists(db, company, reference, id, tracking)) fail('WMS_HISTORY_RECONCILIATION_REQUIRED');
  await assertNoOrphanDelivery(db, company);
}
/** FI recovery is evidence-based, never prefix adoption. No new HTTP exception. */
export async function assertHistoricalReplay(db: DB, payload: unknown, mode: 'PAYLOAD' | 'SOURCE' = 'PAYLOAD'): Promise<void> {
  const p = payload as { company_code: number; wms_id: string; incoming_date: string | Date };
  if (!reservedReference(p?.wms_id)) return;
  const date = p.incoming_date instanceof Date ? p.incoming_date.toISOString().slice(0, 10) : p.incoming_date;
  if (!Number.isInteger(p.company_code) || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('FI_HISTORY_IDENTITY_REQUIRED');
  const [proof] = await db.$queryRaw<{ owned: boolean; evidence: boolean; ambiguous: boolean }[]>(Prisma.sql`SELECT
    EXISTS(SELECT 1 FROM capital_goods_incoming_controls WHERE company_code = ${p.company_code} AND ${sqlFold(Prisma.sql`wms_id`)} = ${foldedReference(p.wms_id)}) AS owned,
    EXISTS(SELECT 1 FROM wms_transmission_logs WHERE company_code = ${p.company_code} AND wms_id = ${p.wms_id}
      AND action = 'WMS_PROCESS_INCOMING_GOODS' AND error_type IN ('ASYNC_PROCESSING_ERROR','ASYNC_RETRY_ERROR')
      AND wms_request_payload->>'company_code' = ${String(p.company_code)} AND wms_request_payload->>'wms_id' = ${p.wms_id}
      AND wms_request_payload->>'incoming_date' = ${date}
      AND (${mode === 'SOURCE'} OR wms_request_payload = ${JSON.stringify(payload)}::jsonb)
      AND ((imaps_error_response->>'transaction_type' = 'incoming_goods' AND imaps_error_response->>'processing_phase' = 'db_persistence')
        OR jsonb_path_exists(imaps_error_response, '$.** ? (@.error_type == "ASYNC_PROCESSING_ERROR" && @.imaps_error_response.processing_phase == "db_persistence" && @.imaps_error_response.transaction_type == "incoming_goods")'))) AS evidence,
    EXISTS(SELECT 1 FROM incoming_goods WHERE company_code = ${p.company_code} AND ${sqlFold(Prisma.sql`wms_id`)} = ${foldedReference(p.wms_id)}
      AND (wms_id <> ${p.wms_id} OR incoming_date <> ${date}::date)) AS ambiguous`);
  if (!proof || proof.owned || !proof.evidence || proof.ambiguous) fail('FI_HISTORY_RECONCILIATION_REQUIRED');
}
