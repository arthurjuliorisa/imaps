import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { INSWIntegrationService } from '../services/insw-integration.service';
import { resolveInswCompanyConfig } from '../config/insw-company-config';
import { classifyResponse } from '../insw-worker/classification';
import { resendResponseCategoryEligible } from '../insw-queue/wms-coordination';
import { sqlFold } from '../capital-goods-incoming/namespace';
import { performSingleAttempt, boundedOutcome, sha256, type Frozen, type Outcome } from '../capital-goods-incoming/send';
import { ITEM_TYPE_TO_INSW_CATEGORY, INSW_ENDPOINTS } from '../types/insw-api.types';
import { fail, type Actor, type Scope, type Control } from './contracts';
import { readOwned, sourceInput, validateMasters, type DB } from './repository';
import { assertDeliveryHistory } from './history';
type ResendEvidence = { scope: Scope; version: number; body: string; hash: string; sourceHash: string; mappingHash: string };
function assertPayloadCoverage(o: Awaited<ReturnType<typeof readOwned>>, payload: import('../types/insw-api.types').INSWTransaksiPayload, uoms: ReadonlyMap<string, string>) {
  const docs = payload.data[0]?.dokumenKegiatan;
  if (payload.data.length !== 1 || payload.data[0].kdKegiatan !== '31' || docs?.length !== 1
    || docs[0].nomorDokKegiatan !== o.header.wms_id || docs[0].tanggalKegiatan !== o.header.outgoing_date.toISOString().slice(0, 10).split('-').reverse().join('-')
    || docs[0].namaEntitas !== o.header.recipient_name) fail('PAYLOAD_LINKAGE_MISMATCH');
  const expected = o.items.map(i => JSON.stringify([ITEM_TYPE_TO_INSW_CATEGORY[i.item_type], i.item_code, i.item_name, Number(i.qty), uoms.get(i.uom.toUpperCase()), Number(i.amount)])).sort();
  const actual = docs[0].barangTransaksi.map(i => JSON.stringify([i.kdKategoriBarang, i.kdBarang, i.uraianBarang, i.jumlah, i.kdSatuan, i.nilai])).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('INCOMPLETE_PAYLOAD_COVERAGE');
}
function metadata(scope: Scope, version: number, claim: string, destination: 'TEST' | 'REAL') {
  return { provenance: 'LOCAL_CAPITAL_GOODS_OUT_V1', ...scope, version, claim, destination, preparedAt: new Date().toISOString() };
}
function outcomeData(o: Outcome, armedMetadata: Prisma.JsonObject) {
  const { response, ...diagnostics } = o;
  const message = response && typeof response === 'object' && !Array.isArray(response) && 'message' in response && typeof response.message === 'string'
    ? response.message.trim().slice(0, 2000) : null;
  // Tracking reports the observed attempt; control retains the conservative delivery classification.
  const failed = o.state === 'REJECTED' || o.state === 'UNKNOWN' && o.http !== null && o.http >= 400 && o.http <= 599;
  const http = o.http === null ? null : { httpStatus: o.http, httpStatusText: o.evidence.statusText ?? '', contentType: o.evidence.contentType };
  const object = response !== null && typeof response === 'object' && !Array.isArray(response) ? response : null;
  // Use the existing response fields. Wrap conflicting provider fields intact in data;
  // observed HTTP values must neither overwrite evidence nor be replaced by provider JSON.
  const conflict = object && http && Object.entries(http).some(([key, value]) => key in object && object[key] !== value);
  const recorded = http ? { ...(object && !conflict ? object : { data: response }), ...http } : response;
  return { insw_status: failed ? 'FAILED' : o.state,
    insw_response: recorded === null ? Prisma.DbNull : recorded,
    insw_error: o.state === 'SUCCESS' ? null : message || o.code,
    metadata: { ...armedMetadata, capitalGoodsOutOutcome: diagnostics }, sent_at: new Date(o.observedAt) };
}
function assertClaim(o: Awaited<ReturnType<typeof readOwned>>, version: number, claim: string, state: string, tracking: bigint) {
  const c = o.control;
  if (c.version !== version || c.locked_version !== version || c.lock_kind !== 'SEZ' || c.claim_id !== claim || c.tracking_log_id !== tracking || c.send_state !== state) fail('SEND_CLAIM_MISMATCH');
}
/** Bounded page lookup, also used under the receipt row lock at admission/arm.
 * No synthetic queue cycle, retry budget or finalizer evidence is introduced. */
