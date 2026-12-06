import type { outgoing_goods, outgoing_good_items } from '@prisma/client';
import { ReceiptError } from '../capital-goods-incoming/contracts';
import { scopeFrom as incomingScope } from '../capital-goods-incoming/contracts';
export { fail, ReceiptError, expectedVersion } from '../capital-goods-incoming/contracts';
export type { Actor, Scope, SendState } from '../capital-goods-incoming/contracts';
export { authorize } from '../capital-goods-incoming/auth';
export function scopeFrom(company: number, id: string, input: { outgoing_date?: unknown; reference?: unknown }) {
  return incomingScope(company, id, { incoming_date: input.outgoing_date, reference: input.reference });
}
export type Control = {
  company_code: number; outgoing_good_id: number; outgoing_date: Date; wms_id: string; save_key: string;
  version: number; created_by: string; updated_by: string;
  lock_kind: 'BZ' | 'SEZ' | null; locked_version: number | null; locked_by: string | null; locked_at: Date | null;
  send_state: import('../capital-goods-incoming/contracts').SendState; claim_id: string | null;
  tracking_log_id: bigint | null; claimed_at: Date | null; armed_at: Date | null; outcome_code: string | null;
};
export type Owned = { control: Control; header: outgoing_goods; items: outgoing_good_items[] };
export type OutgoingDTO = import('../capital-goods-incoming/contracts').Scope & {
  owned: true; version: number; locked: boolean; send: Control['send_state']; reason: string | null;
  document: ReturnType<typeof import('./repository').sourceInput>;
  actions: { edit: boolean; delete: boolean; send: boolean; submit: boolean };
};
const messages: Record<string, string> = {
  FORBIDDEN: 'You do not have permission for this OUT action.',
  UNAUTHORIZED: 'Sign in again before continuing.',
  INVALID_ORIGIN: 'Reopen this page from the application.',
  INVALID_DOCUMENT_DATE: 'Use a valid document date, no later than today.',
  INVALID_EVIDENCE_NUMBER: 'Evidence number is required, must not exceed 50 characters and must contain no control characters.',
  EVIDENCE_NUMBER_TOO_LONG: 'Outgoing evidence number must not exceed 50 characters.',
  SAVE_KEY_REQUIRED: 'Reopen the OUT form before saving.',
  DUPLICATE_SAVE: 'This Save was already recorded. Refresh the transaction list before continuing.',
  EXACT_CHILD_REQUIRED: 'Refresh the list and select the exact outgoing item to edit.',
  EXACT_SOURCE_TUPLE_REQUIRED: 'Refresh the outgoing document before continuing.',
  EXPECTED_VERSION_REQUIRED: 'Refresh the outgoing document version before continuing.',
  EDIT_NOT_ALLOWED: 'This OUT document changed or is locked. Refresh its status.',
  SUBMIT_NOT_ALLOWED: 'Submit requires the current unlocked BZ document.',
  ACTIVE_BZ_REQUIRED: 'Submit requires an active BZ company.',
  ACTIVE_SEZ_REQUIRED: 'Send INSW requires an active SEZ company.',
};
export function errorResponse(error: unknown): Response {
  if (error instanceof ReceiptError && error.code === 'INSUFFICIENT_STOCK' && 'detail' in error) return Response.json({ success: false, code: error.code, message: error.message, data: error.detail, errors: [{ field: 'qty', message: error.message }] }, { status: 400 });
  const e = error as { code?: string; status?: number };
  const conflict = ['P2002', 'P2034', '23505', '40001'].includes(e?.code ?? '');
  const local = error instanceof Error && 'status' in error;
  return Response.json({ success: false, code: conflict ? 'SAVE_CONFLICT' : local ? e.code : 'OUT_REVIEW_REQUIRED',
    message: conflict ? 'Save conflict. Refresh before saving again.' : messages[e?.code ?? ''] || 'OUT source or delivery evidence requires review. Refresh its status and check INSW Logs.' },
  { status: conflict ? 409 : local ? e.status : 500 });
}

/** Same trimmed, nonblank, control-free 50-character semantics as managed CG IN. */
export function managedEvidenceNumber(value: unknown): string {
  if (typeof value !== 'string') throw new ReceiptError('INVALID_EVIDENCE_NUMBER', 400);
  const evidence = value.trim();
  if (!evidence || evidence.length > 50 || /[\x00-\x1f\x7f]/.test(evidence)) throw new ReceiptError('INVALID_EVIDENCE_NUMBER', 400);
  return evidence;
}
