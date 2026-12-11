// Local CG IN allowlist: never render arbitrary server/exception messages.
export type Operation = 'save' | 'edit' | 'preview' | 'confirm' | 'reference' | 'status' | 'stock-retry' | 'submit' | 'send';
export type ErrorContext = { field?: string; item?: number; receipt?: number; row?: number; group?: string; column?: string; value?: string };
const messages: Record<string, string> = {
  NOT_LOCAL_RECEIPT: 'This receipt is not owned by local Capital Goods IN. Refresh the list and ask an administrator to check its source.',
  INVALID_RECEIPT: 'Check the required receipt fields and item values.',
  INVALID_DECIMAL: 'Use an exact decimal: quantity must be positive (up to 3 decimal places); amount must be nonnegative (up to 4).',
  INVALID_DATES: 'Use a valid incoming date no later than today.',
  INVALID_INVOICE_PAIR: 'Fill in both invoice number and invoice date, or leave both blank.',
  PARTIAL_NON_FACILITY: 'For non facility receipts, set customs type, PPKEK and registration date all to N.',
  INVALID_CUSTOMS: 'Choose a supported incoming customs type and a registration date no later than the incoming date.',
  SEZ_REQUIRED: 'Free movement requires a receiving SEZ company. Correct the customs type.',
  DUPLICATE_ITEM: 'Combine duplicate item type/code/UOM lines and remove repeated item IDs.',
  NONCANONICAL_FI: 'Preview the FI reference again for the selected company and incoming date.',
  INACTIVE_COMPANY_OR_OWNER: 'The receiving company or owner is inactive or unavailable. Ask an administrator to check company setup.',
  INACTIVE_TYPE_OR_UOM: 'An item type is inactive or its UOM has no active INSW mapping. Ask an administrator to check master data.',
  ITEM_TYPE_CONFLICT: 'An item code/UOM already has a different stock item type. Check the item identity.',
  STALE_VERSION: 'The receipt version changed. Refresh its status and review the current version before any further action.',
  CONTROL_VERSION_CONFLICT: 'The receipt changed during this request. Refresh and review its current status before any further action.',
  EDIT_NOT_ALLOWED: 'Edit requires the current unlocked version with stock COMPLETE. Refresh and check stock and lock status.',
  SUBMIT_NOT_ALLOWED: 'Submit requires the current unlocked BZ receipt. Refresh and check its version and lock; a locked receipt must not be submitted again.',
  SEND_NOT_ELIGIBLE: 'Send requires the current unlocked SEZ receipt with stock COMPLETE and no prior attempt. Refresh status; do not resend an attempted delivery.',
  IMMUTABLE_RECEIPT_FIELDS: 'Reference, incoming date and customs fields cannot change after Save.',
  UNKNOWN_ITEM_ID: 'An item does not belong to this receipt. Refresh and review the original item lines.',
  ITEM_REMOVAL_OR_REPLACEMENT: 'Keep existing items and their type, code and UOM. Only supported additions and increases are allowed.',
  QUANTITY_DECREASE: 'Existing item quantities cannot decrease. Review the original quantity.',
  LEGACY_STOCK_RECOVERY_ONLY: 'This legacy receipt supports stock recovery only. Ask an administrator to review it.',
  ACTIVE_BZ_REQUIRED: 'BZ Submit requires an active BZ company. Ask an administrator to check company setup.',
  ACTIVE_SEZ_REQUIRED: 'SEZ Send requires an active SEZ company. Ask an administrator to check company setup.',
  WORKBOOK_PREVIEW_CHANGED: 'The workbook or reviewed groups changed. Preview the same workbook again and review its exact references.',
  INVALID_REVIEW: 'The import confirmation is incomplete. Preview the workbook again before confirming.',
  WORKBOOK_REQUIRED: 'Select the Capital Goods IN workbook before Preview.',
  EMPTY_WORKBOOK: 'The workbook has no data rows. Add receipts using the template.',
  TEXT_CELLS_REQUIRED: 'Use text cells, including dates, quantities and amounts. Correct this row.',
  GROUP_HEADER_MISMATCH: 'Header fields differ within this group. Make them identical for all rows of the receipt.',
  INVALID_GROUP_OR_COLUMNS: 'Supply a group and use exactly the template columns.',
  INVALID_WORKBOOK_COLUMNS: 'Use the template column names and order.',
  ONE_DATA_SHEET_REQUIRED: 'Use exactly one data sheet in the workbook.',
  HIDDEN_DATA_SHEET: 'Unhide the data sheet before Preview.',
  FORMULA_OR_EXTERNAL_LINK: 'Remove formulas, macros and external links; use plain text values.',
  UNSAFE_CELL: 'Replace formulas, hyperlinks and error cells with plain text values.',
  RECEIPT_GROUP_LIMIT: 'Use between 1 and 100 receipt groups and no more than 1,000 items.',
  INVALID_NEW_ITEMS: 'New receipts require up to 1,000 new items without existing item IDs.',
  DUPLICATE_REFERENCE: 'Each receipt must have a distinct reviewed FI reference. Preview the groups again.',
  REFERENCE_CONFLICT: 'The FI reference collided with another save; this transaction was rolled back. Check saved receipts, then retry an unpreviewed Save or obtain a new preview.',
  REFERENCE_HISTORY_CONFLICT: 'The reference has existing history. Ask an administrator to reconcile it before proceeding.',
  UNAUTHORIZED: 'Your session is unavailable. Sign in again, then check saved receipt status.',
  FORBIDDEN: 'You do not have permission for this action. Ask an administrator to check access.',
  COMPANY_REQUIRED: 'Select a supported company before continuing.',
  INVALID_ORIGIN: 'The request origin could not be verified. Reopen this page from the application.',
  CAPITAL_GOODS_IN_DISABLED: 'Capital Goods IN is disabled for this company. Ask an administrator to check availability.',
  EXACT_SOURCE_TUPLE_REQUIRED: 'The exact receipt ID, incoming date and reference are required. Refresh the receipt list.',
  EXPECTED_VERSION_REQUIRED: 'The receipt version is missing. Refresh its status before continuing.',
  BATCH_LIMIT: 'Select between 1 and 100 receipt dates.',
  BATCH_LIMIT_OR_SCOPE: 'Refresh the current company page with no more than 100 receipts.',
  AMBIGUOUS_SOURCE_TUPLE: 'The receipt identity is ambiguous. Ask an administrator to check the exact date and reference.',
  STOCK_PROGRESS_CHANGED: 'Stock progress changed. Check the saved receipt before continuing.',
  STOCK_CALCULATION_FAILED: 'Stock processing failed. Refresh the saved receipt status and ask an administrator to review the calculation before using Retry Stock.',
};
for (const code of ['WORKBOOK_COMPRESSED_LIMIT','WORKBOOK_INFLATED_LIMIT','WORKBOOK_CELL_OR_ROW_LIMIT','ZIP_ENTRY_LIMIT']) messages[code] = 'The workbook exceeds import limits (20 MiB compressed, 40 MiB expanded, 1,000 rows / 100 groups). Reduce its size.';
for (const code of ['INVALID_ZIP_DIRECTORY','INVALID_ZIP_HEADER','ZIP_HEADER_MISMATCH','ZIP_SIZE_MISMATCH','INVALID_WORKBOOK_XML','UNSAFE_WORKBOOK_PART','UNSUPPORTED_ZIP_ENTRY']) messages[code] = 'The workbook is invalid or unsupported. Export a fresh .xlsx using the template and plain text cells.';
for (const code of ['OWNERSHIP_LINKAGE_MISMATCH','SOURCE_LINKAGE_MISMATCH','ITEM_LINKAGE_MISMATCH','STOCK_LINKAGE_MISMATCH','TRACKING_LINKAGE_MISMATCH','INCOMPLETE_INSERT','FI_HISTORY_IDENTITY_REQUIRED','FI_HISTORY_RECONCILIATION_REQUIRED','ORPHAN_HISTORY_REVIEW_REQUIRED','WMS_HISTORY_RECONCILIATION_REQUIRED','FROZEN_EVIDENCE_MISMATCH','FROZEN_HASH_MISMATCH','INCOMPLETE_PAYLOAD_COVERAGE','PAYLOAD_LINKAGE_MISMATCH','SEND_CLAIM_MISMATCH','SOURCE_CHANGED','SEND_CONFIG_CHANGED','ARM_CONFLICT','CLAIM_CONFLICT','FREEZE_CONFLICT','OUTCOME_CONFLICT','DEADLINE_OR_CANCELLATION']) messages[code] = 'Receipt or delivery evidence needs administrator review. Refresh authoritative status; do not repeat Submit or Send.';
for (const code of ['PREPARATION_REVIEW_REQUIRED','OUTCOME_REVIEW_REQUIRED','CONTROL_BOOKKEEPING_REVIEW_REQUIRED','MAY_HAVE_INVOKED_REVIEW_REQUIRED','DELIVERY_REVIEW_REQUIRED']) messages[code] = 'Delivery needs review. Check authoritative receipt and provider evidence with an administrator; do not resend.';
const labels: Record<Operation, string> = { save: 'Save', edit: 'Edit', preview: 'Import preview', confirm: 'Import confirmation', reference: 'Reference preview', status: 'Receipt status refresh', 'stock-retry': 'Stock processing', submit: 'BZ Submit', send: 'SEZ Send' };
export function errorMessage(operation: Operation, code?: string, diagnostic?: string, context?: ErrorContext): string {
  const fieldRules: Record<string, string> = {
    item_type: 'Choose HIBE-M, HIBE-E or HIBE-T.', currency: 'Choose USD, IDR, CNY, EUR or JPY.',
    owner: 'Owner must be a positive integer company code.',
    incoming_date: 'Use a real calendar date in YYYY-MM-DD format.', customs_registration_date: 'Use a real YYYY-MM-DD date or N for non facility.',
    invoice_date: 'Use a real YYYY-MM-DD date or leave the optional invoice pair blank.',
    item_code: 'Item code requires 1–50 characters.', item_name: 'Item name requires 1–200 characters.',
    uom: 'UOM requires 1–20 characters.', hs_code: 'HS code must be blank or 1–20 characters.',
    shipper_name: 'Supplier requires 1–200 characters.', incoming_evidence_number: 'Evidence number requires 1–50 characters.',
    invoice_number: 'Invoice number must be blank or 1–50 characters.', ppkek_number: 'PPKEK requires 1–50 characters.',
    customs_document_type: 'Customs type requires a supported incoming type or N.',
  };
  const detail = code === 'INVALID_RECEIPT' && context?.field && fieldRules[context.field] ? fieldRules[context.field]
    : code === 'INVALID_DECIMAL' && context?.field === 'qty' ? 'Quantity must be a positive decimal with at most 12 integer digits and 3 decimal places; no exponent or leading zeros.'
    : code === 'INVALID_DECIMAL' && context?.field === 'amount' ? 'Amount must be a nonnegative decimal with at most 14 integer digits and 4 decimal places; no exponent or leading zeros.'
    : code ? messages[code] : undefined;
  const location = [context?.row ? `Row ${context.row}` : '', typeof context?.group === 'string' && context.group.length <= 100 && !/[\x00-\x1f\x7f]/.test(context.group) ? `Group ${context.group}` : '', context?.receipt ? `Receipt ${context.receipt}` : '', context?.item ? `Item ${context.item}` : '', context?.column && /^[A-R]$/.test(context.column) ? `Column ${context.column}` : '', context?.field && /^[a-z_]+$/.test(context.field) ? context.field.replaceAll('_', ' ') : ''].filter(Boolean).join(' · ');
  const invalidValue = typeof context?.value === 'string' ? ` Invalid value: ${JSON.stringify(context.value.slice(0, 80))}.` : '';
  const fallback = operation === 'preview' ? 'Import preview could not be completed. Preview does not save receipts. Try Preview again; if the problem persists, give the diagnostic reference to an administrator.' : `${labels[operation]} could not be confirmed. Refresh saved receipt status before further action.${operation === 'send' || operation === 'submit' ? ' Do not repeat Submit or Send until the persisted outcome is checked.' : ''}`;
  return `${detail ? `${labels[operation]}: ${detail}` : fallback}${location ? ` (${location})` : ''}${invalidValue}${diagnostic && /^[a-f0-9-]{36}$/.test(diagnostic) ? ` Diagnostic reference: ${diagnostic}.` : ''}`;
}
export class LocalRequestError extends Error {
  constructor(public readonly operation: Operation, public readonly status: number | null, public readonly code?: string, public readonly diagnostic?: string, public readonly context?: ErrorContext) { super(errorMessage(operation, code, diagnostic, context)); }
}
export async function readResult(response: Response, operation: Operation) {
  let result;
  try { result = await response.json(); } catch { throw new LocalRequestError(operation, response.status); }
  if (!result || typeof result !== 'object') throw new LocalRequestError(operation, response.status);
  if (!response.ok) throw new LocalRequestError(operation, response.status, result.code, result.diagnostic, result.context);
  const valid = operation === 'confirm' ? Array.isArray(result) && result.length > 0
    : operation === 'save' ? result.success === true && Array.isArray(result.receipts) && result.receipts.length > 0 && result.receipts.every((r: { company?: unknown; id?: unknown; date?: unknown; reference?: unknown } | null) => r && Number.isSafeInteger(r.company) && Number.isSafeInteger(r.id) && Number(r.id) > 0 && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && typeof r.reference === 'string' && r.reference.length > 0)
    : operation === 'edit' ? Number.isSafeInteger(result.version) && typeof result.changed === 'boolean'
    : operation === 'preview' ? Array.isArray(result.receipts) && Array.isArray(result.errors) && typeof result.workbookHash === 'string'
    : operation === 'reference' ? Array.isArray(result.references) && result.references.every((v: unknown) => typeof v === 'string')
    : operation === 'status' ? Array.isArray(result.receipts) && !!result.feature
    : operation === 'submit' ? result.locked === true
    : operation === 'send' ? ['SUCCESS','UNKNOWN','REJECTED','REPAIR_NEEDED','PREP_FAILED'].includes(result.state)
    : ['COMPLETE','PENDING','FAILED'].includes(result.state);
  if (!valid) throw new LocalRequestError(operation, response.status);
  return result;
}
export function requestMessage(error: unknown, operation: Operation) {
  return error instanceof LocalRequestError ? error.message : errorMessage(operation);
}
export function uncertainRequest(error: unknown) {
  return !(error instanceof LocalRequestError) || error.status === null || error.status >= 500 || !error.code;
}
export function commandOutcome(action: 'submit' | 'send' | 'stock-retry', result: { state?: string; locked?: boolean }) {
  if (action === 'send') return result.state === 'SUCCESS' ? { success: true, message: 'INSW: SUCCESS' } : { success: false, message: `INSW: ${['REJECTED','UNKNOWN','REPAIR_NEEDED','PREP_FAILED'].includes(result.state ?? '') ? result.state : 'review required'}. Check receipt and provider evidence with an administrator; do not resend.` };
  if (action === 'submit') return result.locked === true ? { success: true, message: 'BZ receipt permanently locked. No transmission requested.' } : { success: false, message: errorMessage('submit') };
  return result.state === 'COMPLETE' ? { success: true, message: 'Stock: COMPLETE' } : { success: false, message: result.state === 'PENDING' ? 'Stock: PENDING. Refresh status; remaining work can be processed with Retry Stock.' : result.state === 'FAILED' ? messages.STOCK_CALCULATION_FAILED : errorMessage('stock-retry') };
}
