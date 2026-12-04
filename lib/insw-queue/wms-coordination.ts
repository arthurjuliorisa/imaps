import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type insw_queue_cycle } from '@prisma/client';
import { boundedText, canonicalIdentity } from './contracts';
import { lockIncomingBusinessReference, assertNoConflictingBusinessReference } from './incoming-handoff';
import { readPolicy } from './policy.repository';
import { verifiedPayload } from '../insw-worker/safety';
import { captureCompletedWmsSource } from '../insw-worker/completed-source-capture';

export class WmsAdmissionError extends Error {}
export const wmsLogTypes = ['incoming', 'outgoing', 'material_usage', 'production_output', 'adjustment', 'stock_opname'] as const;
/** Category policy only. SQL separately proves source/history/local inactivity.
 * SUPERSEDED is accepted only for an explicitly linked worker preflight. */
export function wmsResendEligible(cycle: Pick<insw_queue_cycle,
  'status' | 'delivery_state' | 'retry_index' | 'max_auto_retry_snapshot' | 'owner_token' | 'lease_until'> | null,
  metadata?: unknown, supersededParent = false) {
  const evidence = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown> : null;
  const held = !supersededParent && cycle?.status === 'HELD' || supersededParent && cycle?.status === 'SUPERSEDED';
  if (!cycle || !(cycle.status === 'FAILED' && cycle.delivery_state === 'KNOWN_FAILURE'
      || held && ['NOT_STARTED', 'POSSIBLY_STARTED', 'KNOWN_FAILURE'].includes(cycle.delivery_state))
    || !Number.isInteger(cycle.max_auto_retry_snapshot) || cycle.max_auto_retry_snapshot < 0 || cycle.max_auto_retry_snapshot > 10
    || !Number.isInteger(cycle.retry_index) || cycle.retry_index < 0 || cycle.retry_index > cycle.max_auto_retry_snapshot
    || cycle.owner_token !== null || cycle.lease_until !== null || !evidence) return false;
  return resendResponseCategoryEligible(evidence, {
    held, deliveryState: cycle.delivery_state,
    rateLimitExhausted: cycle.retry_index === cycle.max_auto_retry_snapshot,
  });
}

/** Response policy shared with direct CG IN. Queue-finalizer and exhausted-budget
 * cases require actual queue context; callers must never synthesize it. */
export function resendResponseCategoryEligible(evidence: Record<string, unknown>, context: {
  held?: boolean; deliveryState?: string; rateLimitExhausted?: boolean;
} = {}) {
  const { held = false, deliveryState, rateLimitExhausted = false } = context;
  // Permanent rejections have no remaining automatic retry under Option B,
  // even when their numeric budget is nonzero. No classifier is changed here.
  if (evidence.classification === 'PERMANENT_FAILURE') {
    return evidence.responseEvidence === 'COMPLETE' && (
      evidence.reasonCode === 'MISSING_ITEM_VALIDATION' && evidence.httpCode === 400 && evidence.providerStatus === false
      || evidence.reasonCode === 'AUTHORIZATION_FAILURE' && [401, 403].includes(evidence.httpCode as number));
  }
  // Manual risk decision only: SQL proves the linked attempt has ended, the
  // target is inactive and this is its latest outcome. A HELD cycle need not
  // itself be completed, and remaining numeric budget is not an auto retry.
  // The same branch recognizes only the durably linked SUPERSEDED parent.
  if (held && deliveryState === 'POSSIBLY_STARTED'
    && evidence.classification === 'TRANSIENT_FAILURE' && evidence.reasonCode === 'REQUEST_TIMEOUT'
    && evidence.responseEvidence === 'UNAVAILABLE' && evidence.adapter === 'WMS_QUEUE_FINALIZER'
    && ['REQUEST', 'BODY'].includes(String(evidence.phase)) && evidence.providerStatus === null) return true;
  // A drained invocation may have no final provider response. This narrow A21
  // case still requires the original finalizer log and completed attempt in SQL.
  if (held && deliveryState === 'NOT_STARTED' && evidence.classification === 'UNKNOWN'
    && evidence.reasonCode === 'NOT_STARTED' && evidence.responseEvidence === 'UNAVAILABLE'
    && evidence.adapter === 'WMS_QUEUE_FINALIZER' && evidence.phase === 'PREFLIGHT') return true;
  if (evidence.classification === 'UNKNOWN') {
    return evidence.responseEvidence === 'COMPLETE' && [
      'UNRECOGNIZED_CODE_02', 'CONTRADICTORY_RESPONSE', 'MALFORMED_RESPONSE', 'UNCLASSIFIED_RESPONSE',
    ].includes(String(evidence.reasonCode));
  }
  return !held && rateLimitExhausted
    && evidence.classification === 'TRANSIENT_FAILURE' && evidence.reasonCode === 'RATE_LIMIT_REJECTION'
    && evidence.responseEvidence === 'COMPLETE' && (evidence.providerStatus === false || evidence.providerStatus === null)
    && evidence.providerMessage === 'API rate limit exceeded' && evidence.httpCode === 429;
}

