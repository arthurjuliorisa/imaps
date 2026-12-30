export class ReceiptError extends Error {
  constructor(public readonly code: string, public readonly status = 409, public readonly context?: { field?: string; item?: number; receipt?: number; row?: number; group?: string; column?: string; value?: string }) { super(code); }
}
export function fail(code: string, status = 409, context?: { field?: string; item?: number; receipt?: number; row?: number; group?: string; column?: string; value?: string }): never { throw new ReceiptError(code, status, context); }
export type Scope = { company: number; id: number; date: string; reference: string };
export type Grants = { canView: boolean; canCreate: boolean; canEdit: boolean; canDelete: boolean; canSend: boolean };
export type Actor = { company: number; user: string; grants: Grants };
export type SendState = 'NONE' | 'CLAIMED' | 'FROZEN' | 'ARMED' | 'SUCCESS' | 'REJECTED' | 'UNKNOWN' | 'REPAIR_NEEDED' | 'PREP_FAILED';
export type StockKey = { company: number; type: string; code: string; uom: string; name: string; date: string; version: number };
export type Control = {
  company_code: number; incoming_good_id: number; incoming_date: Date; wms_id: string; version: number;
  created_by: string; updated_by: string; lock_kind: 'BZ' | 'SEZ' | null; locked_by: string | null;
  locked_at: Date | null; locked_version: number | null; stock_version: number;
  stock_state: 'PENDING' | 'FAILED' | 'COMPLETE'; remaining_keys: StockKey[]; stock_error_code: string | null;
  send_state: SendState; claim_id: string | null; tracking_log_id: bigint | null;
  claimed_at: Date | null; armed_at: Date | null; outcome_code: string | null;
};
export type ItemInput = { id?: number; item_type: 'HIBE-M' | 'HIBE-E' | 'HIBE-T'; item_code: string; item_name: string; hs_code: string | null; uom: string; qty: string; currency: 'USD' | 'IDR' | 'CNY' | 'EUR' | 'JPY'; amount: string };
export type ReceiptInput = { wms_id: string; incoming_date: string; owner: number; customs_document_type: string | null;
  ppkek_number: string; customs_registration_date: string | null; is_non_facility: boolean;
  incoming_evidence_number: string; invoice_number: string | null; invoice_date: string | null;
  shipper_name: string; items: ItemInput[] };
export type ReceiptDTO = Scope & { version: number; stock: Control['stock_state']; locked: boolean; send: SendState;
  observedHttp?: number | null; reason: string | null; receipt: ReceiptInput; actions: { edit: boolean; delete: boolean; stockRetry: boolean; submit: boolean; send: boolean } };
export function scopeFrom(company: number, id: string, input: { incoming_date?: unknown; reference?: unknown }): Scope {
  const date = input.incoming_date; const reference = input.reference;
  if (!/^[1-9]\d*$/.test(id) || Number(id) > 2147483647 || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || typeof reference !== 'string' || !reference || reference.length > 100) return fail('EXACT_SOURCE_TUPLE_REQUIRED', 400);
  return { company, id: Number(id), date, reference };
}
export function expectedVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fail('EXPECTED_VERSION_REQUIRED', 400);
  return value;
}
