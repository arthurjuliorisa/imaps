import { Prisma, type PrismaClient } from '@prisma/client';
import { fail, type Actor, type Scope, type Control, type OutgoingDTO, type Owned } from './contracts';
import { sourceInput, validateMasters, itemTypes } from './repository';
import { deliveryConflicts } from './history';
export async function statusBatch(db: PrismaClient, actor: Actor, scopes: Scope[]) {
  if (!actor.grants.canView || scopes.some(s => s.company !== actor.company)) fail('FORBIDDEN', 403);
  if (scopes.length > 100) fail('BATCH_LIMIT', 400);
  const unique = [...new Map(scopes.map(s => [`${s.id}/${s.date}/${s.reference}`, s])).values()];
  return db.$transaction(async tx => {
    const [controls, company] = await Promise.all([
      unique.length ? tx.$queryRaw<Control[]>(Prisma.sql`SELECT c.* FROM capital_goods_outgoing_controls c
        JOIN jsonb_to_recordset(${JSON.stringify(unique)}::jsonb) AS p(id int, date text, reference text)
        ON c.outgoing_good_id = p.id AND c.outgoing_date = p.date::date AND c.wms_id = p.reference WHERE c.company_code = ${actor.company}`) : [],
      tx.companies.findUnique({ where: { code: actor.company } }),
    ]);
    const active = !!company && company.status === 'ACTIVE' && !company.deleted_at;
    const feature = { create: active && actor.grants.canCreate, delete: actor.grants.canDelete, type: company?.company_type };
    if (!controls.length) return { feature, transactions: unique.map(s => ({ ...s, owned: false })) };
    const ids = [...new Set(controls.map(c => c.outgoing_good_id))];
    const [headers, items] = await Promise.all([
      tx.outgoing_goods.findMany({ where: { company_code: actor.company, id: { in: ids }, deleted_at: null } }),
      tx.outgoing_good_items.findMany({ where: { outgoing_good_company: actor.company, outgoing_good_id: { in: ids }, deleted_at: null }, orderBy: { id: 'asc' } }),
    ]);
    const key = (id: number, date: Date) => `${id}/${date.toISOString().slice(0, 10)}`;
    const cs = new Map(controls.map(c => [key(c.outgoing_good_id, c.outgoing_date), c]));
    const hs = new Map(headers.map(h => [key(h.id, h.outgoing_date), h]));
    const groups = new Map<string, typeof items>();
    for (const i of items) { const k = key(i.outgoing_good_id, i.outgoing_good_date); const group = groups.get(k) ?? []; group.push(i); groups.set(k, group); }
    const owned = new Map<string, Owned>();
    const documents = new Map<string, ReturnType<typeof sourceInput>>();
    for (const s of unique) {
      const k = `${s.id}/${s.date}`, control = cs.get(k), header = hs.get(k), group = groups.get(k);
      if (!control) continue;
      if (control.wms_id !== s.reference || header?.wms_id !== s.reference || header.scrap_transaction_id !== null || !group?.length
        || group.some(i => !itemTypes.includes(i.item_type) || i.scrap_transaction_item_id !== null)) fail('SOURCE_LINKAGE_MISMATCH');
      const o = { control, header, items: group };
      owned.set(k, o); documents.set(k, sourceInput(o));
    }
    const actionable = active && actor.grants.canSend && company?.company_type === 'SEZ'
      ? unique.filter(s => { const c = owned.get(`${s.id}/${s.date}`)?.control; return c && !c.lock_kind && c.send_state === 'NONE'; }) : [];
    const values = actionable.map(s => documents.get(`${s.id}/${s.date}`)!);
    const invalid = new Set<number>();
    await validateMasters(tx, actor.company, values, invalid);
    const candidates = actionable.filter((_, i) => !invalid.has(i));
    const checked = new Set(candidates.map(s => `${s.id}/${s.date}`));
    const conflicts = await deliveryConflicts(tx, candidates);
    const transactions = unique.map(s => {
      const k = `${s.id}/${s.date}`, o = owned.get(k);
      if (!o) return { ...s, owned: false as const };
      const c = o.control;
      const unlocked = !c.lock_kind && c.send_state === 'NONE';
      const editable = unlocked && actor.grants.canEdit;
      return { ...s, owned: true, version: c.version, locked: !!c.lock_kind, send: c.send_state,
        reason: conflicts.has(k) ? 'DELIVERY_HISTORY_REVIEW_REQUIRED' : c.outcome_code,
        document: documents.get(k)!, actions: { edit: editable, delete: unlocked && actor.grants.canDelete,
          send: checked.has(k) && !conflicts.has(k), submit: editable && active && actor.grants.canCreate && company?.company_type === 'BZ' } } satisfies OutgoingDTO;
    });
    return { feature, transactions };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