/** Correlated to p and l; bounded page/one-log association checks, never a replay scan. */
function originalAssociation() {
  const goods = [
    ['INCOMING', 'incoming_goods', 'incoming_date'], ['OUTGOING', 'outgoing_goods', 'outgoing_date'],
    ['MATERIAL_USAGE', 'material_usages', 'transaction_date'], ['PRODUCTION_OUTPUT', 'production_outputs', 'transaction_date'],
  ].map(([operation, table, date]) => Prisma.sql`(p.operation::text = ${operation}
    AND p.source_revision = 'ACCEPTED_WMS_ID'
    AND p.identity_key = concat('["insw-v1",', p.company_code, ',"', p.operation::text, '","WMS_REFERENCE",',
      to_json(p.wms_reference)::text, ',"ACCEPTED_WMS_ID",', to_json(p.business_date)::text, ']')
    AND (SELECT count(*) FROM ${Prisma.raw(table)} g WHERE g.company_code = p.company_code
      AND g.wms_id = p.wms_reference AND g.deleted_at IS NULL) = 1
    AND EXISTS (SELECT 1 FROM ${Prisma.raw(table)} g WHERE g.id = l.transaction_id AND g.company_code = p.company_code
      AND g.wms_id = p.wms_reference AND g.deleted_at IS NULL AND to_char(g.${Prisma.raw(date)}, 'YYYY-MM-DD') = p.business_date
      ${operation === 'OUTGOING' ? Prisma.sql`AND g.scrap_transaction_id IS NULL` : Prisma.empty}
      ${operation === 'MATERIAL_USAGE' || operation === 'PRODUCTION_OUTPUT' ? Prisma.sql`AND p.frozen_payload#>>'{data,0,kdKegiatan}' =
        CASE WHEN g.reversal = 'Y' THEN ${operation === 'PRODUCTION_OUTPUT' ? '31' : '30'} ELSE ${operation === 'PRODUCTION_OUTPUT' ? '30' : '31'} END` : Prisma.empty}))`);
  return Prisma.sql`(${Prisma.join(goods, ' OR ')} OR (
    p.operation = 'ADJUSTMENT' AND p.source_revision = 'COMMITTED_SOURCE'
    AND EXISTS (SELECT 1 FROM adjustments g WHERE g.id = l.transaction_id AND g.company_code = p.company_code
      AND g.wms_id = p.wms_reference AND g.deleted_at IS NULL AND to_char(g.transaction_date, 'YYYY-MM-DD') = p.business_date
      AND p.identity_key = concat('["insw-v1",', p.company_code, ',"ADJUSTMENT","SOURCE_HEADER",',
        to_json(g.id::text)::text, ',"COMMITTED_SOURCE",', to_json(p.business_date)::text, ']'))
    ) OR (p.operation = 'STOCK_OPNAME' AND EXISTS (
      SELECT 1 FROM wms_stock_opnames g WHERE g.id = l.transaction_id AND g.id BETWEEN 1 AND 2147483647
        AND g.company_code = p.company_code AND g.wms_id = p.wms_reference AND g.status = 'CONFIRMED' AND g.confirmed_at IS NOT NULL
        AND to_char(g.document_date, 'YYYY-MM-DD') = p.business_date
        AND p.source_revision = concat('CONFIRMED:', to_char(g.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        AND p.identity_key = concat('["insw-v1",', p.company_code, ',"STOCK_OPNAME","SOURCE_HEADER",',
          to_json(g.id::text)::text, ',', to_json(p.source_revision)::text, ',', to_json(p.business_date)::text, ']'))))`;
}

