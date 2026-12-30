// Client-safe: no database or server imports.
export type Direction = 'IN' | 'OUT';
export type DeleteItem = { id: number; item_type: string; item_code: string; item_name: string; uom: string; qty: string; currency: string; amount: string };
export type DeletePreview = { direction: Direction; reference: string; date: string; version: number | null; blocked: string | null; message: string | null; items: DeleteItem[] };
export type DeleteResult = { success: true; direction: Direction; reference: string; documentDeleted: boolean; version: number | null; deleted: DeleteItem[] };

/** References produced by iMAPS manual entry before the durable controls existed. WMS references never match. */
const manualReferences: Record<Direction, RegExp> = {
  IN: /^(HIBE-[MET]-IN|CAPITAL-IN)-\d{13}-\d{4}$/,
  OUT: /^((HIBE-[MET]-OUT|CAPITAL-OUT)-\d{13}-\d{4}|CG-\d{13}|CG-IMPORT-\d{13}-.+)$/,
};
export function isLegacyManualReference(direction: Direction, reference: string): boolean {
  return manualReferences[direction].test(reference);
}

export const deleteMessages: Record<string, string> = {
  UNAUTHORIZED: 'Sign in again before continuing.',
  FORBIDDEN: 'You do not have DELETE permission for Capital Goods transactions.',
  COMPANY_REQUIRED: 'Select a supported company before continuing.',
  INVALID_ORIGIN: 'Reopen this page from the application.',
  INVALID_TRANSACTION_ID: 'Refresh the list and select the transaction again.',
  EXACT_SOURCE_TUPLE_REQUIRED: 'Refresh the list and select the transaction again.',
  EXPECTED_VERSION_REQUIRED: 'Refresh the transaction before deleting.',
  SELECT_ITEMS: 'Select at least one item to delete.',
  DOCUMENT_NOT_FOUND: 'This transaction no longer exists. Refresh the list.',
  ITEMS_CHANGED: 'The items of this document changed. Refresh the list and select again.',
  DOCUMENT_CHANGED: 'This document changed while it was being deleted. Nothing was deleted. Refresh the list and try again.',
  DOCUMENT_LOCKED: 'This document was submitted or sent to INSW and can no longer be deleted.',
  STOCK_NOT_READY: 'Stock for this document is still being processed. Complete it with Retry Stock before deleting.',
  NOT_MANUAL_INPUT: 'Only manually entered Capital Goods transactions can be deleted. This document came from WMS or another source.',
  DELIVERY_HISTORY_EXISTS: 'This document has WMS or INSW transmission history and cannot be deleted.',
  STOCK_ALREADY_USED: 'Stock from this incoming item was already used. Delete the related outgoing transaction first.',
  REFERENCED_BY_OUTGOING: 'An outgoing transaction uses this incoming item. Delete the outgoing transaction first.',
};
