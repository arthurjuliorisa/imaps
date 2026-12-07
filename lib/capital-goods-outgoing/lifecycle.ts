import { Prisma, type PrismaClient } from '@prisma/client';
import { fail, scopeFrom, expectedVersion, type Actor, type Scope, type Control } from './contracts';
import { readOwned, type DB } from './repository';
/** Legacy routes keep their behavior only when there is no durable OUT control. */
export async function mutationControl(db: DB, company: number, id: number, raw: Record<string, unknown>, actor?: Actor) {
  const controls = await db.$queryRaw<Control[]>`SELECT * FROM capital_goods_outgoing_controls WHERE company_code = ${company} AND outgoing_good_id = ${id} FOR UPDATE`;
  if (!controls.length) return null;
  if (!actor || !actor.grants.canView || !actor.grants.canEdit || actor.company !== company) fail('FORBIDDEN', 403);
  const scope = scopeFrom(company, String(id), raw);
  const version = expectedVersion(raw.version);
  const o = await readOwned(db, scope, true);
  if (o.control.version !== version || o.control.lock_kind || o.control.send_state !== 'NONE') fail('EDIT_NOT_ALLOWED');
  return o;
}
export async function bumpVersion(db: DB, scope: Scope, version: number, user: string) {
  const count = await db.$executeRaw`UPDATE capital_goods_outgoing_controls SET version = version + 1, updated_at = now(), updated_by = ${user}
    WHERE company_code = ${scope.company} AND outgoing_good_id = ${scope.id} AND outgoing_date = ${scope.date}::date
    AND wms_id = ${scope.reference} AND version = ${version} AND lock_kind IS NULL AND send_state = 'NONE'`;
  if (count !== 1) fail('CONTROL_VERSION_CONFLICT');
}
export async function submitOutgoing(db: PrismaClient, actor: Actor, scope: Scope, version: number) {
  if (scope.company !== actor.company || !actor.grants.canView || !actor.grants.canCreate || !actor.grants.canEdit) fail('FORBIDDEN', 403);
  return db.$transaction(async tx => {
    const o = await readOwned(tx, scope, true);
    if (o.control.version !== version || o.control.lock_kind || o.control.send_state !== 'NONE') fail('SUBMIT_NOT_ALLOWED');
    const company = await tx.companies.findUnique({ where: { code: actor.company } });
    if (!company || company.company_type !== 'BZ' || company.status !== 'ACTIVE' || company.deleted_at) fail('ACTIVE_BZ_REQUIRED');
    const count = await tx.$executeRaw`UPDATE capital_goods_outgoing_controls SET lock_kind = 'BZ', locked_by = ${actor.user}, locked_at = now(), locked_version = version,
      updated_by = ${actor.user}, updated_at = now() WHERE company_code = ${scope.company} AND outgoing_good_id = ${scope.id}
      AND outgoing_date = ${scope.date}::date AND wms_id = ${scope.reference} AND version = ${version} AND lock_kind IS NULL AND send_state = 'NONE'`;
    if (count !== 1) fail('CONTROL_VERSION_CONFLICT');
    return { locked: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