export async function wmsLogResendEligibility(db: PrismaClient | Prisma.TransactionClient, companyCode: number, ids: bigint[], successorId?: string) {
  if (!ids.length) return new Set<string>();
  const rows = await db.$queryRaw<(Pick<insw_queue_cycle, 'status' | 'delivery_state' | 'retry_index' | 'max_auto_retry_snapshot' | 'owner_token' | 'lease_until'> & { id: bigint; metadata: unknown; frozen_payload: unknown; payload_sha256: string })[]>(Prisma.sql`SELECT l.id, jsonb_build_object(
      'adapter', l.metadata->'adapter', 'phase', l.metadata->'phase',
      'classification', l.metadata->'classification', 'reasonCode', l.metadata->'reasonCode',
      'responseEvidence', l.metadata->'responseEvidence', 'providerStatus', l.metadata->'providerStatus',
      'httpCode', l.metadata->'httpCode', 'providerMessage', l.metadata->'providerMessage') AS metadata, p.status, p.delivery_state, p.retry_index, p.max_auto_retry_snapshot, p.owner_token, p.lease_until, p.frozen_payload, p.payload_sha256 FROM insw_tracking_log l
    JOIN insw_queue_attempt a ON a.id = l.queue_attempt_id JOIN insw_queue_cycle p ON p.id = a.queue_id
    JOIN companies c ON c.code = p.company_code AND c.company_type = 'SEZ'
    WHERE l.id IN (${Prisma.join(ids)}) AND l.company_code = ${companyCode}
      AND l.transaction_type = lower(p.operation::text) AND p.operation::text IN (${Prisma.join([...wmsLogTypes].map(t => t.toUpperCase()))})
      AND l.insw_status = 'FAILED' AND p.company_code = l.company_code AND p.company_code IN (1370, 1380)
      AND (p.status = 'FAILED' AND p.delivery_state = 'KNOWN_FAILURE'
        ${successorId ? Prisma.empty : Prisma.sql`OR p.status = 'HELD' AND p.delivery_state <> 'KNOWN_SUCCESS'`}
        ${successorId ? Prisma.sql`OR p.status = 'SUPERSEDED' AND EXISTS (
          SELECT 1 FROM insw_manual_supersession retired WHERE retired.parent_queue_id = p.id
            AND retired.successor_queue_id = ${successorId}::uuid AND retired.source_log_id = l.id AND retired.commitment)` : Prisma.empty})
      AND p.owner_token IS NULL AND p.lease_until IS NULL
      AND a.completed_at IS NOT NULL AND l.wms_id = p.wms_reference
      AND l.insw_request_payload = p.frozen_payload
      AND jsonb_typeof(p.frozen_payload) = 'object' AND p.frozen_payload <> '{}'::jsonb
      AND CASE WHEN jsonb_typeof(p.frozen_payload->'data') = 'array' THEN jsonb_array_length(p.frozen_payload->'data') = 1 ELSE false END
      AND CASE WHEN jsonb_typeof(p.frozen_payload#>'{data,0,dokumenKegiatan}') = 'array'
        THEN jsonb_array_length(p.frozen_payload#>'{data,0,dokumenKegiatan}') = 1 ELSE false END
      AND CASE WHEN jsonb_typeof(p.frozen_payload#>'{data,0,dokumenKegiatan,0,barangTransaksi}') = 'array'
        THEN jsonb_array_length(p.frozen_payload#>'{data,0,dokumenKegiatan,0,barangTransaksi}') > 0 ELSE false END
      AND p.frozen_payload#>>'{data,0,dokumenKegiatan,0,nomorDokKegiatan}' = p.wms_reference
      AND (p.operation NOT IN ('INCOMING', 'OUTGOING', 'ADJUSTMENT', 'STOCK_OPNAME') OR
        p.frozen_payload#>>'{data,0,kdKegiatan}' = CASE p.operation WHEN 'INCOMING' THEN '30' WHEN 'OUTGOING' THEN '31'
          WHEN 'ADJUSTMENT' THEN '33' WHEN 'STOCK_OPNAME' THEN '32' END)
      AND (p.operation NOT IN ('ADJUSTMENT', 'STOCK_OPNAME') OR (
        p.frozen_payload#>>'{data,0,dokumenKegiatan,0,tanggalKegiatan}' = concat(substring(p.business_date, 9, 2), '-', substring(p.business_date, 6, 2), '-', substring(p.business_date, 1, 4))
        AND p.frozen_payload#>>'{data,0,dokumenKegiatan,0,namaEntitas}' = p.company_code::text))
      AND NOT EXISTS (SELECT 1 FROM insw_queue_cycle active WHERE active.identity_key = p.identity_key
        AND active.status IN ('READY', 'CLAIMED', 'REMOTE_SUCCEEDED', 'HELD') AND active.id <> p.id
        ${successorId ? Prisma.sql`AND active.id <> ${successorId}::uuid` : Prisma.empty})
      AND NOT EXISTS (SELECT 1 FROM insw_queue_cycle target_owned WHERE target_owned.identity_key = p.identity_key
        AND (target_owned.owner_token IS NOT NULL OR target_owned.lease_until IS NOT NULL)
        ${successorId ? Prisma.sql`AND target_owned.id <> ${successorId}::uuid` : Prisma.empty})
      AND NOT EXISTS (SELECT 1 FROM insw_queue_cycle history WHERE history.identity_key = p.identity_key
        AND (history.delivery_state = 'KNOWN_SUCCESS' OR history.status IN ('SUCCEEDED', 'REMOTE_SUCCEEDED')))
      AND NOT EXISTS (SELECT 1 FROM insw_queue_attempt unfinished JOIN insw_queue_cycle history ON history.id = unfinished.queue_id
        WHERE history.identity_key = p.identity_key
          AND (unfinished.delivery_state = 'KNOWN_SUCCESS' OR (unfinished.completed_at IS NULL
            ${successorId ? Prisma.sql`AND history.id <> ${successorId}::uuid` : Prisma.empty})))
      AND NOT EXISTS (SELECT 1 FROM insw_dispatch_gate gate JOIN insw_queue_attempt busy ON busy.id = gate.busy_attempt_id
        JOIN insw_queue_cycle history ON history.id = busy.queue_id WHERE history.identity_key = p.identity_key
          ${successorId ? Prisma.sql`AND history.id <> ${successorId}::uuid` : Prisma.empty})
      AND insw_manual_enqueue_gate_safe(p.identity_key, ${successorId ?? null}::uuid)
      AND NOT EXISTS (SELECT 1 FROM insw_admin_resolution r WHERE r.queue_id = p.id)
      -- Retry index is persisted execution order, unique within a cycle. A
      -- historical failure must never inherit the terminal cycle's eligibility.
      AND a.retry_index = p.retry_index
      AND NOT EXISTS (SELECT 1 FROM insw_queue_attempt newer_attempt
        WHERE newer_attempt.queue_id = p.id AND newer_attempt.retry_index > a.retry_index)
      -- The finalizer writes one outcome log per attempt. Fail closed if that
      -- association is ambiguous rather than choosing an arbitrary log ID.
      AND NOT EXISTS (SELECT 1 FROM insw_tracking_log sibling
        WHERE sibling.queue_attempt_id = a.id AND sibling.id <> l.id)
      AND NOT EXISTS (SELECT 1 FROM insw_queue_cycle newer WHERE newer.identity_key = p.identity_key AND newer.cycle > p.cycle
        ${successorId ? Prisma.sql`AND newer.id <> ${successorId}::uuid` : Prisma.empty})
      AND NOT EXISTS (SELECT 1 FROM insw_queue_cycle conflict WHERE conflict.company_code = p.company_code
        AND conflict.operation = p.operation AND conflict.wms_reference = p.wms_reference AND conflict.identity_key <> p.identity_key)
      AND NOT EXISTS (SELECT 1 FROM insw_tracking_log conflict WHERE conflict.company_code = p.company_code
        AND conflict.transaction_type = l.transaction_type
        AND (conflict.wms_id = p.wms_reference OR conflict.transaction_id = l.transaction_id)
        AND (conflict.insw_status = 'SUCCESS' OR conflict.queue_attempt_id IS NULL
          OR conflict.wms_id IS DISTINCT FROM p.wms_reference OR conflict.transaction_id IS DISTINCT FROM l.transaction_id))
      AND ${originalAssociation()}`);
  return new Set(rows.filter(row => {
    if (!wmsResendEligible(row, row.metadata, !!successorId)) return false;
    try { verifiedPayload(row.frozen_payload, row.payload_sha256); return true; } catch { return false; }
  }).map(row => row.id.toString()));
}

