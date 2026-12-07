import { Prisma } from '@prisma/client';
import { sqlFold, foldedReference } from '../capital-goods-incoming/namespace';
import { fail, type Scope } from './contracts';
import type { DB } from './repository';
import { statusHistoryDocumentPath } from '../capital-goods-incoming/status-history';
/** One bounded batch, only for otherwise actionable local sources. Cheap text
 * screening precedes document expansion. Not used for reference allocation. */
export async function deliveryConflicts(db: DB, scopes: Scope[], tracking: bigint | null = null) {
  if (!scopes.length) return new Set<string>();
  if (scopes.length > 100 || scopes.some(s => s.company !== scopes[0].company)) fail('BATCH_LIMIT', 400);
  const company = scopes[0].company;
  const candidates = scopes.map(s => ({ ...s, folded: foldedReference(s.reference) }));
  // Decode only document references before serializing a historical payload.
  // CASE guarantees the expensive compatibility screen runs only on candidates;
  // exact normalized equality below still decides whether a conflict exists.
  const documents = statusHistoryDocumentPath(scopes.map(s => s.reference));
  const rows = await db.$queryRaw<{ id: number; date: string }[]>(Prisma.sql`
    WITH p AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
      AS x(id int, date text, reference text, folded text)),
    patterns AS MATERIALIZED (SELECT array_agg('%' || replace(replace(replace(folded,
      chr(92), chr(92)||chr(92)), '%', chr(92)||'%'), '_', chr(92)||'_') || '%') AS refs FROM p),
    t AS MATERIALIZED (SELECT transaction_id, transaction_type, ${sqlFold(Prisma.sql`wms_id`)} AS ref,
      ${sqlFold(Prisma.sql`metadata->>'reference'`)} AS metadata_ref,
      ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)} FROM jsonb_array_elements(
        jsonb_path_query_array(insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan')) v(value)) AS refs
      FROM insw_tracking_log CROSS JOIN patterns WHERE company_code = ${company} AND (${tracking}::bigint IS NULL OR id <> ${tracking})
        AND (transaction_type IN ('outgoing','capital_goods_out') AND transaction_id IN (SELECT id FROM p)
          OR wms_id COLLATE "C" ILIKE ANY(patterns.refs) OR (metadata->>'reference') COLLATE "C" ILIKE ANY(patterns.refs)
          OR CASE WHEN jsonb_path_exists(insw_request_payload, ${documents}::jsonpath)
            THEN insw_request_payload::text COLLATE "C" ILIKE ANY(patterns.refs) ELSE false END)),
    q AS MATERIALIZED (SELECT ${sqlFold(Prisma.sql`wms_reference`)} AS ref,
      ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)} FROM jsonb_array_elements(
        jsonb_path_query_array(frozen_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan')) v(value)) AS refs
      FROM insw_queue_cycle CROSS JOIN patterns WHERE company_code = ${company} AND operation = 'OUTGOING'
        AND (wms_reference COLLATE "C" ILIKE ANY(patterns.refs) OR CASE WHEN jsonb_path_exists(frozen_payload, ${documents}::jsonpath)
          THEN frozen_payload::text COLLATE "C" ILIKE ANY(patterns.refs) ELSE false END)),
    w AS MATERIALIZED (SELECT ${sqlFold(Prisma.sql`wms_id`)} AS ref, ${sqlFold(Prisma.sql`wms_request_payload->>'wms_id'`)} AS payload_ref
      FROM wms_transmission_logs CROSS JOIN patterns
      WHERE (company_code = ${company} OR company_code IS NULL OR wms_request_payload->>'company_code' = ${String(company)})
        AND (wms_id COLLATE "C" ILIKE ANY(patterns.refs) OR (wms_request_payload->>'wms_id') COLLATE "C" ILIKE ANY(patterns.refs)))
    SELECT p.id, p.date FROM p WHERE
      EXISTS (SELECT 1 FROM t WHERE t.ref = p.folded OR t.metadata_ref = p.folded OR p.folded = ANY(t.refs)
        OR t.transaction_type IN ('outgoing','capital_goods_out') AND t.transaction_id = p.id)
      OR EXISTS (SELECT 1 FROM q WHERE q.ref = p.folded OR p.folded = ANY(q.refs))
      OR EXISTS (SELECT 1 FROM w WHERE w.ref = p.folded OR w.payload_ref = p.folded)`);
  return new Set(rows.map(r => `${r.id}/${r.date}`));
}
export async function assertDeliveryHistory(db: DB, company: number, reference: string, id: number, tracking: bigint | null = null) {
  // Date only labels this one exact source check; matching is by reference/header.
  if ((await deliveryConflicts(db, [{ company, reference, id, date: '' }], tracking)).size) fail('DELIVERY_HISTORY_REVIEW_REQUIRED');
}
