import { z } from 'zod';
import { INCOMING_CUSTOMS_TYPES } from '../validators/constants/customs-document-types';
import { fail, ReceiptError, type ReceiptInput } from './contracts';
import { canonicalReference } from './namespace';
export function realDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number(s.slice(0, 4)) >= 1 && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
export function jakartaToday(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function decimal(value: string, precision: number, scale: number, positive: boolean): string {
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(value)) return fail('INVALID_DECIMAL', 400);
  const [whole, fraction = ''] = value.split('.');
  if (whole.length > precision - scale || fraction.length > scale || positive && !/[1-9]/.test(value)) return fail('INVALID_DECIMAL', 400);
  return whole + (fraction.replace(/0+$/, '') ? '.' + fraction.replace(/0+$/, '') : '');
}
const text = (max: number) => z.string().trim().min(1).max(max).refine(v => !/[\x00-\x1f\x7f]/.test(v));
const date = z.string().refine(realDate);
const item = z.object({ id: z.number().int().positive().optional(), item_type: z.enum(['HIBE-M', 'HIBE-E', 'HIBE-T']),
  item_code: text(50), item_name: text(200), hs_code: text(20).nullable(), uom: text(20),
  qty: z.string(), currency: z.enum(['USD', 'IDR', 'CNY', 'EUR', 'JPY']),
  amount: z.string() }).strict();
const schema = z.object({ wms_id: z.string().max(100), incoming_date: date, owner: z.number().int().positive(),
  customs_document_type: text(30), ppkek_number: text(50), customs_registration_date: z.union([date, z.literal('N')]),
  incoming_evidence_number: text(50), invoice_number: text(50).nullable(), invoice_date: date.nullable(),
  shipper_name: text(200), items: z.array(item).min(1).max(1000) }).strict();
export function validateReceipt(raw: unknown, company: number, today = jakartaToday()): ReceiptInput {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path ?? [];
    const field = [...path].reverse().find(p => typeof p === 'string' && p !== 'items');
    return fail('INVALID_RECEIPT', 400, { ...(typeof field === 'string' ? { field } : {}), ...(path[0] === 'items' && typeof path[1] === 'number' ? { item: path[1] + 1 } : {}) });
  }
  const v = parsed.data;
  canonicalReference(v.wms_id, company, v.incoming_date);
  if (v.incoming_date > today) fail('INVALID_DATES', 400);
  if (Boolean(v.invoice_number) !== Boolean(v.invoice_date)) fail('INVALID_INVOICE_PAIR', 400, { field: v.invoice_number ? 'invoice_date' : 'invoice_number' });
  const markers = [v.customs_document_type, v.ppkek_number, v.customs_registration_date].filter(v => v === 'N').length;
  if (markers && markers !== 3) fail('PARTIAL_NON_FACILITY', 400);
  if (!markers && (!(INCOMING_CUSTOMS_TYPES as readonly string[]).includes(v.customs_document_type) || v.customs_registration_date > v.incoming_date)) fail('INVALID_CUSTOMS', 400);
  if (v.customs_document_type.startsWith('free_movement') && ![1370, 1380].includes(company)) fail('SEZ_REQUIRED', 400);
  const keys = new Set<string>(); const ids = new Set<number>();
  for (const [index, i] of v.items.entries()) {
    for (const field of ['qty', 'amount'] as const) {
      try { i[field] = decimal(i[field], field === 'qty' ? 15 : 18, field === 'qty' ? 3 : 4, field === 'qty'); }
      catch (error) { if (error instanceof ReceiptError) fail(error.code, error.status, { item: index + 1, field }); throw error; }
    }
    const key = JSON.stringify([i.item_type, i.item_code, i.uom]);
    if (keys.has(key) || i.id !== undefined && ids.has(i.id)) fail('DUPLICATE_ITEM', 400, { item: index + 1 });
    keys.add(key); if (i.id !== undefined) ids.add(i.id);
  }
  return { ...v, customs_document_type: markers ? null : v.customs_document_type,
    customs_registration_date: markers ? null : v.customs_registration_date, is_non_facility: markers === 3 };
}
export function editableInput(v: ReceiptInput) {
  const { is_non_facility, ...raw } = v;
  return { ...raw, customs_document_type: is_non_facility ? 'N' : v.customs_document_type,
    customs_registration_date: is_non_facility ? 'N' : v.customs_registration_date };
}