/** Copies the original frozen request under C1's identity and latest-row locks. */
export async function resendWmsLog(db: PrismaClient, companyCode: number, logId: bigint, operator: string, reason: string, commitment = false) {
  if (commitment !== true) throw new WmsAdmissionError('Manual resend risk acknowledgement required');
  boundedText(operator, 'operator', 100); boundedText(reason, 'resend reason', 500);
  return db.$transaction(async tx => {
    const log = await tx.insw_tracking_log.findFirst({ where: { id: logId, company_code: companyCode },
      select: { metadata: true, queue_attempt: { select: { queue: { select: { id: true, identity_key: true, operation: true, wms_reference: true } } } } } });
    const prior = log?.queue_attempt?.queue;
    if (!prior) throw new WmsAdmissionError('Original queue attempt required');
    if (!prior.wms_reference) throw new WmsAdmissionError('Stable WMS reference required');
    const scope = { companyCode, operation: prior.operation, wmsReference: prior.wms_reference };
    // Match worker/admin lock order; preserve global ownership through admission.
    const gate = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM insw_dispatch_gate WHERE id = 1 FOR UPDATE`;
    if (gate.length !== 1) throw new WmsAdmissionError('Manual Resend unavailable: dispatch gate missing');
    await lockIncomingBusinessReference(tx, scope);
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prior.identity_key}, 0))::text`;
    const [latest] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM insw_queue_cycle
      WHERE identity_key = ${prior.identity_key} ORDER BY cycle DESC LIMIT 1 FOR UPDATE`;
    if (latest?.id !== prior.id || !(await wmsLogResendEligibility(tx, companyCode, [logId])).has(logId.toString())) {
      throw new WmsAdmissionError('Manual Resend unavailable: terminal frozen source, approved outcome evidence, completed local attempts, inactive ownership and no eligible automatic retry required');
    }
    await assertNoConflictingBusinessReference(tx, scope, prior.identity_key);
    const policy = await readPolicy(tx);
    // The status change, successor and durable audit commit together. Attempts,
    // delivery state and hold reason are deliberately never rewritten here.
    const successorId = randomUUID();
    const retired = await tx.$queryRaw<{ id: string }[]>`UPDATE insw_queue_cycle
      SET status = 'SUPERSEDED', completed_at = clock_timestamp()
      WHERE id = ${prior.id}::uuid AND status = 'HELD'
        AND owner_token IS NULL AND lease_until IS NULL RETURNING id`;
    const [cycle] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO insw_queue_cycle
      (id, company_code, operation, identity_key, source_revision, business_date, wms_reference,
       cycle, intent, requested_by, source_log_id, frozen_payload, payload_sha256, max_auto_retry_snapshot)
      SELECT ${successorId}::uuid, company_code, operation, identity_key, source_revision, business_date, wms_reference,
        cycle + 1, 'MANUAL_RESUBMIT', ${operator}, ${logId}, frozen_payload, payload_sha256, ${Math.min(10, policy.max_auto_retry)}
      FROM insw_queue_cycle WHERE id = ${prior.id}::uuid RETURNING id`;
    if (retired.length) await tx.$executeRaw`INSERT INTO insw_manual_supersession
      (parent_queue_id, successor_queue_id, source_log_id, operator, reason, commitment)
      VALUES (${prior.id}::uuid, ${cycle.id}::uuid, ${logId}, ${operator}, ${reason}, true)`;
    // Read metadata after the admission locks rather than overwriting a stale audit.
    const currentLog = await tx.insw_tracking_log.findFirst({ where: { id: logId, company_code: companyCode }, select: { metadata: true } });
    const metadata = currentLog!.metadata && typeof currentLog!.metadata === 'object' && !Array.isArray(currentLog!.metadata) ? currentLog!.metadata : {};
    await tx.insw_tracking_log.update({ where: { id: logId }, data: { metadata: {
      ...metadata, manual_resend: { operator, reason, commitment: true, ...(retired.length ? { prior_status: 'HELD', supersession: true } : {}), queue_id: cycle.id, prior_queue_id: prior.id, authorized_at: new Date().toISOString() },
    } } });
    return { success: true, status: 'accepted', message: 'Frozen WMS delivery cycle accepted in queue; not yet delivered to INSW.', queue_id: cycle.id };
  });
}