export async function outgoingResendEvidence(db: DB, company: number, ids: bigint[], currentTracking?: bigint) {
  const eligible = new Map<string, ResendEvidence>();
  if (!ids.length || ids.length > 100) return eligible;
  let config: ReturnType<typeof resolveInswCompanyConfig>;
  try { config = resolveInswCompanyConfig(company); } catch { return eligible; }
  const history = await db.insw_tracking_log.findMany({ where: { id: { in: ids }, company_code: company, transaction_type: 'capital_goods_out' } });
  // Reject failed rows without local direct delivery evidence before loading
  // source items, mappings, or company history. The full proof remains below.
  let logs = history.filter(log => {
    const metadata = log.metadata as Prisma.JsonObject | null;
    const outcome = metadata?.capitalGoodsOutOutcome as Prisma.JsonObject | undefined;
    const evidence = outcome?.evidence as Prisma.JsonObject | undefined;
    return log.transaction_id !== null && log.queue_attempt_id === null && log.retry_count === 0 &&
      log.insw_activity_code === '31' && ['FAILED', 'UNKNOWN', 'REJECTED'].includes(log.insw_status) &&
      log.sent_at !== null && typeof log.insw_request_payload === 'string' &&
      metadata?.provenance === 'LOCAL_CAPITAL_GOODS_OUT_V1' && metadata.company === company &&
      metadata.id === log.transaction_id && metadata.reference === log.wms_id &&
      evidence?.state === 'COMPLETE';
  });
  if (!logs.length) return eligible;
  const controls = await db.$queryRaw<Control[]>`SELECT * FROM capital_goods_outgoing_controls WHERE company_code = ${company} AND outgoing_good_id = ANY(${logs.map(l => l.transaction_id!)}::int[])`;
  const controlMap = new Map(controls.map(c => [`${c.outgoing_good_id}/${c.outgoing_date.toISOString().slice(0,10)}`, c]));
  logs = logs.filter(log => {
    const m = log.metadata as Prisma.JsonObject;
    const c = controlMap.get(`${log.transaction_id}/${m.date}`);
    return c && c.wms_id === log.wms_id && c.version === m.version && c.lock_kind === 'SEZ' && c.locked_version === c.version
      && c.tracking_log_id === (currentTracking ?? log.id)
      && (currentTracking ? ['CLAIMED','FROZEN'].includes(c.send_state) : ['REJECTED','UNKNOWN'].includes(c.send_state) && c.claim_id === m.claim);
  });
  if (!logs.length) return eligible;
  const [headers, items, mappings, owner] = await Promise.all([
    db.outgoing_goods.findMany({ where: { company_code: company, id: { in: logs.flatMap(l => l.transaction_id === null ? [] : [l.transaction_id]) }, deleted_at: null } }),
    db.outgoing_good_items.findMany({ where: { outgoing_good_company: company, outgoing_good_id: { in: logs.flatMap(l => l.transaction_id === null ? [] : [l.transaction_id]) }, deleted_at: null }, orderBy: { id: 'asc' } }),
    db.insw_uom_mapping.findMany({ where: { is_active: true }, orderBy: { wms_uom: 'asc' } }),
    db.companies.findUnique({ where: { code: company } }),
  ]);
  if (!owner || owner.status !== 'ACTIVE' || owner.deleted_at || owner.company_type !== 'SEZ') return eligible;
  const headerMap = new Map(headers.map(h => [`${h.id}/${h.outgoing_date.toISOString().slice(0,10)}`, h]));
  const itemMap = new Map<string, typeof items>();
  for (const i of items) { const key = `${i.outgoing_good_id}/${i.outgoing_good_date.toISOString().slice(0,10)}`; const group = itemMap.get(key) ?? []; group.push(i); itemMap.set(key, group); }
  const mappingHash = sha256(JSON.stringify(mappings));
  const uoms = new Map(mappings.map(m => [m.wms_uom.toUpperCase(), m.insw_uom]));
  const sourceHashes = new Map<string, string>();
  const receiptHashes: string[] = [];
  const receipts = headers.flatMap(h => {
    const c = controlMap.get(`${h.id}/${h.outgoing_date.toISOString().slice(0,10)}`);
    const group = itemMap.get(`${h.id}/${h.outgoing_date.toISOString().slice(0,10)}`);
    if (!c || !group?.length || h.scrap_transaction_id !== null || group.some(i => i.scrap_transaction_item_id !== null)) return [];
    const input = sourceInput({ control: c, header: h, items: group });
    const hash = sha256(JSON.stringify(input));
    sourceHashes.set(`${h.id}/${h.outgoing_date.toISOString().slice(0, 10)}`, hash);
    receiptHashes.push(hash);
    return [input];
  });
  const invalid = new Set<number>();
  try { await validateMasters(db, company, receipts, invalid, mappings); } catch { return eligible; }
  const validSources = new Set(receiptHashes.filter((_, index) => !invalid.has(index)));
  for (const log of logs) {
    try {
      const m = log.metadata as Prisma.JsonObject; const outcome = m?.capitalGoodsOutOutcome as Prisma.JsonObject;
      const evidence = outcome?.evidence as Prisma.JsonObject;
      const key = `${log.transaction_id}/${m?.date}`; const c = controlMap.get(key); const h = headerMap.get(key); const group = itemMap.get(key);
      if (log.transaction_id === null || log.insw_activity_code !== '31' || !c || !h || !group?.length || c.tracking_log_id !== (currentTracking ?? log.id)
        || c.lock_kind !== 'SEZ' || c.locked_version !== c.version
        || (!currentTracking && (!['REJECTED','UNKNOWN'].includes(c.send_state) || c.outcome_code !== outcome?.code || c.send_state !== outcome?.state || c.claim_id !== m.claim))
        || (currentTracking && !['CLAIMED','FROZEN'].includes(c.send_state))
        || h.wms_id !== log.wms_id || c.wms_id !== log.wms_id || log.queue_attempt_id !== null || log.retry_count !== 0
        || !['FAILED','UNKNOWN','REJECTED'].includes(log.insw_status) || !log.sent_at || (!c.armed_at && !currentTracking)
        || m.provenance !== 'LOCAL_CAPITAL_GOODS_OUT_V1' || m.company !== company || m.id !== log.transaction_id || m.reference !== log.wms_id || m.version !== c.version
        || typeof m.claim !== 'string' || !m.armedAt || m.mayInvoke !== true || !m.frozenAt || !m.preparedAt
        || m.destination !== (config.useTestMode ? 'TEST' : 'REAL') || m.destinationBinding !== sha256(JSON.stringify([company, config.useTestMode, config.apiKey, config.uniqueKey]))
        || m.endpoint !== (config.useTestMode ? INSW_ENDPOINTS.transaksi.temp : INSW_ENDPOINTS.transaksi.real)
        || !validSources.has(String(m.sourceHash))
        || typeof log.insw_request_payload !== 'string' || sha256(log.insw_request_payload) !== m.payloadHash || m.mappingHash !== mappingHash
        || sourceHashes.get(key) !== m.sourceHash
        || group.some(i => !['HIBE-M','HIBE-E','HIBE-T'].includes(i.item_type))
        || !['JSON','TEXT'].includes(String(evidence?.format)) || evidence?.state !== 'COMPLETE' || !['UNKNOWN','REJECTED'].includes(String(outcome?.state))
        || typeof outcome.http !== 'number' || !Number.isInteger(outcome.http) || typeof outcome.observedAt !== 'string'
        || new Date(outcome.observedAt).getTime() !== log.sent_at.getTime() || !Number.isInteger(outcome.bytes) || Number(outcome.bytes) < 1 || Number(outcome.bytes) > 65536) continue;
      const times = [m.preparedAt, m.frozenAt, m.armedAt, outcome.observedAt].map(t => typeof t === 'string' ? Date.parse(t) : NaN);
      if (times.some((t, index) => !Number.isFinite(t) || index > 0 && t < times[index - 1])) continue;
      const payload = JSON.parse(log.insw_request_payload);
      try { assertPayloadCoverage({ control: c, header: h, items: group }, payload, uoms); } catch { continue; }
      const stored = log.insw_response as Prisma.JsonObject;
      if (!stored || stored.httpStatus !== outcome.http || stored.httpStatusText !== (evidence.statusText ?? '') || stored.contentType !== evidence.contentType) continue;
      const response = evidence.format === 'TEXT' ? (stored.data as Prisma.JsonObject)?.rawResponse ?? stored.rawResponse
        : stored.data !== undefined && Object.keys(stored).every(k => ['data','httpStatus','httpStatusText','contentType'].includes(k)) ? stored.data : stored;
      // Reuse the direct reader's conservative contradiction handling as well as
      // the classifier. This is an in-memory Response, never an HTTP request.
      const verified = await boundedOutcome(new Response(evidence.format === 'TEXT' ? String(response) : JSON.stringify(response), { status: outcome.http }), payload, new AbortController().signal);
      const classification = classifyResponse(outcome.http, response, payload);
      if (verified.code !== outcome.code || verified.state !== outcome.state || !resendResponseCategoryEligible({ classification: verified.code === 'CONTRADICTORY_RESPONSE' ? 'UNKNOWN' : classification.kind, reasonCode: outcome.code,
        responseEvidence: evidence.state, httpCode: outcome.http, providerStatus: response && typeof response === 'object' ? (response as Prisma.JsonObject).status : null })) continue;
      eligible.set(String(log.id), { scope: { company, id: log.transaction_id, date: String(m.date), reference: log.wms_id! }, version: c.version,
        body: log.insw_request_payload, hash: String(m.payloadHash), sourceHash: String(m.sourceHash), mappingHash });
    } catch { /* Corrupt/missing historical evidence never authorizes a successor. */ }
  }
  if (!eligible.size) return eligible;
  const candidates = [...eligible.keys()].map(id => BigInt(id));
  // Materialize each candidate's folded reference too: folding p.wms_id in the
  // anti-joins repeats it for every company-history row. Admission repeats this under lock.
  // Literal substring screening is a superset of trimmed ASCII-folded equality.
  // Keep exact source matches too, then apply every conflict check below.
  // Expanding JSONPath's result array avoids the measured set-estimate/JIT
  // overhead while retaining every document reference in the filtered history.
  const safe = await db.$queryRaw<{ id: bigint }[]>(Prisma.sql`
    WITH p AS MATERIALIZED (SELECT *, ${sqlFold(Prisma.sql`wms_id`)} AS ref FROM insw_tracking_log WHERE company_code = ${company} AND id = ANY(${candidates}::bigint[])),
    patterns AS MATERIALIZED (SELECT array_agg('%' || replace(replace(replace(ref,
      chr(92), chr(92)||chr(92)), '%', chr(92)||'%'), '_', chr(92)||'_') || '%') AS refs FROM p),
    w AS MATERIALIZED (SELECT action, wms_id, wms_request_payload->>'wms_id' AS payload_id,
      ${sqlFold(Prisma.sql`wms_id`)} AS ref, ${sqlFold(Prisma.sql`wms_request_payload->>'wms_id'`)} AS payload_ref
      FROM wms_transmission_logs CROSS JOIN patterns
      WHERE (company_code = ${company} OR company_code IS NULL OR wms_request_payload->>'company_code' = ${String(company)})
        AND (wms_id COLLATE "C" ILIKE ANY(patterns.refs)
          OR (wms_request_payload->>'wms_id') COLLATE "C" ILIKE ANY(patterns.refs))),
    q AS MATERIALIZED (SELECT wms_reference, ${sqlFold(Prisma.sql`wms_reference`)} AS ref,
      ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)} FROM jsonb_path_query(frozen_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value)) AS refs
      FROM insw_queue_cycle CROSS JOIN patterns WHERE company_code = ${company} AND operation = 'OUTGOING'
        AND (wms_reference COLLATE "C" ILIKE ANY(patterns.refs) OR frozen_payload::text COLLATE "C" ILIKE ANY(patterns.refs))),
    t AS MATERIALIZED (SELECT id, transaction_type, transaction_id, wms_id, queue_attempt_id, insw_status, sent_at, metadata, insw_request_payload,
      ${sqlFold(Prisma.sql`wms_id`)} AS ref, ${sqlFold(Prisma.sql`metadata->>'reference'`)} AS metadata_ref,
      ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)} FROM jsonb_array_elements(jsonb_path_query_array(insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan')) v(value)) AS refs
      FROM insw_tracking_log CROSS JOIN patterns WHERE company_code = ${company}
        AND (transaction_type IN ('outgoing','capital_goods_out') AND (transaction_id IN (SELECT transaction_id FROM p))
          OR wms_id COLLATE "C" ILIKE ANY(patterns.refs)
          OR (metadata->>'reference') COLLATE "C" ILIKE ANY(patterns.refs)
          OR insw_request_payload::text COLLATE "C" ILIKE ANY(patterns.refs)))
    SELECT p.id FROM p WHERE
      NOT EXISTS (SELECT 1 FROM w WHERE w.ref = p.ref OR w.payload_ref = p.ref)
      AND NOT EXISTS (SELECT 1 FROM q WHERE q.ref = p.ref OR p.ref = ANY(q.refs))
      AND NOT EXISTS (SELECT 1 FROM t WHERE t.id <> p.id AND (${currentTracking ?? null}::bigint IS NULL OR t.id <> ${currentTracking ?? null})
        AND (t.transaction_type IN ('outgoing','capital_goods_out') AND (t.transaction_id = p.transaction_id)
          OR t.ref = p.ref OR t.metadata_ref = p.ref OR p.ref = ANY(t.refs))
        AND NOT ((t.id < p.id AND t.transaction_type = 'capital_goods_out' AND t.transaction_id = p.transaction_id AND t.wms_id = p.wms_id
          AND t.queue_attempt_id IS NULL AND t.insw_status IN ('FAILED','REJECTED','UNKNOWN') AND t.sent_at IS NOT NULL
          AND t.metadata->>'provenance' = 'LOCAL_CAPITAL_GOODS_OUT_V1'
          AND t.metadata->>'company' = p.metadata->>'company' AND t.metadata->>'id' = p.metadata->>'id' AND t.metadata->>'reference' = p.metadata->>'reference'
          AND t.metadata->>'date' = p.metadata->>'date' AND t.metadata->>'version' = p.metadata->>'version'
          AND t.metadata->>'sourceHash' = p.metadata->>'sourceHash' AND t.metadata->>'mappingHash' = p.metadata->>'mappingHash'
          AND t.metadata->>'destination' = p.metadata->>'destination' AND t.metadata->>'endpoint' = p.metadata->>'endpoint'
          AND t.metadata->>'destinationBinding' = p.metadata->>'destinationBinding'
          AND t.metadata#>>'{capitalGoodsOutOutcome,evidence,state}' = 'COMPLETE'
          AND t.metadata#>>'{capitalGoodsOutOutcome,state}' IN ('UNKNOWN','REJECTED')
          AND t.insw_request_payload = p.insw_request_payload) IS TRUE))`);
  const safeIds = new Set(safe.map(l => String(l.id)));
  for (const id of eligible.keys()) if (!safeIds.has(id)) eligible.delete(id);
  return eligible;
}
export async function sendOutgoing(db: PrismaClient, actor: Actor, scope: Scope, version: number, manual?: { parent: bigint; reason: string; commitment: boolean }) {
  if (manual && (manual.commitment !== true || typeof manual.reason !== 'string' || !manual.reason.trim() || manual.reason.length > 500
    || manual.reason !== manual.reason.trim() || /[\u0000-\u001f]/.test(manual.reason))) fail('MANUAL_RESEND_CONFIRMATION_REQUIRED', 400);
  if (scope.company !== actor.company || !actor.grants.canView || (!manual && !actor.grants.canCreate) || !actor.grants.canEdit) fail('FORBIDDEN', 403);
  const config = resolveInswCompanyConfig(actor.company);
  const destination = config.useTestMode ? 'TEST' : 'REAL';
  const service = new INSWIntegrationService(config.apiKey, config.uniqueKey, config.useTestMode);
  const claim = randomUUID(); let tracking = BigInt(0); let initialHash = '';
  const common = { ...metadata(scope, version, claim, destination),
    endpoint: config.useTestMode ? INSW_ENDPOINTS.transaksi.temp : INSW_ENDPOINTS.transaksi.real,
    // Bind the destination account without persisting its secret unique key.
    destinationBinding: sha256(JSON.stringify([actor.company, config.useTestMode, config.apiKey, config.uniqueKey])),
    ...(manual ? { manual_resend: { parent_tracking_id: String(manual.parent), reason: manual.reason, commitment: true,
      operator: actor.user, authorized_at: new Date().toISOString() } } : {}),
  };
  let parent: ResendEvidence | undefined;
  let armedMetadata: Prisma.JsonObject = {};
  const txRun = <T>(f: (tx: DB) => Promise<T>) => db.$transaction(f, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const checkConfig = () => {
    const current = resolveInswCompanyConfig(actor.company);
    if (current.apiKey !== config.apiKey || current.uniqueKey !== config.uniqueKey || current.useTestMode !== config.useTestMode) fail('SEND_CONFIG_CHANGED');
  };
  return performSingleAttempt({
    claim: () => txRun(async tx => {
      const o = await readOwned(tx, scope, true);
      if (manual) {
        await tx.$queryRaw`SELECT id FROM insw_tracking_log WHERE id = ${manual.parent} AND company_code = ${scope.company} FOR UPDATE`;
        parent = (await outgoingResendEvidence(tx, actor.company, [manual.parent])).get(String(manual.parent));
        if (!parent || parent.version !== version || parent.scope.id !== scope.id || parent.scope.date !== scope.date || parent.scope.reference !== scope.reference || parent.scope.company !== scope.company) return false;
      } else if (o.control.send_state !== 'NONE' || o.control.lock_kind) return false;
      if (o.control.version !== version
        || o.items.some(i => !['HIBE-M','HIBE-E','HIBE-T'].includes(i.item_type))) fail('SEND_NOT_ELIGIBLE');
      if (!manual) {
        const company = await tx.companies.findUnique({ where: { code: actor.company } });
        if (!company || company.status !== 'ACTIVE' || company.deleted_at || company.company_type !== 'SEZ') fail('ACTIVE_SEZ_REQUIRED');
        await validateMasters(tx, actor.company, [sourceInput(o)]);
        await assertDeliveryHistory(tx, scope.company, scope.reference, scope.id);
      }
      initialHash = sha256(JSON.stringify(sourceInput(o)));
      const log = await tx.insw_tracking_log.create({ data: { transaction_type: 'capital_goods_out', transaction_id: scope.id,
        company_code: scope.company, wms_id: scope.reference, insw_activity_code: '31', insw_status: 'CLAIMED', queue_attempt_id: null,
        retry_count: 0, metadata: { ...common, sourceHash: initialHash, claimedAt: new Date().toISOString() } } });
      tracking = log.id;
      const count = await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET send_state = 'CLAIMED', claim_id = ${claim}::uuid,
        tracking_log_id = ${tracking}, claimed_at = now(), armed_at = NULL, outcome_code = NULL, outcome_at = NULL, lock_kind = 'SEZ', locked_version = version, locked_by = COALESCE(locked_by, ${actor.user}), locked_at = COALESCE(locked_at, now()), updated_at = now(), updated_by = ${actor.user}
        WHERE company_code = ${scope.company} AND outgoing_good_id = ${scope.id} AND outgoing_date = ${scope.date}::date AND wms_id = ${scope.reference}
          AND version = ${version} AND ${manual
            ? Prisma.sql`tracking_log_id = ${manual.parent} AND send_state IN ('REJECTED','UNKNOWN') AND lock_kind = 'SEZ'`
            : Prisma.sql`send_state = 'NONE' AND lock_kind IS NULL`}`;
      if (count !== 1) fail('CLAIM_CONFLICT');
      return true;
    }),
    freeze: () => txRun(async tx => {
      checkConfig();
      const o = await readOwned(tx, scope, true); assertClaim(o, version, claim, 'CLAIMED', tracking);
      if (sha256(JSON.stringify(sourceInput(o))) !== initialHash) fail('SOURCE_CHANGED');
      if (!manual) await assertDeliveryHistory(tx, scope.company, scope.reference, scope.id, tracking);
      const mappings = await tx.insw_uom_mapping.findMany({ where: { is_active: true }, orderBy: { wms_uom: 'asc' } });
      const mappingHash = sha256(JSON.stringify(mappings));
      let body: string;
      if (manual) {
        if (!parent || parent.sourceHash !== initialHash || parent.mappingHash !== mappingHash) fail('RESEND_EVIDENCE_CHANGED');
        body = parent.body;
      } else {
        const converter = new INSWIntegrationService(config.apiKey, config.uniqueKey, config.useTestMode, tx);
        const payload = await converter.convertCapitalGoodsOutToINSWByWmsIds(scope.company, [scope.reference], { id: scope.id, date: scope.date });
        assertPayloadCoverage(o, payload, new Map(mappings.map(m => [m.wms_uom.toUpperCase(), m.insw_uom])));
        body = JSON.stringify(payload);
      }
      const f: Frozen = { body, hash: sha256(body), claim, tracking: String(tracking), sourceHash: initialHash,
        mappingHash, destination };
      const log = await tx.insw_tracking_log.updateMany({ where: { id: tracking, transaction_type: 'capital_goods_out', company_code: scope.company, transaction_id: scope.id, wms_id: scope.reference, insw_status: 'CLAIMED' },
        data: { insw_request_payload: body, insw_status: 'FROZEN', metadata: { ...common, sourceHash: initialHash, mappingHash: f.mappingHash, payloadHash: f.hash, frozenAt: new Date().toISOString() } } });
      if (log.count !== 1) fail('TRACKING_LINKAGE_MISMATCH');
      const frozenCount = await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET send_state = 'FROZEN', updated_at = now()
        WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'CLAIMED' AND version = ${version}`;
      if (frozenCount !== 1) fail('FREEZE_CONFLICT');
      return f;
    }),
    arm: f => txRun(async tx => {
      checkConfig();
      const o = await readOwned(tx, scope, true); assertClaim(o, version, claim, 'FROZEN', tracking);
      if (manual) {
        const verified = (await outgoingResendEvidence(tx, actor.company, [manual.parent], tracking)).get(String(manual.parent));
        if (!verified || verified.body !== f.body || verified.hash !== f.hash) fail('RESEND_EVIDENCE_CHANGED');
      } else await assertDeliveryHistory(tx, scope.company, scope.reference, scope.id, tracking);
      if (sha256(JSON.stringify(sourceInput(o))) !== f.sourceHash) fail('SOURCE_CHANGED');
      const log = await tx.insw_tracking_log.findUniqueOrThrow({ where: { id: tracking } });
      const m = log.metadata as Record<string, unknown>;
      if (log.transaction_type !== 'capital_goods_out' || log.company_code !== scope.company || log.transaction_id !== scope.id || log.wms_id !== scope.reference || log.queue_attempt_id !== null
        || log.retry_count !== 0 || log.insw_status !== 'FROZEN' || log.insw_request_payload !== f.body || sha256(f.body) !== f.hash
        || m.provenance !== 'LOCAL_CAPITAL_GOODS_OUT_V1' || m.company !== scope.company || m.id !== scope.id || m.reference !== scope.reference || m.version !== version
        || m.destinationBinding !== common.destinationBinding || m.endpoint !== common.endpoint
        || m.claim !== claim || m.payloadHash !== f.hash || m.sourceHash !== f.sourceHash || m.mappingHash !== f.mappingHash || m.destination !== destination || m.date !== scope.date) fail('FROZEN_EVIDENCE_MISMATCH');
      const armedAt = new Date().toISOString();
      armedMetadata = { ...(log.metadata as Prisma.JsonObject), armedAt, mayInvoke: true };
      await tx.insw_tracking_log.update({ where: { id: tracking }, data: { insw_status: 'ARMED', metadata: armedMetadata } });
      const count = await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET send_state = 'ARMED', armed_at = now(), updated_at = now()
        WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'FROZEN' AND version = ${version}`;
      if (count !== 1) fail('ARM_CONFLICT');
    }),
    request: (body, signal) => {
      checkConfig();
      return service.requestFrozenTransaction(body, signal, undefined, undefined, () => { if (signal.aborted) fail('DEADLINE_OR_CANCELLATION'); });
    },
    outcome: (f, o) => txRun(async tx => {
      const owned = await readOwned(tx, scope, true); assertClaim(owned, version, claim, 'ARMED', tracking);
      const log = await tx.insw_tracking_log.updateMany({ where: { id: tracking, transaction_type: 'capital_goods_out', company_code: scope.company, insw_status: 'ARMED', metadata: { path: ['claim'], equals: claim }, insw_request_payload: { equals: f.body } },
        data: outcomeData(o, armedMetadata) });
      if (log.count !== 1) fail('OUTCOME_CONFLICT');
      const count = await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET send_state = ${o.state}, outcome_code = ${o.code}, outcome_at = now(), updated_at = now()
        WHERE claim_id = ${f.claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'ARMED' AND version = ${version}`;
      if (count !== 1) fail('OUTCOME_CONFLICT');
    }),
    preparationFailed: async () => {
      // Conditional writes cannot erase FROZEN/ARMED evidence after an ambiguous commit.
      await txRun(async tx => {
        await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET send_state = 'PREP_FAILED', outcome_code = 'PREPARATION_REVIEW_REQUIRED', outcome_at = now()
          WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state IN ('CLAIMED','FROZEN') AND armed_at IS NULL`;
        await tx.insw_tracking_log.updateMany({ where: { id: tracking, insw_status: { in: ['CLAIMED','FROZEN'] }, transaction_type: 'capital_goods_out' }, data: { insw_status: 'PREP_FAILED', insw_error: 'PREPARATION_REVIEW_REQUIRED' } });
      });
    },
    repairSuccess: async (f, o) => {
      // Separate best-effort evidence write: never another POST or claim takeover.
      await db.insw_tracking_log.updateMany({ where: { id: tracking, company_code: scope.company, transaction_type: 'capital_goods_out', transaction_id: scope.id, wms_id: scope.reference, insw_status: 'ARMED', metadata: { path: ['claim'], equals: claim }, insw_request_payload: { equals: f.body } },
        data: { ...outcomeData(o, armedMetadata), insw_error: 'CONTROL_BOOKKEEPING_REVIEW_REQUIRED' } });
    },
  });
}
