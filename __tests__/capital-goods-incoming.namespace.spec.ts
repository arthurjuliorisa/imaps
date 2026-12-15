import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldedReference, reservedReference, canonicalReference, referenceAfter, assertHistoricalReplay, assertReferencesUnused, JS_TRIM, sqlFold,
  unidentifiedIncomingWmsLog, assertNoOrphanDelivery } from '../lib/capital-goods-incoming/namespace';
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
const db = (rows: unknown) => ({ $queryRaw: async () => rows }) as never;
test('all JS trim characters and ASCII case variants reserve FI without changing ordinary references', () => {
  for (const ws of JS_TRIM) { assert.equal(reservedReference(`${ws}fi-1370-261202-001${ws}`), true); assert.equal(`${ws}x${ws}`.trim(), 'x'); }
  assert.equal(foldedReference(' fi-X '), 'FI-X'); assert.equal(reservedReference('WMS-fi-1'), false); assert.equal(reservedReference('ＦＩ-1'), false);
  const sql = sqlFold(Prisma.sql`wms_id`); assert.ok(sql.values.includes(JS_TRIM)); assert.match(sql.sql, /translate\(btrim/);
});
test('canonical FI, positive padded sequences and 999 overflow', () => {
  canonicalReference('FI-1370-261202-001', 1370, '2026-12-02');
  assert.equal(referenceAfter(1370, '2026-12-02', '999'), 'FI-1370-261202-1000');
  for (const value of ['fi-1370-261202-001',' FI-1370-261202-001','FI-1370-261202-000','FI-1370-261202-0001','FI-1310-261202-001']) assert.throws(() => canonicalReference(value, 1370, '2026-12-02'));
});
test('non-FI historical recovery has zero additional reads', async () => {
  await assertHistoricalReplay({ $queryRaw: () => { throw Error('unexpected'); } } as never, { wms_id: 'WMS-1' });
});
test('historical FI requires positive original async evidence and excludes ownership/ambiguity', async () => {
  const payload = { company_code: 1370, wms_id: 'FI-1370-261202-001', incoming_date: '2026-12-02' };
  await assertHistoricalReplay(db([{ owned: false, evidence: true, ambiguous: false }]), payload);
  for (const proof of [{ owned: true, evidence: true, ambiguous: false }, { owned: false, evidence: false, ambiguous: false }, { owned: false, evidence: true, ambiguous: true }]) await assert.rejects(assertHistoricalReplay(db([proof]), payload));
});
test('historical collision and unresolvable history fail closed', async () => {
  await assert.rejects(assertReferencesUnused(db([{ conflict: true }]), 1370, ['FI-1370-261202-001']));
  await assert.rejects(assertReferencesUnused(db([]), 1370, ['FI-1370-261202-001']));
});
test('unidentified WMS incoming log exempts only an unparsed request (SYSTEM_ERROR, no payload)', async () => {
  const plain = unidentifiedIncomingWmsLog().sql.replace(/\s+/g, ' ');
  assert.match(plain, /action LIKE 'WMS_PROCESS_INCOMING_GOODS%' AND wms_id IS NULL AND wms_request_payload->>'wms_id' IS NULL/);
  assert.match(plain, /AND NOT \(action = 'WMS_PROCESS_INCOMING_GOODS' AND transmission_status = 'ERROR' AND coalesce\(error_type, ''\) = 'SYSTEM_ERROR' AND \(wms_request_payload IS NULL OR jsonb_typeof\(wms_request_payload\) = 'null'\)\)/);
  assert.doesNotMatch(plain, /expires_at/); // retention is not evidence that nothing was processed
  assert.match(unidentifiedIncomingWmsLog('w').sql, /w\.action LIKE [\s\S]* w\.wms_id IS NULL [\s\S]* jsonb_typeof\(w\.wms_request_payload\)/);
  let seen = '';
  await assertNoOrphanDelivery({ $queryRaw: async (q: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
    seen = Prisma.sql(q as TemplateStringsArray, ...values).sql; return [{ conflict: false }]; } } as never, 1370);
  assert.ok(seen.replace(/\s+/g, ' ').includes(plain), 'Save check uses the shared predicate');
  const send = readFileSync('lib/capital-goods-incoming/send.ts', 'utf8');
  assert.doesNotMatch(send, /wms_id IS NULL AND (w\.)?(wms_request_payload->>'wms_id'|payload_id) IS NULL/, 'Resend check has no private copy');
  assert.equal(send.match(/unidentifiedIncomingWmsLog\(/g)?.length, 2);
});