export async function verifyWmsManualCycle(db: PrismaClient, cycle: Pick<insw_queue_cycle,
  'id' | 'operation' | 'source_log_id' | 'identity_key' | 'cycle' | 'payload_sha256' | 'company_code'>) {
  if (!cycle.source_log_id) throw new Error('MANUAL_RESEND_SOURCE_LOG_REQUIRED');
  const log = await db.insw_tracking_log.findFirst({ where: { id: cycle.source_log_id, company_code: cycle.company_code,
    transaction_type: cycle.operation.toLowerCase(), insw_status: 'FAILED' },
    select: { metadata: true, queue_attempt: { select: { queue: { select: { status: true, delivery_state: true,
      retry_index: true, max_auto_retry_snapshot: true, owner_token: true, lease_until: true, identity_key: true, cycle: true, payload_sha256: true } } } } } });
  const parent = log?.queue_attempt?.queue;
  const audit = (log?.metadata as { manual_resend?: { commitment?: boolean; queue_id?: string } } | null)?.manual_resend;
  // Previously admitted rate-limit cycles keep their historical audit contract.
  // Newly eligible categories must carry the explicit operator risk decision.
  const expandedCategory = (log?.metadata as { reasonCode?: string } | null)?.reasonCode !== 'RATE_LIMIT_REJECTION';
  if (expandedCategory && audit?.commitment !== true) throw new Error('INVALID_WMS_MANUAL_SUCCESSOR');
  if (!parent || !wmsResendEligible(parent, log?.metadata, true) || parent.identity_key !== cycle.identity_key || parent.cycle + 1 !== cycle.cycle
    || parent.payload_sha256 !== cycle.payload_sha256
    || (log?.metadata as { manual_resend?: { queue_id?: string } } | null)?.manual_resend?.queue_id !== cycle.id) {
    throw new Error('INVALID_WMS_MANUAL_SUCCESSOR');
  }
  // Repeat exact source/history/latest-attempt checks before the request can start.
  if (!(await wmsLogResendEligibility(db, cycle.company_code, [cycle.source_log_id], cycle.id)).has(String(cycle.source_log_id))) {
    throw new Error('INVALID_WMS_MANUAL_SUCCESSOR');
  }
}

