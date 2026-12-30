import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import ExcelJS from 'exceljs';
import { ReceiptError } from '../lib/capital-goods-incoming/contracts';
import { errorResponse } from '../lib/capital-goods-incoming/error-response';
import { commandOutcome, errorMessage, readResult, requestMessage, uncertainRequest } from '../lib/capital-goods-incoming/error-messages';
import { validateReceipt } from '../lib/capital-goods-incoming/validation';
import { previewWorkbook, workbookTemplate } from '../lib/capital-goods-incoming/excel';
const actor = { company: 1310, user: 'offline', grants: { canView: true, canCreate: true, canEdit: true, canDelete: true, canSend: true } };
const raw = { wms_id: 'FI-1310-261202-001', incoming_date: '2026-12-02', owner: 1310, customs_document_type: 'N', ppkek_number: 'N', customs_registration_date: 'N', incoming_evidence_number: 'EV', invoice_number: null, invoice_date: null, shipper_name: 'Supplier', items: [{ item_type: 'HIBE-M', item_code: 'CODE', item_name: 'Machine', hs_code: null, uom: 'PCS', qty: '1', currency: 'IDR', amount: '0' }] };
test('validation retains stable codes and adds only known field/item context', async () => {
  for (const [patch, code, field] of [[{ item_code: '' }, 'INVALID_RECEIPT', 'item_code'], [{ qty: '1e2' }, 'INVALID_DECIMAL', 'qty']] as const) {
    assert.throws(() => validateReceipt({ ...raw, items: [{ ...raw.items[0], ...patch }] }, 1310), (e: unknown) => {
      assert.ok(e instanceof ReceiptError); assert.equal(e.code, code); assert.deepEqual(e.context, { item: 1, field }); return true;
    });
  }
  const response = errorResponse(new ReceiptError('STALE_VERSION', 409));
  assert.equal(response.status, 409);
  assert.match(requestMessage(await readResult(response, 'edit').catch(e => e), 'edit'), /version changed/i);
  assert.match(errorMessage('submit', 'SUBMIT_NOT_ALLOWED'), /must not be submitted again/);
});
test('backdated receipts pass; a future date and a half-filled invoice pair fail with separate codes', () => {
  assert.equal(validateReceipt({ ...raw, wms_id: 'FI-1310-261117-001', incoming_date: '2026-11-17' }, 1310, '2026-12-12').incoming_date, '2026-11-17');
  assert.throws(() => validateReceipt(raw, 1310, '2026-12-01'), (e: unknown) => e instanceof ReceiptError && e.code === 'INVALID_DATES' && e.status === 400);
  for (const [patch, field] of [[{ invoice_date: '2026-11-17' }, 'invoice_number'], [{ invoice_number: 'INV-1' }, 'invoice_date']] as const) {
    assert.throws(() => validateReceipt({ ...raw, ...patch }, 1310, '2026-12-12'), (e: unknown) => {
      assert.ok(e instanceof ReceiptError); assert.equal(e.code, 'INVALID_INVOICE_PAIR'); assert.equal(e.status, 400); assert.deepEqual(e.context, { field });
      assert.equal(errorMessage('save', e.code, undefined, e.context), `Save: Fill in both invoice number and invoice date, or leave both blank. (${field.replace('_', ' ')})`); return true;
    });
  }
  assert.doesNotMatch(errorMessage('save', 'INVALID_DATES'), /invoice/i);
  assert.equal(validateReceipt({ ...raw, invoice_number: 'INV-1', invoice_date: '2026-11-17' }, 1310, '2026-12-12').invoice_number, 'INV-1');
});
test('unknown exceptions produce a correlated safe response and sanitized log', async () => {
  const old = console.error; const logs: unknown[][] = []; console.error = (...args) => { logs.push(args); };
  try {
    const response = errorResponse(Object.assign(Error('secret SQL credential payload'), { code: 'P2010', meta: { query: 'secret SQL' } }), 'import/confirm');
    assert.equal(response.status, 500); const body = await response.json();
    assert.equal(body.code, 'REVIEW_REQUIRED'); assert.match(body.diagnostic, /^[a-f0-9-]{36}$/);
    assert.equal((logs[0][1] as any).diagnostic, body.diagnostic);
    assert.equal((logs[0][1] as any).technicalCode, 'P2010');
    assert.doesNotMatch(JSON.stringify([body, logs]), /secret|credential|payload/);
    assert.match(errorMessage('confirm', body.code, body.diagnostic), /Import confirmation.*Diagnostic reference/);
    assert.doesNotMatch(errorMessage('save', '<script>secret</script>'), /secret|script/);
  } finally { console.error = old; }
});
async function workbook(patch: (sheet: ExcelJS.Worksheet) => void) {
  const book = new ExcelJS.Workbook(); await book.xlsx.load(await workbookTemplate()); patch(book.worksheets[0]); return Buffer.from(await book.xlsx.writeBuffer());
}
function db() {
  let queries = 0;
  const tx: any = { companies: { findMany: async () => [{ code: 1310 }, { code: 1370 }] }, item_types: { findMany: async () => [{ item_type_code: 'HIBE-M' }] }, insw_uom_mapping: { findMany: async () => [] }, $queryRaw: async () => [] };
  return { tx, db: { $queryRaw: async () => { queries++; return [{ prefix: 'FI-1310-261202-', maximum: '0' }]; }, $transaction: async (fn: any) => { queries++; return fn(tx); } } as never, queries: () => queries };
}
test('preview validation preserves exact row/group/item and batch master cause', async () => {
  const h = db();
  const invalid = await previewWorkbook(h.db, actor, await workbook(sheet => { sheet.getCell('P2').value = '1e2'; }));
  assert.deepEqual(invalid.errors[0], { row: 2, group: 'receipt-1', code: 'INVALID_DECIMAL', context: { item: 1, field: 'qty', column: 'P', value: '1e2' } });
  const master = await previewWorkbook(h.db, actor, Buffer.from(await workbookTemplate()));
  assert.deepEqual(master.errors[0], { row: 2, group: 'receipt-1', code: 'INACTIVE_TYPE_OR_UOM', context: { receipt: 1, item: 1, field: 'uom', column: 'O', value: 'PCS' } });
  assert.equal(h.queries(), 3); // one reference batch per preview, one master batch for valid input
});
test('invalid date remains attached to its group and never reaches SQL', async () => {
  const h = db();
  await assert.rejects(previewWorkbook(h.db, actor, await workbook(sheet => { sheet.getCell('B2').value = '2026-02-30'; })), (error: unknown) => {
    assert.ok(error instanceof ReceiptError); assert.equal(error.code, 'INVALID_DATES'); assert.equal(error.status, 400);
    assert.equal(error.context?.row, 2); assert.equal(error.context?.group, 'receipt-1');
    assert.match(errorMessage('preview', error.code, undefined, error.context), /Row 2.*Group receipt-1/); return true;
  });
  assert.equal(h.queries(), 0);
});
test('unexpected preview master errors escape to the correlated HTTP wrapper', async () => {
  const h = db(); h.tx.companies.findMany = async () => { throw Error('private backend failure'); };
  await assert.rejects(previewWorkbook(h.db, actor, Buffer.from(await workbookTemplate())), /private backend failure/);
});
test('delivery review code is an outcome; partial or failed stock is never success', async () => {
  const result = await readResult(Response.json({ state: 'UNKNOWN', code: 'OUTCOME_REVIEW_REQUIRED' }), 'send');
  const outcome = commandOutcome('send', result); assert.equal(outcome.success, false); assert.match(outcome.message, /do not resend/);
  for (const state of ['PENDING', 'FAILED', 'unexpected']) assert.equal(commandOutcome('stock-retry', { state }).success, false);
  assert.equal(commandOutcome('stock-retry', { state: 'COMPLETE' }).success, true);
  assert.equal(commandOutcome('submit', {}).success, false);
});
test('network, malformed success, and HTTP 500 remain ambiguous; known 409 is a rejection', async () => {
  for (const response of [new Response('not json', { status: 200 }), Response.json({}, { status: 200 }), Response.json({ code: 'REVIEW_REQUIRED' }, { status: 500 })]) {
    const error = await readResult(response, 'confirm').catch(e => e); assert.equal(uncertainRequest(error), true); assert.match(requestMessage(error, 'confirm'), /Refresh saved receipt status/);
  }
  assert.equal(uncertainRequest(Error('network secret')), true);
  assert.doesNotMatch(requestMessage(Error('network secret'), 'save'), /network secret/);
  const rejected = await readResult(Response.json({ code: 'SUBMIT_NOT_ALLOWED' }, { status: 409 }), 'submit').catch(e => e);
  assert.equal(uncertainRequest(rejected), false);
});
// Exercise the real component handlers with lightweight React/MUI doubles; no app or browser.
test('Confirm handler sends once, refreshes after ambiguous response, and disables another Submit', async () => {
  const Module = require('node:module'); const mod = new Module(process.cwd() + '/app/components/customs/capital-goods-incoming/ReceiptStatus.tsx');
  const slots: any[] = []; let cursor = 0;
  const react = { useState: (initial: any) => { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], (next: any) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; }, useRef: (initial: any) => { const index = cursor++; return slots[index] ??= { current: initial }; }, useEffect: () => {} };
  mod.require = (name: string) => name === 'react' ? react : ['@mui/material','@mui/icons-material'].includes(name) ? new Proxy({}, { get: (_, key) => key }) : name.includes('ToastProvider') ? { useToast: () => ({ success() {}, error() {} }) } : name === './ReceiptDialog' ? { ReceiptDialog: 'ReceiptDialog', ReceiptDetails: 'ReceiptDetails' } : name.includes('error-messages') ? require('../lib/capital-goods-incoming/error-messages') : require(name);
  mod._compile(ts.transpileModule(readFileSync(mod.id, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText, mod.id);
  let refreshes = 0; const value = { id: 1, date: '2026-12-02', reference: raw.wms_id, version: 1, stock: 'PENDING', locked: false, send: 'NONE', actions: { submit: true }, receipt: raw };
  const render = () => { cursor = 0; return mod.exports.ReceiptStatus({ value, invalidate: () => true, refresh: async () => { refreshes++; return value; }, onSuccess: () => { throw Error('Status actions must not reload list'); } }); };
  const buttons = (node: any): any[] => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(buttons) : [...(node.type === 'Button' ? [node] : []), ...buttons(node.props?.children)];
  buttons(render()).find(b => b.props.children === 'Submit').props.onClick();
  const confirm = buttons(render()).find(b => Array.isArray(b.props.children) && b.props.children[0] === 'Confirm ');
  const oldFetch = global.fetch; let calls = 0; let resolve!: (response: Response) => void;
  global.fetch = (() => { calls++; return new Promise<Response>(r => { resolve = r; }); }) as typeof fetch;
  try {
    const first = confirm.props.onClick(); await confirm.props.onClick(); assert.equal(calls, 1);
    resolve(Response.json({ code: 'REVIEW_REQUIRED' }, { status: 500 })); await first;
    assert.equal(refreshes, 1);
    const submit = buttons(render()).find(b => b.props.children === 'Submit'); assert.equal(submit.props.disabled, true);
    assert.equal(calls, 1);
  } finally { global.fetch = oldFetch; }
});
test('Import Confirm preserves the workbook and preview after an uncertain response and cannot post twice', async () => {
  const Module = require('node:module'); const mod = new Module(process.cwd() + '/app/components/customs/capital-goods-incoming/ImportDialog.tsx');
  const slots: any[] = []; let cursor = 0;
  const react = { useState: (initial: any) => { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], (next: any) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; }, useRef: (initial: any) => { const index = cursor++; return slots[index] ??= { current: initial }; } };
  mod.require = (name: string) => name === 'react' ? react : ['@mui/material','@mui/icons-material'].includes(name) ? new Proxy({}, { get: (_, key) => key }) : name.includes('ToastProvider') ? { useToast: () => ({ success() {}, error() {} }) } : name === './ReceiptDialog' ? { ReceiptDetails: 'ReceiptDetails' } : name.includes('error-messages') ? require('../lib/capital-goods-incoming/error-messages') : require(name);
  mod._compile(ts.transpileModule(readFileSync(mod.id, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText, mod.id);
  let refreshes = 0; let closed = 0;
  const render = () => { cursor = 0; return mod.exports.ImportDialog({ open: true, onSuccess: () => { refreshes++; }, onClose: () => { closed++; } }); };
  const nodes = (node: any): any[] => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  const file = new File(['offline workbook bytes'], 'Import_1310.xlsx');
  nodes(render()).find(n => n.props?.type === 'file').props.onChange({ target: { files: [file] } });
  const preview = { workbookHash: 'hash', errors: [], receipts: [{ group: 'one', reference: raw.wms_id, rows: [2], receipt: raw }] };
  const oldFetch = global.fetch; let calls = 0; let resolve!: (response: Response) => void;
  global.fetch = (() => { calls++; return calls === 1 ? Promise.resolve(Response.json(preview)) : new Promise<Response>(r => { resolve = r; }); }) as typeof fetch;
  try {
    await nodes(render()).find(n => n.type === 'Button' && n.props.children === 'Preview').props.onClick();
    const confirm = nodes(render()).find(n => n.type === 'Button' && n.props.children === 'Confirm exact receipts');
    const first = confirm.props.onClick(); await confirm.props.onClick(); assert.equal(calls, 2);
    resolve(Response.json({ code: 'REVIEW_REQUIRED' }, { status: 500 })); await first;
    const tree = nodes(render()); const disabledConfirm = tree.find(n => n.type === 'Button' && n.props.children === 'Confirm exact receipts');
    assert.equal(disabledConfirm.props.disabled, true); await disabledConfirm.props.onClick(); assert.equal(calls, 2);
    assert.equal(slots[0], file); assert.equal(slots[1].workbookHash, 'hash');
    assert.equal(refreshes, 1); assert.equal(closed, 0);
  } finally { global.fetch = oldFetch; }
});
test('Preview fallback describes a read-only operation and keeps Confirm ambiguity guidance separate', () => {
  const message = errorMessage('preview', 'REVIEW_REQUIRED', '17c94605-b323-4b43-8958-d5ecfa3d1250');
  assert.match(message, /Preview does not save receipts/); assert.match(message, /Try Preview again/);
  assert.doesNotMatch(message, /Refresh saved receipt status|persisted outcome/);
  assert.match(errorMessage('confirm', 'REVIEW_REQUIRED'), /Refresh saved receipt status/);
});
test('workbook validation reports row, column, group, bounded invalid value and a specific reason', async () => {
  const h = db();
  const result = await previewWorkbook(h.db, actor, await workbook(sheet => { sheet.getCell('K2').value = 'INVALID-TYPE'; }));
  const issue = result.errors[0];
  assert.equal(issue.code, 'INVALID_RECEIPT'); assert.equal(issue.row, 2); assert.equal(issue.group, 'receipt-1');
  assert.deepEqual(issue.context, { item: 1, field: 'item_type', column: 'K', value: 'INVALID-TYPE' });
  const message = errorMessage('preview', issue.code, undefined, { ...issue.context, row: issue.row, group: issue.group });
  for (const expected of ['Row 2','Column K','Group receipt-1','INVALID-TYPE','HIBE-M, HIBE-E or HIBE-T']) assert.ok(message.includes(expected));
  const numeric = await previewWorkbook(h.db, actor, await workbook(sheet => { sheet.getCell('C2').value = 1310; }));
  assert.equal(numeric.errors[0].code, 'TEXT_CELLS_REQUIRED'); assert.equal(numeric.errors[0].context?.column, 'C'); assert.equal(numeric.errors[0].context?.value, '1310');
  const header = await previewWorkbook(h.db, actor, await workbook(sheet => {
    sheet.addRow(sheet.getRow(2).values as ExcelJS.CellValue[]); sheet.getCell('C3').value = '1310';
  }));
  assert.equal(header.errors[0].code, 'GROUP_HEADER_MISMATCH'); assert.equal(header.errors[0].row, 3);
  assert.equal(header.errors[0].group, 'receipt-1'); assert.equal(header.errors[0].context?.column, 'C'); assert.equal(header.errors[0].context?.value, '1310');
});

test('malformed manual Save references remain uncertain and cannot be reported as persisted success', async () => {
  for (const receipt of [{}, { company: 1310, id: 1, date: '2026-12-02', reference: '' }]) {
    const error = await readResult(Response.json({ success: true, receipts: [receipt] }), 'save').catch(e => e);
    assert.equal(uncertainRequest(error), true);
  }
});
