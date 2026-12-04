import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { INSWIntegrationService } from '../services/insw-integration.service';
import { resolveInswCompanyConfig } from '../config/insw-company-config';
import { classifyResponse } from '../insw-worker/classification';
import { ITEM_TYPE_TO_INSW_CATEGORY } from '../types/insw-api.types';
import { assertGate } from './auth';
import { fail, type Actor, type Scope, type SendState } from './contracts';
import { readOwned, sourceInput, validateMasters, type DB } from './repository';
import { assertNoWmsHistory } from './namespace';
export const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
type ResponseEvidence = { state: 'COMPLETE' | 'EMPTY' | 'TOO_LARGE' | 'INCOMPLETE' | 'UNAVAILABLE'; format: 'JSON' | 'TEXT' | null; contentType: string | null; statusText?: string };
export type Outcome = { state: 'SUCCESS' | 'REJECTED' | 'UNKNOWN'; code: string; http: number | null; bytes: number; observedAt: string;
  response: Prisma.JsonValue; evidence: ResponseEvidence };
export type Frozen = { body: string; hash: string; claim: string; tracking: string; sourceHash: string; mappingHash: string; destination: 'TEST' | 'REAL' };
export async function boundedOutcome(response: Response, payload: unknown, signal: AbortSignal): Promise<Outcome> {
  let bytes = 0;
  let providerResponse: Outcome['response'] = null;
  const evidence: ResponseEvidence = { state: 'UNAVAILABLE', format: null, contentType: response.headers.get('content-type')?.slice(0, 256) || null, statusText: response.statusText.slice(0, 256) };
  const unknown = (code: string): Outcome => ({ state: 'UNKNOWN', code, http: response.status, bytes, observedAt: new Date().toISOString(), response: providerResponse, evidence });
  const reader = response.body?.getReader();
  if (!reader) { evidence.state = 'EMPTY'; return unknown('EMPTY_RESPONSE'); }
  const chunks: Uint8Array[] = [];
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('CANCELLED'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), cancelled]);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      // Do not persist a prefix as if it were a complete provider response.
      if (bytes > 64 * 1024) { evidence.state = 'TOO_LARGE'; return unknown('RESPONSE_LIMIT'); }
      chunks.push(chunk.value);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); providerResponse = parsed as Outcome['response']; evidence.format = 'JSON'; }
    catch { parsed = raw; providerResponse = bytes ? { rawResponse: raw } : null; evidence.format = bytes ? 'TEXT' : null; }
    evidence.state = bytes ? 'COMPLETE' : 'EMPTY';
    if (!bytes) return unknown('EMPTY_RESPONSE');
    if (response.status >= 500 || response.status < 200 || response.status >= 300 && response.status < 400) return unknown('UNCONFIRMED_HTTP');
    const p = parsed as Record<string, unknown> | null;
    if (p && typeof p === 'object' && (p.success === false && p.status === true || p.status === true &&
      (Array.isArray(p.errors) && p.errors.length > 0 || typeof p.message === 'string' && /sudah.*dikirim|duplicate/i.test(p.message)))) return unknown('CONTRADICTORY_RESPONSE');
    const classification = classifyResponse(response.status, parsed, payload);
    const state = classification.kind === 'KNOWN_REMOTE_SUCCESS' ? 'SUCCESS'
      : ['MISSING_ITEM_VALIDATION', 'AUTHORIZATION_FAILURE', 'RATE_LIMIT_REJECTION'].includes(classification.reasonCode) ? 'REJECTED' : 'UNKNOWN';
    return { state, code: classification.reasonCode, http: response.status, bytes, observedAt: new Date().toISOString(), response: providerResponse, evidence };
  } catch { evidence.state = 'INCOMPLETE'; return unknown(signal.aborted ? 'DEADLINE_OR_CANCELLATION' : 'RESPONSE_READ_FAILED'); }
  finally {
    if (abort) signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
  }
}
/** The original request owns all callbacks. A repeat never receives a resumable claim. */
export async function performSingleAttempt(steps: {
  claim: () => Promise<boolean>; freeze: () => Promise<Frozen>; arm: (f: Frozen) => Promise<void>;
  request: (body: string, signal: AbortSignal) => Promise<Response>;
  outcome: (f: Frozen, o: Outcome) => Promise<void>; preparationFailed: () => Promise<void>;
  repairSuccess: (f: Frozen, o: Outcome) => Promise<void>;
}, deadlineMs = 30000): Promise<{ state: SendState; code?: string }> {
  let claimed = false; let frozen: Frozen;
  try {
    claimed = await steps.claim();
    if (!claimed) return { state: 'UNKNOWN', code: 'EXISTING_CLAIM_READ_STATUS' };
    frozen = await steps.freeze();
    if (sha256(frozen.body) !== frozen.hash) fail('FROZEN_HASH_MISMATCH');
    await steps.arm(frozen); // Only an acknowledged commit permits invocation.
  } catch {
    if (claimed) await steps.preparationFailed().catch(() => undefined);
    return { state: 'UNKNOWN', code: 'PREPARATION_REVIEW_REQUIRED' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  let o: Outcome;
  try {
    const response = await steps.request(frozen.body, controller.signal);
    o = await boundedOutcome(response, JSON.parse(frozen.body), controller.signal);
  } catch { o = { state: 'UNKNOWN', code: controller.signal.aborted ? 'DEADLINE_OR_CANCELLATION' : 'TRANSPORT_UNKNOWN', http: null, bytes: 0, observedAt: new Date().toISOString(),
    response: null, evidence: { state: 'UNAVAILABLE', format: null, contentType: null } }; }
  finally { clearTimeout(timer); }
  try { await steps.outcome(frozen, o); return { state: o.state }; }
  catch {
    if (o.state === 'SUCCESS') await steps.repairSuccess(frozen, o).catch(() => undefined);
    return { state: 'UNKNOWN', code: 'OUTCOME_REVIEW_REQUIRED' };
  }
}
function metadata(scope: Scope, version: number, claim: string, destination: 'TEST' | 'REAL') {
  return { provenance: 'LOCAL_CAPITAL_GOODS_IN_V2', ...scope, version, claim, destination, preparedAt: new Date().toISOString() };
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
    metadata: { ...armedMetadata, capitalGoodsInOutcome: diagnostics }, sent_at: new Date(o.observedAt) };
}
function assertClaim(o: Awaited<ReturnType<typeof readOwned>>, version: number, claim: string, state: string, tracking: bigint) {
  const c = o.control;
  if (c.version !== version || c.locked_version !== version || c.lock_kind !== 'SEZ' || c.claim_id !== claim || c.tracking_log_id !== tracking || c.send_state !== state) fail('SEND_CLAIM_MISMATCH');
}
export async function sendReceipt(db: PrismaClient, actor: Actor, scope: Scope, version: number) {
  assertGate(actor.company, true);
  if (scope.company !== actor.company || ![1370, 1380].includes(actor.company) || !actor.grants.canView || !actor.grants.canCreate || !actor.grants.canEdit) fail('FORBIDDEN', 403);
  const config = resolveInswCompanyConfig(actor.company);
  const destination = config.useTestMode ? 'TEST' : 'REAL';
  const service = new INSWIntegrationService(config.apiKey, config.uniqueKey, config.useTestMode);
  const claim = randomUUID(); let tracking = BigInt(0); let initialHash = '';
  const common = metadata(scope, version, claim, destination);
  let armedMetadata: Prisma.JsonObject = {};
  const txRun = <T>(f: (tx: DB) => Promise<T>) => db.$transaction(f, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const checkConfig = () => {
    assertGate(actor.company, true);
    const current = resolveInswCompanyConfig(actor.company);
    if (current.apiKey !== config.apiKey || current.uniqueKey !== config.uniqueKey || current.useTestMode !== config.useTestMode) fail('SEND_CONFIG_CHANGED');
  };
  return performSingleAttempt({
    claim: () => txRun(async tx => {
      const o = await readOwned(tx, scope, true);
      if (o.control.send_state !== 'NONE' || o.control.lock_kind) return false;
      if (o.control.version !== version || o.control.stock_state !== 'COMPLETE' || o.control.stock_version !== version
        || o.items.some(i => !['HIBE-M','HIBE-E','HIBE-T'].includes(i.item_type))) fail('SEND_NOT_ELIGIBLE');
      const company = await tx.companies.findUnique({ where: { code: actor.company } });
      if (!company || company.status !== 'ACTIVE' || company.deleted_at || company.company_type !== 'SEZ') fail('ACTIVE_SEZ_REQUIRED');
      await validateMasters(tx, actor.company, [sourceInput(o)]);
      await assertNoWmsHistory(tx, scope.company, scope.reference, scope.id);
      initialHash = sha256(JSON.stringify(sourceInput(o)));
      const log = await tx.insw_tracking_log.create({ data: { transaction_type: 'capital_goods_in', transaction_id: scope.id,
        company_code: scope.company, wms_id: scope.reference, insw_activity_code: '30', insw_status: 'CLAIMED', queue_attempt_id: null,
        retry_count: 0, metadata: { ...common, sourceHash: initialHash, claimedAt: new Date().toISOString() } } });
      tracking = log.id;
      const count = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET send_state = 'CLAIMED', claim_id = ${claim}::uuid,
        tracking_log_id = ${tracking}, claimed_at = now(), lock_kind = 'SEZ', locked_version = version, locked_by = ${actor.user}, locked_at = now(), updated_at = now(), updated_by = ${actor.user}
        WHERE company_code = ${scope.company} AND incoming_good_id = ${scope.id} AND incoming_date = ${scope.date}::date AND wms_id = ${scope.reference}
          AND version = ${version} AND send_state = 'NONE' AND lock_kind IS NULL`;
      if (count !== 1) fail('CLAIM_CONFLICT');
      return true;
    }),
    freeze: () => txRun(async tx => {
      checkConfig();
      const o = await readOwned(tx, scope, true); assertClaim(o, version, claim, 'CLAIMED', tracking);
      if (sha256(JSON.stringify(sourceInput(o))) !== initialHash) fail('SOURCE_CHANGED');
      await assertNoWmsHistory(tx, scope.company, scope.reference, scope.id, tracking);
      const mappings = await tx.insw_uom_mapping.findMany({ where: { is_active: true }, orderBy: { wms_uom: 'asc' } });
      const converter = new INSWIntegrationService(config.apiKey, config.uniqueKey, config.useTestMode, tx);
      const payload = await converter.convertPemasukanToINSW(scope.company, [scope.id], scope.date);
      const docs = payload.data[0]?.dokumenKegiatan;
      if (payload.data.length !== 1 || docs?.length !== 1 || docs[0].nomorDokKegiatan !== scope.reference) fail('PAYLOAD_LINKAGE_MISMATCH');
      const uoms = new Map(mappings.map(m => [m.wms_uom.toUpperCase(), m.insw_uom]));
      const expected = o.items.map(i => JSON.stringify([ITEM_TYPE_TO_INSW_CATEGORY[i.item_type], i.item_code, i.item_name, Number(i.qty), uoms.get(i.uom.toUpperCase()), Number(i.amount)])).sort();
      const actual = docs[0].barangTransaksi.map(i => JSON.stringify([i.kdKategoriBarang, i.kdBarang, i.uraianBarang, i.jumlah, i.kdSatuan, i.nilai])).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('INCOMPLETE_PAYLOAD_COVERAGE');
      const body = JSON.stringify(payload);
      const f: Frozen = { body, hash: sha256(body), claim, tracking: String(tracking), sourceHash: initialHash,
        mappingHash: sha256(JSON.stringify(mappings)), destination };
      const log = await tx.insw_tracking_log.updateMany({ where: { id: tracking, transaction_type: 'capital_goods_in', company_code: scope.company, transaction_id: scope.id, wms_id: scope.reference, insw_status: 'CLAIMED' },
        data: { insw_request_payload: body, insw_status: 'FROZEN', metadata: { ...common, sourceHash: initialHash, mappingHash: f.mappingHash, payloadHash: f.hash, frozenAt: new Date().toISOString() } } });
      if (log.count !== 1) fail('TRACKING_LINKAGE_MISMATCH');
      const frozenCount = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET send_state = 'FROZEN', updated_at = now()
        WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'CLAIMED' AND version = ${version}`;
      if (frozenCount !== 1) fail('FREEZE_CONFLICT');
      return f;
    }),
    arm: f => txRun(async tx => {
      checkConfig();
      const o = await readOwned(tx, scope, true); assertClaim(o, version, claim, 'FROZEN', tracking);
      await assertNoWmsHistory(tx, scope.company, scope.reference, scope.id, tracking);
      if (sha256(JSON.stringify(sourceInput(o))) !== f.sourceHash) fail('SOURCE_CHANGED');
      const log = await tx.insw_tracking_log.findUniqueOrThrow({ where: { id: tracking } });
      const m = log.metadata as Record<string, unknown>;
      if (log.transaction_type !== 'capital_goods_in' || log.company_code !== scope.company || log.transaction_id !== scope.id || log.wms_id !== scope.reference || log.queue_attempt_id !== null
        || log.retry_count !== 0 || log.insw_status !== 'FROZEN' || log.insw_request_payload !== f.body || sha256(f.body) !== f.hash
        || m.provenance !== 'LOCAL_CAPITAL_GOODS_IN_V2' || m.company !== scope.company || m.id !== scope.id || m.reference !== scope.reference || m.version !== version
        || m.claim !== claim || m.payloadHash !== f.hash || m.sourceHash !== f.sourceHash || m.mappingHash !== f.mappingHash || m.destination !== destination || m.date !== scope.date) fail('FROZEN_EVIDENCE_MISMATCH');
      const armedAt = new Date().toISOString();
      armedMetadata = { ...(log.metadata as Prisma.JsonObject), armedAt, mayInvoke: true };
      await tx.insw_tracking_log.update({ where: { id: tracking }, data: { insw_status: 'ARMED', metadata: armedMetadata } });
      const count = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET send_state = 'ARMED', armed_at = now(), updated_at = now()
        WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'FROZEN' AND version = ${version}`;
      if (count !== 1) fail('ARM_CONFLICT');
    }),
    request: (body, signal) => {
      checkConfig();
      return service.requestFrozenTransaction(body, signal, undefined, undefined, () => { if (signal.aborted) fail('DEADLINE_OR_CANCELLATION'); });
    },
    outcome: (f, o) => txRun(async tx => {
      const owned = await readOwned(tx, scope, true); assertClaim(owned, version, claim, 'ARMED', tracking);
      const log = await tx.insw_tracking_log.updateMany({ where: { id: tracking, transaction_type: 'capital_goods_in', company_code: scope.company, insw_status: 'ARMED', metadata: { path: ['claim'], equals: claim }, insw_request_payload: { equals: f.body } },
        data: outcomeData(o, armedMetadata) });
      if (log.count !== 1) fail('OUTCOME_CONFLICT');
      const count = await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET send_state = ${o.state}, outcome_code = ${o.code}, outcome_at = now(), updated_at = now()
        WHERE claim_id = ${f.claim}::uuid AND tracking_log_id = ${tracking} AND send_state = 'ARMED' AND version = ${version}`;
      if (count !== 1) fail('OUTCOME_CONFLICT');
    }),
    preparationFailed: async () => {
      // Conditional writes cannot erase FROZEN/ARMED evidence after an ambiguous commit.
      await txRun(async tx => {
        await tx.$executeRaw`UPDATE capital_goods_incoming_controls SET send_state = 'PREP_FAILED', outcome_code = 'PREPARATION_REVIEW_REQUIRED', outcome_at = now()
          WHERE claim_id = ${claim}::uuid AND tracking_log_id = ${tracking} AND send_state IN ('CLAIMED','FROZEN') AND armed_at IS NULL`;
        await tx.insw_tracking_log.updateMany({ where: { id: tracking, insw_status: { in: ['CLAIMED','FROZEN'] }, transaction_type: 'capital_goods_in' }, data: { insw_status: 'PREP_FAILED', insw_error: 'PREPARATION_REVIEW_REQUIRED' } });
      });
    },
    repairSuccess: async (f, o) => {
      // Separate best-effort evidence write: never another POST or claim takeover.
      await db.insw_tracking_log.updateMany({ where: { id: tracking, company_code: scope.company, transaction_type: 'capital_goods_in', transaction_id: scope.id, wms_id: scope.reference, insw_status: 'ARMED', metadata: { path: ['claim'], equals: claim }, insw_request_payload: { equals: f.body } },
        data: { ...outcomeData(o, armedMetadata), insw_error: 'CONTROL_BOOKKEEPING_REVIEW_REQUIRED' } });
    },
  });
}