/** Outgoing ID selection is never authority: require an existing trusted capture
 * or WMS acceptance log, then use the same exact reference/date resolver. */
export async function submitOutgoingOriginals(db: PrismaClient, companyCode: number, selections: unknown, byReference: boolean, actor: string) {
  if (![1370, 1380].includes(companyCode)) throw new WmsAdmissionError('SEZ_COMPANY_REQUIRED');
  if (!Array.isArray(selections) || !selections.length || selections.length > 100
    || selections.some(id => byReference ? typeof id !== 'string' || !id.trim() || id.length > 100
      : typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) throw new WmsAdmissionError('Select 1 to 100 persisted WMS originals');
  boundedText(actor, 'request actor', 100);
  const values = [...new Set(selections)];
  const rows = await db.$queryRaw<{ id: number; wms_id: string; outgoing_date: Date }[]>(Prisma.sql`
    SELECT g.id, g.wms_id, g.outgoing_date FROM outgoing_goods g JOIN companies c ON c.code = g.company_code AND c.company_type = 'SEZ'
    WHERE g.company_code = ${companyCode} AND ${byReference ? Prisma.sql`g.wms_id IN (${Prisma.join(values)})` : Prisma.sql`g.id IN (${Prisma.join(values)})`}
      AND g.deleted_at IS NULL AND g.scrap_transaction_id IS NULL
      AND (SELECT count(*) FROM outgoing_goods s WHERE s.company_code = g.company_code AND s.wms_id = g.wms_id AND s.deleted_at IS NULL) = 1
      AND (EXISTS (SELECT 1 FROM wms_transmission_logs w WHERE w.company_code = g.company_code AND w.wms_id = g.wms_id
        AND w.action IN ('WMS_PROCESS_OUTGOING_GOODS', 'WMS_PROCESS_OUTGOING_GOODS_RETRY') AND w.transmission_status = 'SUCCESS')
        OR EXISTS (SELECT 1 FROM insw_queue_cycle q WHERE q.company_code = g.company_code AND q.operation = 'OUTGOING'
          AND q.wms_reference = g.wms_id AND q.business_date = to_char(g.outgoing_date, 'YYYY-MM-DD') AND q.intent = 'SOURCE_COMMIT' AND q.source_log_id IS NULL))`);
  if (rows.length !== values.length) throw new WmsAdmissionError('Eligible persisted WMS Outgoing originals required for every selection');
  const results: { source_id: number; queue_id?: string; status: string; message: string }[] = [];
  for (const row of rows) {
    try {
      const result = await captureCompletedWmsSource(db, { operation: 'OUTGOING', companyCode, wmsReference: row.wms_id,
        businessDate: row.outgoing_date.toISOString().slice(0, 10), revision: 'ACCEPTED_WMS_ID', requestedBy: actor,
        completion: 'EXISTING_BUSINESS_COMPLETION_RESOLVED' });
      results.push({ source_id: row.id, queue_id: result.id, status: result.created ? 'accepted' : 'already_captured', message: '' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Outgoing manual capture failed; no DIRECT fallback', { sourceId: row.id, message });
      results.push({ source_id: row.id, status: message === 'LEGACY_DELIVERY_REQUIRES_INVESTIGATION_OR_LOCAL_REPAIR' ? 'not_eligible' : 'capture_failed', message });
    }
  }
  const keys = rows.map(row => canonicalIdentity({ kind: 'WMS_REFERENCE', operation: 'OUTGOING', companyCode,
    reference: row.wms_id, businessDate: row.outgoing_date.toISOString().slice(0, 10), revision: 'ACCEPTED_WMS_ID' }).key);
  const latest = await db.$queryRaw<{ id: string; identity_key: string; status: string }[]>`SELECT DISTINCT ON (identity_key)
    id, identity_key, status FROM insw_queue_cycle WHERE identity_key IN (${Prisma.join(keys)}) ORDER BY identity_key, cycle DESC`;
  const byKey = new Map(latest.map(row => [row.identity_key, row]));
  results.forEach((result, i) => {
    const cycle = byKey.get(keys[i]);
    if (result.status === 'already_captured') result.status = cycle && ['READY', 'CLAIMED'].includes(cycle.status) ? 'already_pending' : 'not_eligible';
    if (cycle) result.queue_id = cycle.id;
  });
  return { success: results.every(r => ['accepted', 'already_pending'].includes(r.status)),
    status: results.some(r => r.status === 'accepted') ? 'accepted' : results.some(r => r.status === 'already_pending') ? 'already_pending' : 'not_eligible',
    message: 'Queue acceptance is not remote INSW delivery; terminal or held originals require separate handling.', total: results.length,
    accepted_count: results.filter(r => r.status === 'accepted').length, failed_count: results.filter(r => r.status === 'capture_failed').length, results };
}
