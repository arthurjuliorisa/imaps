import { Prisma, type PrismaClient } from '@prisma/client';
import { resolveInswCompanyConfig } from '../config/insw-company-config';
import { fail, type Actor, type Scope, type Control, type ReceiptDTO } from './contracts';
import { gates } from './auth';
import { sourceInput, type Owned } from './repository';
import { sqlFold } from './namespace';
export function project(o: Owned, scope: Scope, actor: Actor, active: boolean, conflict: boolean, trackingStatus?: string, businessEligible = true): ReceiptDTO {
  const c = o.control; const gate = gates(actor.company);
  const legacy = o.items.some(i => i.item_type === 'HIBE');
  const view = actor.grants.canView; const edit = view && actor.grants.canEdit;
  let send = c.send_state; let reason: string | null = null;
  if (trackingStatus === 'SUCCESS' && c.send_state !== 'SUCCESS') { send = 'REPAIR_NEEDED'; reason = 'CONTROL_BOOKKEEPING_REVIEW_REQUIRED'; }
  else if (send === 'ARMED') { send = 'UNKNOWN'; reason = 'MAY_HAVE_INVOKED_REVIEW_REQUIRED'; }
  else if (['CLAIMED','FROZEN','PREP_FAILED','UNKNOWN'].includes(send)) reason = 'DELIVERY_REVIEW_REQUIRED';
  else if (c.stock_state === 'FAILED') reason = 'STOCK_CALCULATION_FAILED';
  if (conflict) reason = 'WMS_HISTORY_RECONCILIATION_REQUIRED';
  if (legacy) reason = 'LEGACY_STOCK_RECOVERY_ONLY';
  let configured = false;
  if (gate.send) { try { resolveInswCompanyConfig(actor.company); configured = true; } catch { /* sanitized below */ } }
  const unlocked = !c.lock_kind && c.send_state === 'NONE';
  return { ...scope, version: c.version, stock: c.stock_state, locked: !!c.lock_kind, send, reason,
    receipt: sourceInput(o), actions: {
      edit: gate.entry && active && edit && !legacy && unlocked && c.stock_state === 'COMPLETE',
      stockRetry: gate.entry && active && edit && c.stock_state !== 'COMPLETE',
      submit: gate.entry && active && businessEligible && edit && actor.grants.canCreate && !legacy && unlocked && actor.company === 1310,
      send: gate.send && configured && active && businessEligible && edit && actor.grants.canCreate && !legacy && unlocked && !conflict && c.stock_state === 'COMPLETE' && [1370,1380].includes(actor.company),
    } };
}
export async function statusBatch(db: PrismaClient, actor: Actor, scopes: Scope[]) {
  if (!actor.grants.canView) fail('FORBIDDEN', 403);
  if (scopes.length > 100 || scopes.some(s => s.company !== actor.company)) fail('BATCH_LIMIT_OR_SCOPE', 400);
  const feature = { ...gates(actor.company), create: gates(actor.company).entry && actor.grants.canCreate && actor.grants.canView };
  if (!scopes.length) {
    const company = await db.companies.findUnique({ where: { code: actor.company }, select: { status: true, deleted_at: true } });
    return { feature: { ...feature, create: feature.create && company?.status === 'ACTIVE' && !company.deleted_at }, receipts: [] };
  }
  const unique = [...new Map(scopes.map(s => [JSON.stringify(s), s])).values()];
  if (new Set(unique.map(s => JSON.stringify([s.id, s.date]))).size !== unique.length) fail('AMBIGUOUS_SOURCE_TUPLE', 400);
  return db.$transaction(async tx => {
    const [controls, headers, items, company] = await Promise.all([
      tx.$queryRaw<Control[]>(Prisma.sql`SELECT c.* FROM capital_goods_incoming_controls c JOIN jsonb_to_recordset(${JSON.stringify(unique)}::jsonb)
        AS p(id int, date text, reference text) ON c.incoming_good_id = p.id AND c.incoming_date = p.date::date
        WHERE c.company_code = ${actor.company}`),
      tx.incoming_goods.findMany({ where: { company_code: actor.company, deleted_at: null, OR: unique.map(s => ({ id: s.id, incoming_date: new Date(s.date), wms_id: s.reference })) } }),
      tx.incoming_good_items.findMany({ where: { incoming_good_company: actor.company, deleted_at: null, OR: unique.map(s => ({ incoming_good_id: s.id, incoming_good_date: new Date(s.date) })) }, orderBy: { id: 'asc' } }),
      tx.companies.findUnique({ where: { code: actor.company } }),
    ]);
    const localTuples = new Set(controls.map(c => `${c.incoming_good_id}/${c.incoming_date.getTime()}`));
    const localHeaders = headers.filter(h => localTuples.has(`${h.id}/${h.incoming_date.getTime()}`));
    const [owners, types, mappings, snapshots] = await Promise.all([
      tx.companies.findMany({ where: { code: { in: [...new Set(localHeaders.map(h => h.owner))] }, status: 'ACTIVE', deleted_at: null }, select: { code: true } }),
      tx.item_types.findMany({ where: { item_type_code: { in: [...new Set(items.map(i => i.item_type))] }, is_active: true }, select: { item_type_code: true } }),
      tx.insw_uom_mapping.findMany({ where: { wms_uom: { in: [...new Set(items.map(i => i.uom.toUpperCase()))] }, is_active: true }, select: { wms_uom: true } }),
      tx.$queryRaw<{ item_type: string; item_code: string; uom: string }[]>(Prisma.sql`SELECT DISTINCT item_type, item_code, uom FROM stock_daily_snapshot
        WHERE company_code = ${actor.company} AND item_code = ANY(${[...new Set(items.map(i => i.item_code))]}::text[])`),
    ]);
    const ownerSet = new Set(owners.map(o => o.code)); const typeSet = new Set(types.map(t => t.item_type_code)); const mappingSet = new Set(mappings.map(m => m.wms_uom.toUpperCase()));
    const stockTypes = new Map<string, Set<string>>();
    for (const item of snapshots) { const key = JSON.stringify([item.item_code, item.uom]); const group = stockTypes.get(key) ?? new Set<string>(); group.add(item.item_type); stockTypes.set(key, group); }
    const trackingIds = controls.flatMap(c => c.tracking_log_id === null ? [] : [c.tracking_log_id]);
    const logs = trackingIds.length ? await tx.insw_tracking_log.findMany({ where: { id: { in: trackingIds }, company_code: actor.company, transaction_type: 'capital_goods_in' }, select: { id: true, insw_status: true, transaction_id: true, wms_id: true, metadata: true } }) : [];
    // Normalize large histories once per batch; correlated payload scans can exceed the transaction deadline.
    const conflicts = await tx.$queryRaw<{ id: number; date: string; conflict: boolean }[]>(Prisma.sql`
      WITH p AS MATERIALIZED (
        SELECT x.*, ${sqlFold(Prisma.sql`x.reference`)} AS folded_reference
        FROM jsonb_to_recordset(${JSON.stringify(unique)}::jsonb) AS x(id int, date text, reference text)
      ), w_matches AS MATERIALIZED (
        SELECT ${sqlFold(Prisma.sql`w.wms_id`)} AS reference,
          ${sqlFold(Prisma.sql`w.wms_request_payload->>'wms_id'`)} AS payload_reference
        FROM wms_transmission_logs w
        WHERE (w.company_code = ${actor.company} OR w.company_code IS NULL OR w.wms_request_payload->>'company_code' = ${String(actor.company)})
          AND (${sqlFold(Prisma.sql`w.wms_id`)} IN (SELECT folded_reference FROM p)
            OR ${sqlFold(Prisma.sql`w.wms_request_payload->>'wms_id'`)} IN (SELECT folded_reference FROM p))
      ), t_matches AS MATERIALIZED (
        SELECT t.id, t.transaction_id, t.transaction_type,
          ${sqlFold(Prisma.sql`t.wms_id`)} AS reference,
          ${sqlFold(Prisma.sql`t.metadata->>'reference'`)} AS metadata_reference,
          ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)}
            FROM jsonb_path_query(t.insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value)) AS payload_references
        FROM insw_tracking_log t WHERE t.company_code = ${actor.company}
          AND (${sqlFold(Prisma.sql`t.wms_id`)} IN (SELECT folded_reference FROM p)
            OR ${sqlFold(Prisma.sql`t.metadata->>'reference'`)} IN (SELECT folded_reference FROM p)
            OR t.transaction_type IN ('incoming','capital_goods_in') AND t.transaction_id IN (SELECT id FROM p)
            OR ARRAY(SELECT ${sqlFold(Prisma.sql`value #>> '{}'`)}
              FROM jsonb_path_query(t.insw_request_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value)) && ARRAY(SELECT folded_reference FROM p))
      )
      SELECT p.id, p.date,
        EXISTS(SELECT 1 FROM w_matches w WHERE w.reference = p.folded_reference OR w.payload_reference = p.folded_reference)
        OR EXISTS(SELECT 1 FROM insw_queue_cycle q WHERE q.company_code = ${actor.company} AND q.operation = 'INCOMING'
          AND (${sqlFold(Prisma.sql`q.wms_reference`)} = p.folded_reference OR q.wms_reference IS NULL
            OR ${sqlFold(Prisma.sql`q.frozen_payload#>>'{data,0,dokumenKegiatan,0,nomorDokKegiatan}'`)} = p.folded_reference
            OR EXISTS(SELECT 1 FROM jsonb_path_query(q.frozen_payload, '$.data[*].dokumenKegiatan[*].nomorDokKegiatan') v(value) WHERE ${sqlFold(Prisma.sql`value #>> '{}'`)} = p.folded_reference)))
        OR EXISTS(SELECT 1 FROM t_matches t
          WHERE (t.reference = p.folded_reference OR t.transaction_type IN ('incoming','capital_goods_in') AND t.transaction_id = p.id
            OR t.metadata_reference = p.folded_reference OR p.folded_reference = ANY(t.payload_references))
          AND NOT EXISTS(SELECT 1 FROM capital_goods_incoming_controls c WHERE c.company_code = ${actor.company} AND c.incoming_good_id = p.id AND c.incoming_date = p.date::date AND c.tracking_log_id = t.id)) AS conflict
      FROM p`);
    const controlMap = new Map(controls.map(c => [`${c.incoming_good_id}/${c.incoming_date.toISOString().slice(0,10)}`, c]));
    const headerMap = new Map(headers.map(h => [`${h.id}/${h.incoming_date.toISOString().slice(0,10)}`, h]));
    const itemMap = new Map<string, typeof items>();
    for (const item of items) { const key = `${item.incoming_good_id}/${item.incoming_good_date.toISOString().slice(0,10)}`; const group = itemMap.get(key) ?? []; group.push(item); itemMap.set(key, group); }
    const logMap = new Map(logs.map(l => [String(l.id), l]));
    const conflictMap = new Map(conflicts.map(r => [`${r.id}/${r.date}`, r.conflict]));
    const active = company?.status === 'ACTIVE' && !company.deleted_at;
    const receipts = unique.map(scope => {
      const key = `${scope.id}/${scope.date}`; const c = controlMap.get(key); const h = headerMap.get(key); const group = itemMap.get(key);
      if (!c) return { ...scope, owned: false as const };
      if (!h || !group?.length || c.wms_id !== scope.reference || c.version !== c.stock_version) fail('OWNERSHIP_LINKAGE_MISMATCH');
      const log = c.tracking_log_id ? logMap.get(String(c.tracking_log_id)) : undefined;
      const metadata = log?.metadata as Prisma.JsonObject | undefined;
      if (c.tracking_log_id && (!log || log.transaction_id !== scope.id || log.wms_id !== scope.reference || (log.metadata as Prisma.JsonObject)?.claim !== c.claim_id || metadata?.date !== scope.date || metadata?.provenance !== 'LOCAL_CAPITAL_GOODS_IN_V2' || metadata?.company !== scope.company || metadata?.id !== scope.id || metadata?.reference !== scope.reference || metadata?.version !== c.version)) fail('TRACKING_LINKAGE_MISMATCH');
      const businessEligible = ownerSet.has(h.owner) && (actor.company === 1310 ? company?.company_type === 'BZ' : company?.company_type === 'SEZ')
        && group.every(i => typeSet.has(i.item_type) && mappingSet.has(i.uom.toUpperCase()) && [...(stockTypes.get(JSON.stringify([i.item_code, i.uom])) ?? [])].every(t => t === i.item_type));
      const outcome = metadata?.capitalGoodsInOutcome;
      const http = outcome && typeof outcome === 'object' && !Array.isArray(outcome) ? outcome.http : null;
      return { owned: true as const, observedHttp: typeof http === 'number' ? http : null, ...project({ control: c, header: h, items: group }, scope, actor, !!active, conflictMap.get(key) !== false, log?.insw_status, businessEligible) };
    });
    return { feature: { ...feature, create: feature.create && !!active }, receipts };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
