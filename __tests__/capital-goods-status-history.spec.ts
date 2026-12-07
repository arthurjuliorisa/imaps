import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliveryConflicts, assertDeliveryHistory } from '../lib/capital-goods-outgoing/history';
import { statusHistoryDocumentPath } from '../lib/capital-goods-incoming/status-history';
import { foldedReference, JS_TRIM } from '../lib/capital-goods-incoming/namespace';

const scope = { company: 1370, id: 7, date: '2026-12-06', reference: 'FO-1370-261206-007' };

test('decoded candidate screen cannot drop ASCII-folded equality for either direction or legacy literals', () => {
  const references = ['FI-1370-261206-007', scope.reference, 'legacy.*+?^${}()|[]\\"/%_', 'éİſ', '', '123', 'true'];
  const path = statusHistoryDocumentPath(references);
  const regex = new RegExp(JSON.parse(path.slice(path.indexOf('like_regex ') + 11, -1)));
  for (const reference of references) {
    for (const space of JS_TRIM) {
      const value = space + reference.replace(/[A-Z]/g, c => c.toLowerCase()) + space;
      assert.equal(foldedReference(value), foldedReference(reference));
      assert.equal(regex.test(value), true);
    }
  }
  assert.match(path, /@\.type\(\) != "string"/); // Numeric/object evidence remains for exact SQL checks.
  assert.equal(statusHistoryDocumentPath([scope.reference, scope.reference]), statusHistoryDocumentPath([scope.reference]));
});

for (const count of [1, 100]) test(`OUT conflict batch preserves source dates and tracking exclusion for ${count} candidates`, async () => {
  let reads = 0;
  const scopes = Array.from({ length: count }, (_, i) => ({ ...scope, id: i + 7 }));
  const db = { $queryRaw: async (query: any) => {
    reads++;
    assert.ok(query.values.includes(BigInt(42)));
    const candidates = JSON.parse(query.values.find((v: unknown) => typeof v === 'string' && v.startsWith('[{')));
    assert.deepEqual(candidates, scopes.map(s => ({ ...s, folded: foldedReference(s.reference) })));
    assert.ok(query.values.includes(statusHistoryDocumentPath(scopes.map(s => s.reference))));
    assert.match(query.sql, /CASE WHEN jsonb_path_exists\(insw_request_payload,/);
    assert.match(query.sql, /THEN insw_request_payload::text COLLATE "C" ILIKE ANY\(patterns\.refs\) ELSE false END/);
    assert.match(query.sql, /CASE WHEN jsonb_path_exists\(frozen_payload,/);
    assert.doesNotMatch(query.sql, /FROM jsonb_path_query\(frozen_payload/);
    assert.match(query.sql, /jsonb_path_query_array\(frozen_payload,/);
    return [{ id: 7, date: scope.date }, { id: 7, date: '2026-12-05' }];
  } };
  assert.deepEqual(await deliveryConflicts(db as never, scopes, BigInt(42)), new Set(['7/2026-12-06', '7/2026-12-05']));
  assert.equal(reads, 1);
});

test('OUT history rejects mixed companies and oversized batches before I/O, and skips empty batches', async () => {
  const db = { $queryRaw: async () => { throw Error('unexpected I/O'); } };
  assert.deepEqual(await deliveryConflicts(db as never, []), new Set());
  await assert.rejects(deliveryConflicts(db as never, [scope, { ...scope, company: 1380 }]));
  await assert.rejects(deliveryConflicts(db as never, Array(101).fill(scope)));
});

test('OUT authoritative mutation history consumer still denies conflicts and propagates query failure', async () => {
  await assert.rejects(assertDeliveryHistory({ $queryRaw: async () => [{ id: 7, date: '' }] } as never, 1370, scope.reference, 7), /DELIVERY_HISTORY_REVIEW_REQUIRED/);
  await assertDeliveryHistory({ $queryRaw: async () => [] } as never, 1370, scope.reference, 7);
  await assert.rejects(assertDeliveryHistory({ $queryRaw: async () => { throw Error('read failed'); } } as never, 1370, scope.reference, 7), /read failed/);
});
