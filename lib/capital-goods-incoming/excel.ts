import ExcelJS from 'exceljs';
import JSZip from 'jszip'; // Already installed by ExcelJS; used only for namespace compatibility.
import { SaxesParser } from 'saxes';
import { createInflateRaw } from 'node:zlib';
import { Readable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { fail, ReceiptError, type Actor } from './contracts';
import { validateReceipt, editableInput } from './validation';
import { previewReferences } from './namespace';
import { validateMasters } from './repository';
import { saveReceipts } from './lifecycle';
import { sha256 } from './send';
// Already installed ExcelJS transitive ZIP directory reader; no filesystem/network.
const unzipper = require('unzipper') as { Open: { buffer(b: Buffer): Promise<{ files: { path: string; flags: number; compressionMethod: number; compressedSize: number; uncompressedSize: number; offsetToLocalFileHeader: number }[] }> } };
export const columns = ['group', 'incoming_date', 'owner', 'customs_document_type', 'ppkek_number', 'customs_registration_date',
  'incoming_evidence_number', 'invoice_number', 'invoice_date', 'shipper_name', 'item_type', 'item_code', 'item_name', 'hs_code', 'uom', 'qty', 'currency', 'amount'] as const;
export const limits = { compressed: 20 * 1024 * 1024, inflated: 40 * 1024 * 1024, entries: 200, rows: 1000, groups: 100, cells: 25000 };
const spreadsheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
/** ExcelJS matches literal element names. Normalize only SpreadsheetML element
 * prefixes, using resolved namespaces; never replace prefixes in cell values. */
export function excelCompatibleXml(xml: string): string | null {
  if (!/<\/?[^!?/\s>]+:/.test(xml)) return null;
  const parser = new SaxesParser({ xmlns: true });
  const output: string[] = []; const defaults: string[] = []; let changed = false;
  parser.on('doctype', () => fail('FORMULA_OR_EXTERNAL_LINK', 400));
  parser.on('error', () => fail('INVALID_WORKBOOK_XML', 400));
  parser.on('opentag', tag => {
    const name = tag.uri === spreadsheetNamespace ? tag.local : tag.name;
    if (name !== tag.name) changed = true;
    const attributes = Object.values(tag.attributes).map(a => [a.name, a.value]);
    let defaultNamespace = tag.attributes.xmlns?.value ?? defaults[defaults.length - 1] ?? '';
    if (!name.includes(':') && defaultNamespace !== tag.uri) {
      const declaration = attributes.find(a => a[0] === 'xmlns');
      if (declaration) declaration[1] = tag.uri; else attributes.push(['xmlns', tag.uri]);
      defaultNamespace = tag.uri;
    }
    defaults.push(defaultNamespace);
    output.push(`<${name}${attributes.map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}>`);
  });
  parser.on('closetag', tag => { output.push(`</${tag.uri === spreadsheetNamespace ? tag.local : tag.name}>`); defaults.pop(); });
  parser.on('text', value => output.push(defaults.length ? escapeXml(value) : value));
  parser.on('cdata', value => output.push(escapeXml(value)));
  parser.write(xml).close();
  return changed ? output.join('') : null;
}
export async function inspectZip(buffer: Buffer, maxInflated = limits.inflated) {
  if (!buffer.length || buffer.length > limits.compressed) fail('WORKBOOK_COMPRESSED_LIMIT', 400);
  let end = buffer.length - 22;
  for (; end >= Math.max(0, buffer.length - 65557); end--) if (buffer.readUInt32LE(end) === 0x06054b50 && end + 22 + buffer.readUInt16LE(end + 20) === buffer.length) break;
  if (end < 0 || buffer.readUInt32LE(end) !== 0x06054b50 || buffer.readUInt16LE(end + 4) !== 0 || buffer.readUInt16LE(end + 6) !== 0
    || buffer.readUInt16LE(end + 8) !== buffer.readUInt16LE(end + 10) || buffer.readUInt16LE(end + 10) > limits.entries
    || buffer.readUInt32LE(end + 16) + buffer.readUInt32LE(end + 12) !== end) fail('INVALID_ZIP_DIRECTORY', 400);
  const directory = await unzipper.Open.buffer(buffer);
  if (directory.files.length !== buffer.readUInt16LE(end + 10) || directory.files.length > limits.entries) fail('ZIP_ENTRY_LIMIT', 400);
  let inflated = 0; let cells = 0; let sheets = 0;
  const normalizedParts: { path: string; xml: string }[] = [];
  const names = new Set<string>();
  for (const entry of directory.files) {
    const name = entry.path.toLowerCase();
    if (names.has(name) || name.includes('..') || name.includes('\\') || name.startsWith('/') || /vbaproject|externallinks|\.bin$/.test(name)) fail('UNSAFE_WORKBOOK_PART', 400);
    names.add(name);
    if (entry.flags & 1 || ![0, 8].includes(entry.compressionMethod)) fail('UNSUPPORTED_ZIP_ENTRY', 400);
    const offset = entry.offsetToLocalFileHeader;
    if (offset < 0 || offset + 30 > end || buffer.readUInt32LE(offset) !== 0x04034b50) fail('INVALID_ZIP_HEADER', 400);
    const start = offset + 30 + buffer.readUInt16LE(offset + 26) + buffer.readUInt16LE(offset + 28);
    if (start + entry.compressedSize > buffer.readUInt32LE(end + 16) || start > end || entry.compressedSize < 0
      || buffer.readUInt16LE(offset + 6) !== entry.flags || buffer.readUInt16LE(offset + 8) !== entry.compressionMethod
      || buffer.subarray(offset + 30, offset + 30 + buffer.readUInt16LE(offset + 26)).toString('utf8') !== entry.path) fail('ZIP_HEADER_MISMATCH', 400);
    if (!(entry.flags & 8) && (buffer.readUInt32LE(offset + 18) !== entry.compressedSize || buffer.readUInt32LE(offset + 22) !== entry.uncompressedSize)) fail('ZIP_SIZE_MISMATCH', 400);
    const input = Readable.from([buffer.subarray(start, start + entry.compressedSize)]);
    const inflater = entry.compressionMethod === 8 ? createInflateRaw() : null;
    const stream = inflater ? input.pipe(inflater) : input;
    const chunks: Buffer[] = []; let actual = 0;
    try {
      for await (const chunk of stream) {
        actual += chunk.length; inflated += chunk.length;
        if (inflated > maxInflated) fail('WORKBOOK_INFLATED_LIMIT', 400);
        if (/\.xml$|\.rels$/.test(name)) chunks.push(Buffer.from(chunk));
      }
    } finally { input.destroy(); inflater?.destroy(); }
    if (actual !== entry.uncompressedSize) fail('ZIP_SIZE_MISMATCH', 400);
    const xml = Buffer.concat(chunks).toString('utf8');
    if (/<!DOCTYPE|<!ENTITY|vbaProject|macroEnabled|xlMacrosheet|TargetMode\s*=\s*["']External/i.test(xml) || /<(?:\w+:)?f[\s/>]/i.test(xml)) fail('FORMULA_OR_EXTERNAL_LINK', 400);
    const worksheet = /^xl\/worksheets\/[^/]+\.xml$/.test(name);
    if (worksheet) sheets++;
    if (/\.xml$|\.rels$/.test(name)) {
      if (xml.includes('\0')) fail('INVALID_WORKBOOK_XML', 400);
      const parser = new SaxesParser({ xmlns: false });
      parser.on('doctype', () => fail('FORMULA_OR_EXTERNAL_LINK', 400));
      parser.on('error', () => fail('INVALID_WORKBOOK_XML', 400));
      parser.on('opentag', tag => {
        const local = tag.name.split(':').pop();
        const attributes = tag.attributes as Record<string, string>;
        if (local === 'f' || Object.entries(attributes).some(([key, value]) => key.toLowerCase() === 'targetmode' && value.toLowerCase() === 'external'
          || /vbaProject|macroEnabled|xlMacrosheet/i.test(value))) fail('FORMULA_OR_EXTERNAL_LINK', 400);
        if (worksheet && local === 'c' && ++cells > limits.cells) fail('WORKBOOK_CELL_OR_ROW_LIMIT', 400);
        if (worksheet && local === 'row' && (!/^[1-9]\d*$/.test(attributes.r ?? '') || Number(attributes.r) > limits.rows + 1)) fail('WORKBOOK_CELL_OR_ROW_LIMIT', 400);
      });
      parser.write(xml).close();
      const compatible = excelCompatibleXml(xml);
      if (compatible !== null) normalizedParts.push({ path: entry.path, xml: compatible });
    }
  }
  if (sheets !== 1) fail('ONE_DATA_SHEET_REQUIRED', 400);
  return { inflated, entries: directory.files.length, cells, normalizedParts };
}
function cellContext(field: string | undefined, value: unknown, context: NonNullable<ReceiptError['context']> = {}) {
  const index = columns.findIndex(column => column === field);
  // Echo only bounded code/date/numeric values from this workbook, never names or document identifiers.
  const echo = field && ['group','incoming_date','owner','customs_document_type','customs_registration_date','invoice_date','item_type','item_code','hs_code','uom','qty','currency','amount'].includes(field);
  const display = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value)
    : value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : value == null ? '' : '(non-text cell)';
  return { ...context, ...(field ? { field } : {}), ...(index >= 0 ? { column: String.fromCharCode(65 + index) } : {}),
    ...(echo ? { value: display.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80) } : {}) };
}
function workbookContext(parsed: { rowValues: Map<number, Record<string, string>> }, row: number, context?: ReceiptError['context']) {
  return cellContext(context?.field, context?.field ? parsed.rowValues.get(row)?.[context.field] : undefined, context);
}
export async function readWorkbook(buffer: Buffer) {
  const { normalizedParts } = await inspectZip(buffer); // Safety checks apply to the original bytes first.
  let compatible = buffer;
  if (normalizedParts.length) {
    const zip = await JSZip.loadAsync(buffer);
    for (const part of normalizedParts) zip.file(part.path, part.xml);
    compatible = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(compatible as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  if (workbook.worksheets.length !== 1) fail('ONE_DATA_SHEET_REQUIRED', 400);
  const sheet = workbook.worksheets[0];
  if (sheet.state !== 'visible') fail('HIDDEN_DATA_SHEET', 400);
  const header = sheet.getRow(1).values as ExcelJS.CellValue[];
  if (columns.some((name, n) => header[n + 1] !== name)) fail('INVALID_WORKBOOK_COLUMNS', 400);
  const groups = new Map<string, { header: Record<string, unknown>; items: Record<string, unknown>[]; rows: number[] }>();
  const rowValues = new Map<number, Record<string, string>>();
  let rows = 0; let cells = 0; const errors: { row: number; code: string; group?: string; context?: ReceiptError['context'] }[] = [];
  sheet.eachRow((row, index) => {
    row.eachCell(cell => { cells++; if (cell.type === ExcelJS.ValueType.Formula || cell.type === ExcelJS.ValueType.Hyperlink || cell.type === ExcelJS.ValueType.Error) fail('UNSAFE_CELL', 400); });
    if (index === 1) return;
    rows++; if (rows > limits.rows || cells > limits.cells) fail('WORKBOOK_CELL_OR_ROW_LIMIT', 400);
    const values: Record<string, string> = {};
    for (let n = 0; n < columns.length; n++) {
      const value = row.getCell(n + 1).value;
      if (value !== null && typeof value !== 'string') { errors.push({ row: index, group: values.group, code: 'TEXT_CELLS_REQUIRED', context: cellContext(columns[n], value) }); return; }
      values[columns[n]] = (value ?? '').trim();
    }
    rowValues.set(index, values);
    if (!values.group || values.group.length > 100 || row.cellCount > columns.length) { errors.push({ row: index, code: 'INVALID_GROUP_OR_COLUMNS', context: cellContext('group', values.group) }); return; }
    const { group, item_type, item_code, item_name, hs_code, uom, qty, currency, amount, ...h } = values;
    const hValue = { ...h, owner: Number(h.owner), invoice_number: h.invoice_number || null, invoice_date: h.invoice_date || null };
    const prior = groups.get(group);
    if (prior && JSON.stringify(prior.header) !== JSON.stringify(hValue)) {
      const field = Object.keys(hValue).find(key => prior.header[key] !== (hValue as Record<string, unknown>)[key]);
      errors.push({ row: index, group, code: 'GROUP_HEADER_MISMATCH', context: cellContext(field, field ? values[field] : undefined) }); return;
    }
    const receipt: { header: Record<string, unknown>; items: Record<string, unknown>[]; rows: number[] } = prior ?? { header: hValue, items: [], rows: [] };
    receipt.items.push({ item_type, item_code, item_name, hs_code: hs_code || null, uom, qty, currency, amount }); receipt.rows.push(index); groups.set(group, receipt);
    if (groups.size > limits.groups) fail('RECEIPT_GROUP_LIMIT', 400);
  });
  if (!rows) fail('EMPTY_WORKBOOK', 400);
  return { groups, errors, rowValues, workbookHash: sha256(buffer.toString('base64')) };
}
export async function previewWorkbook(db: PrismaClient, actor: Actor, buffer: Buffer) {
  const parsed = await readWorkbook(buffer);
  const groups = [...parsed.groups];
  const dates = groups.map(([, g]) => String(g.header.incoming_date));
  // Invalid dates never reach SQL casts.
  const { realDate, jakartaToday } = await import('./validation');
  const invalidDate = dates.findIndex(d => !realDate(d) || d > jakartaToday());
  if (invalidDate >= 0) fail('INVALID_DATES', 400, cellContext('incoming_date', dates[invalidDate], { receipt: invalidDate + 1, row: groups[invalidDate][1].rows[0], group: groups[invalidDate][0] }));
  const refs = dates.length ? await previewReferences(db, actor.company, dates) : [];
  const receipts: { group: string; reference: string; receipt: ReturnType<typeof editableInput>; rows: number[] }[] = [];
  for (let n = 0; n < groups.length; n++) {
    const [group, value] = groups[n];
    try {
      const v = validateReceipt({ ...value.header, wms_id: refs[n], items: value.items }, actor.company);
      receipts.push({ group, reference: refs[n], receipt: editableInput(v), rows: value.rows });
    } catch (error) {
      if (!(error instanceof ReceiptError)) throw error;
      const rows = error.context?.item ? [value.rows[error.context.item - 1]] : value.rows;
      parsed.errors.push(...rows.map(row => ({ row, group, code: error.code, context: workbookContext(parsed, row, error.context) })));
    }
  }
  if (!parsed.errors.length) {
    try { await db.$transaction(tx => validateMasters(tx, actor.company, receipts.map(r => validateReceipt(r.receipt, actor.company)))); }
    catch (error) {
      if (!(error instanceof ReceiptError)) throw error;
      const receipt = error.context?.receipt ? receipts[error.context.receipt - 1] : undefined;
      const rows = receipt ? (error.context?.item ? [receipt.rows[error.context.item - 1]] : receipt.rows) : [0];
      parsed.errors.push(...rows.map(row => ({ row, group: receipt?.group, code: error.code, context: workbookContext(parsed, row, error.context) })));
    }
  }
  return { workbookHash: parsed.workbookHash, receipts, errors: parsed.errors };
}
export async function confirmWorkbook(db: PrismaClient, actor: Actor, buffer: Buffer, reviewed: { workbookHash: string; groups: { group: string; reference: string }[] }) {
  const parsed = await readWorkbook(buffer);
  if (parsed.errors.length || parsed.workbookHash !== reviewed.workbookHash || !Array.isArray(reviewed.groups) || reviewed.groups.length !== parsed.groups.size) fail('WORKBOOK_PREVIEW_CHANGED');
  const fixed = new Map(reviewed.groups.map(g => [g.group, g.reference]));
  if (fixed.size !== parsed.groups.size) fail('WORKBOOK_PREVIEW_CHANGED');
  const raw = [...parsed.groups].map(([group, value]) => ({ ...value.header, wms_id: fixed.get(group), items: value.items }));
  try { return await saveReceipts(db, actor, raw); } // Exact reviewed IDs, inserts only; no reallocation.
  catch (error) {
    if (!(error instanceof ReceiptError) || !error.context?.receipt) throw error;
    const [group, value] = [...parsed.groups][error.context.receipt - 1];
    const row = value.rows[(error.context.item ?? 1) - 1];
    fail(error.code, error.status, { ...workbookContext(parsed, row, error.context), row, group });
  }
}
export async function workbookTemplate() {
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('Capital Goods IN');
  sheet.columns = columns.map(header => ({ header, key: header, width: 23, style: { numFmt: '@' } }));
  sheet.addRow(['receipt-1', '2026-12-02', '1370', 'N', 'N', 'N', 'EVIDENCE-1', '', '', 'Supplier', 'HIBE-M', 'MACHINE-1', 'Machine', '', 'PCS', '1.000', 'IDR', '0.0000']);
  sheet.getRow(1).font = { bold: true }; sheet.views = [{ state: 'frozen', ySplit: 1 }];
  return book.xlsx.writeBuffer();
}
export async function workbookRequest(request: Request, allowance = 0) {
  const reader = request.body?.getReader(); if (!reader) return fail('WORKBOOK_REQUIRED', 400);
  let size = 0; const parts: Buffer[] = [];
  try {
    for (;;) { const next = await reader.read(); if (next.done) break; size += next.value.length;
      if (size > limits.compressed + allowance) fail('WORKBOOK_COMPRESSED_LIMIT', 400); parts.push(Buffer.from(next.value)); }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(parts);
}

// Confirm uses a bounded binary envelope: uint32be JSON byte length, reviewed
// workbook hash/group-reference JSON, then unchanged compressed workbook bytes.
export async function confirmWorkbookRequest(request: Request) {
  const bytes = await workbookRequest(request, 65540);
  if (bytes.length < 5) fail('REVIEW_REQUIRED', 400);
  const length = bytes.readUInt32BE(0);
  if (!length || length > 65536 || 4 + length >= bytes.length) fail('INVALID_REVIEW', 400);
  let reviewed: { workbookHash: string; groups: { group: string; reference: string }[] };
  try { reviewed = JSON.parse(bytes.subarray(4, 4 + length).toString('utf8')); } catch { return fail('INVALID_REVIEW', 400); }
  if (!reviewed || typeof reviewed.workbookHash !== 'string' || !Array.isArray(reviewed.groups) || reviewed.groups.length > 100
    || reviewed.groups.some(g => !g || typeof g.group !== 'string' || typeof g.reference !== 'string')) fail('INVALID_REVIEW', 400);
  return { buffer: bytes.subarray(4 + length), reviewed };
}
