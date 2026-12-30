import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { readResult } from '../lib/capital-goods-incoming/error-messages';

// Execute actual handlers/hooks with React/MUI doubles, without a browser or server.
function component(file = 'ReceiptStatus', path = `app/components/customs/capital-goods-incoming/${file}.tsx`, stubs: Record<string, any> = {}) {
  const Module = require('node:module');
  const mod = new Module(`${process.cwd()}/${path}`);
  const slots: any[] = []; let cursor = 0; let effects: (() => void)[] = []; const cleanup: (() => void)[] = [];
  const react = {
    Fragment: Symbol.for('react.fragment'),
    useMemo(fn: () => unknown) { return fn(); },
    useCallback(fn: () => unknown) { return fn; },
    useState(initial: any) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial; return [slots[index], (next: any) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
    useRef(initial: any) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(fn: any, deps: any[]) { const index = cursor++; const previous = slots[index]; if (!previous || deps.some((v, n) => previous[n] !== v)) { slots[index] = deps; effects.push(() => { cleanup[index]?.(); cleanup[index] = fn(); }); } },
  };
  const messages: string[] = [];
  mod.require = (name: string) => name in stubs ? stubs[name] : name === 'react' ? react
    : ['@mui/material', '@mui/icons-material'].includes(name) ? new Proxy({}, { get: (_, key) => key })
    : name === '@mui/material/styles' ? { alpha: () => '' }
    : name.includes('ToastProvider') ? { useToast: () => ({ success: (s: string) => messages.push(s), error: (s: string) => messages.push(s), warning: (s: string) => messages.push(s) }) }
    : name === './ReceiptDialog' ? { ReceiptDialog: 'ReceiptDialog', ReceiptDetails: 'ReceiptDetails' }
    : name.includes('error-messages') ? require('../lib/capital-goods-incoming/error-messages')
    : name.includes('customs-document-types') ? { INCOMING_CUSTOMS_TYPES: [] } : require(name);
  mod._compile(ts.transpileModule(readFileSync(mod.id, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText, mod.id);
  return { exports: mod.exports, messages, render(fn: () => any) { cursor = 0; const result = fn(); const pending = effects; effects = []; pending.forEach(f => f()); return result; }, unmount() { cleanup.forEach(f => f?.()); } };
}
const nodes = (node: any): any[] => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const button = (tree: any, label: string) => nodes(tree).find(n => n.type === 'Button' && [n.props.children].flat().join('') === label);
const deferred = () => { let resolve!: (r: Response) => void; const promise = new Promise<Response>(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise<void>(r => setImmediate(r));
// Fill the manual receipt form the way a user would; the dialog blocks Save while required fields are blank.
const filled: [string, string][] = [['Owner company code', '1310'], ['Evidence number', 'EV'], ['Supplier', 'Supplier'], ['Item Code', 'CODE'], ['Item Name', 'Machine'], ['UOM', 'PCS'], ['Qty', '1'], ['Amount', '0']];
const textField = (tree: any, label: string) => nodes(tree).find(n => n.type === 'TextField' && n.props.label === label);
const fillRequired = (tree: any) => { for (const [label, v] of filled) textField(tree, label).props.onChange({ target: { value: v } }); };
const value = { company: 1310, id: 1, date: '2026-12-02', reference: 'FI-1310-261202-001', version: 1, stock: 'PENDING', locked: false, send: 'NONE', actions: { edit: false, stockRetry: true, submit: true, send: false }, receipt: {} };
const row = { id: 'IN-1-item', transactionType: 'IN', docDate: value.date, wmsId: value.reference };
// A complete saved non-facility receipt, as the status API returns it for Edit.
const savedReceipt = { wms_id: value.reference, incoming_date: value.date, owner: 1310, customs_document_type: null, ppkek_number: 'N', customs_registration_date: null, incoming_evidence_number: 'EV', invoice_number: null, invoice_date: null, shipper_name: 'Supplier',
  items: [{ id: 1, item_type: 'HIBE-M', item_code: 'CODE', item_name: 'Machine', hs_code: null, uom: 'PCS', qty: '1', currency: 'IDR', amount: '0' }], is_non_facility: true };
const status = (v: any = value) => Response.json({ feature: { create: true }, receipts: [{ ...v, owned: true }] });

test('modal opens without a request; pending is immediate, duplicates blocked, successful stock refresh is exact and avoids list reload', async () => {
  const h = component(); const command = deferred(); const calls: { url: string; body: any }[] = []; let current = value; let stale = false;
  const render = () => h.render(() => h.exports.ReceiptStatus({ value: current, stale, invalidate: () => { if (stale) return false; stale = true; return true; }, refresh: async (v: any) => {
    const r = await fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', body: JSON.stringify({ tuples: [{ id: v.id, incoming_date: v.date, reference: v.reference }] }) });
    current = (await readResult(r, 'status')).receipts[0]; stale = false; return current;
  }, onSuccess: () => { throw Error('ordinary actions must not reload list'); } }));
  const old = global.fetch;
  global.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return calls.length === 1 ? command.promise : status({ ...value, stock: 'COMPLETE', actions: { ...value.actions, stockRetry: false } }); }) as typeof fetch;
  try {
    assert.equal(nodes(render()).find(n => n.type === 'Stack').props.sx['& .MuiIconButton-root'].height, 36);
    assert.equal(nodes(render()).find(n => n.type === 'Stack').props.spacing, 1);
    button(render(), 'View').props.onClick();
    assert.equal(nodes(render()).find(n => n.type === 'Dialog').props.open, true); assert.equal(calls.length, 0);
    const action = button(render(), 'Retry Stock'); const run = action.props.onClick(); await action.props.onClick();
    assert.equal(calls.length, 1); assert.equal(button(render(), 'Retry Stock').props.disabled, true);
    assert.ok(nodes(render()).some(n => n.type === 'Alert' && n.props.children === 'Processing…'));
    command.resolve(Response.json({ state: 'COMPLETE', remaining: 0 })); await run;
    assert.equal(calls.length, 2); assert.deepEqual(calls[1].body.tuples, [{ id: 1, incoming_date: value.date, reference: value.reference }]);
    assert.equal(current.stock, 'COMPLETE'); assert.equal(button(render(), 'Retry Stock'), undefined);
    assert.ok(h.messages.includes('Stock: COMPLETE'));
  } finally { global.fetch = old; }
});

test('failed authoritative refresh keeps stale status disabled and exposes the error', async () => {
  const h = component(); let refreshes = 0;
  const render = () => h.render(() => h.exports.ReceiptStatus({ value, stale: false, invalidate: () => true, refresh: async () => { refreshes++; throw Error('unknown'); }, onSuccess() { throw Error('list reload'); } }));
  const old = global.fetch; global.fetch = (async () => Response.json({ state: 'COMPLETE' })) as typeof fetch;
  try { await button(render(), 'Retry Stock').props.onClick(); assert.equal(refreshes, 1); assert.equal(button(render(), 'Retry Stock').props.disabled, true); assert.ok(h.messages.some(m => m.includes('Receipt status refresh could not be confirmed'))); }
  finally { global.fetch = old; }
});

test('batch cache rejects late company/list results, deduplicates rows, and accepts only exact nonolder targeted status', async () => {
  const h = component(); let rows: any[] = [row, row]; let company = '1310'; const requests: any[] = [];
  const render = () => h.render(() => h.exports.useReceiptStatuses(rows, company));
  const old = global.fetch; global.fetch = ((url: any, init: any) => { const d = deferred(); requests.push({ ...d, body: JSON.parse(init.body), signal: init.signal }); return d.promise; }) as typeof fetch;
  try {
    assert.equal(render().loaded, false); assert.equal(requests[0].body.tuples.length, 1); requests[0].resolve(status()); await tick();
    let hook = render(); assert.equal(hook.loaded, true); assert.equal(hook.receipts.size, 1); assert.equal(hook.invalidate(value), true); assert.equal(hook.invalidate(value), false);
    const refreshing = hook.refresh(value); assert.equal(requests[1].body.tuples.length, 1); assert.ok(requests[1].signal);
    requests[1].resolve(status({ ...value, version: 0 })); await assert.rejects(refreshing); hook = render(); assert.equal(hook.stale.size, 1);
    assert.equal(hook.invalidate(value), true); const retry = hook.refresh(value); requests[2].resolve(status({ ...value, stock: 'COMPLETE' })); await retry;
    hook = render(); assert.equal(hook.stale.size, 0); assert.equal(hook.receipts.values().next().value.stock, 'COMPLETE');
    assert.equal(hook.invalidate(value), true); const late = hook.refresh(value);
    rows = [{ ...row, wmsId: 'different' }]; render(); assert.equal(render().receipts.size, 0);
    requests[3].resolve(status()); await assert.rejects(late);
    company = '1370'; render(); requests[4].resolve(status()); await tick(); assert.equal(render().receipts.size, 0);
    requests[5].resolve(Response.json({ feature: { create: false }, receipts: [] })); await tick(); assert.equal(render().create, false);
  } finally { global.fetch = old; h.unmount(); }
});

test('OUT and external IN rows have no local mutation status', () => {
  const h = component(); assert.equal(h.exports.receiptTuple({ ...row, transactionType: 'OUT' }), null);
  assert.equal(h.exports.receiptTuple({ ...row, wmsId: undefined }), null);
  assert.equal(h.render(() => h.exports.ReceiptStatus({ value: undefined })), null);
});

test('manual Save omits an unpreviewed FI, reports persisted FI, invalidates preview on date change and preserves Edit reference', async () => {
  const h = component('ReceiptDialog'); let receipt: any; let closed = 0; const calls: any[] = [];
  const render = () => h.render(() => h.exports.ReceiptDialog({ open: true, receipt, onClose() { closed++; }, onSuccess() {} }));
  const old = global.fetch; global.fetch = (async (url: any, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return String(url).includes('preview-reference') ? Response.json({ references: [value.reference] }) : String(url).endsWith('/1') ? Response.json({ version: 2, changed: true }) : Response.json({ success: true, receipts: [{ ...value, reference: 'FI-1310-261202-009', stock: { state: 'COMPLETE', remaining: 0 } }] }); }) as typeof fetch;
  try {
    render(); fillRequired(render()); let tree = render(); assert.equal(button(tree, 'Save receipt').props.disabled, false);
    await button(tree, 'Save receipt').props.onClick(); assert.equal('wms_id' in calls[0].body, false); assert.equal(closed, 1);
    assert.equal(h.messages[0], 'FI-1310-261202-009: saved. Stock processing complete.');
    await button(render(), 'Preview reference').props.onClick(); await button(render(), 'Save receipt').props.onClick(); assert.equal(calls[2].body.wms_id, value.reference);
    nodes(render()).find(n => n.type === 'TextField' && n.props.label === 'Incoming date (YYYY-MM-DD)').props.onChange({ target: { value: '2026-12-01' } });
    await button(render(), 'Save receipt').props.onClick(); assert.equal('wms_id' in calls[3].body, false); assert.equal(calls[3].body.incoming_date, '2026-12-01');
    receipt = { ...value, receipt: savedReceipt };
    // Remount Edit as the page does; reference is required and remains explicit.
    const edit = component('ReceiptDialog'); const editRender = () => edit.render(() => edit.exports.ReceiptDialog({ open: true, receipt, onClose() {}, onSuccess() {} }));
    editRender(); await button(editRender(), 'Save receipt').props.onClick(); assert.equal(calls[4].body.receipt.wms_id, value.reference); assert.equal(calls[4].body.reference, value.reference);
  } finally { global.fetch = old; }
});

test('manual Save marks required fields, blocks blank or half-filled input locally, and allows backdated receipts', async () => {
  const h = component('ReceiptDialog'); const calls: any[] = [];
  const render = () => h.render(() => h.exports.ReceiptDialog({ open: true, onClose() {}, onSuccess() {} }));
  const old = global.fetch; global.fetch = (async (_url: any, init: any) => { calls.push(JSON.parse(init.body)); return Response.json({ success: true, receipts: [{ ...value, stock: { state: 'COMPLETE', remaining: 0 } }] }); }) as typeof fetch;
  try {
    render(); let tree = render();
    for (const label of ['Incoming date (YYYY-MM-DD)', 'Owner company code', 'Evidence number', 'Supplier', 'PPKEK / N', 'Item Code', 'Qty', 'Amount']) assert.equal(textField(tree, label).props.required, true, label);
    for (const label of ['Invoice number', 'Invoice date (YYYY-MM-DD)', 'HS Code']) assert.equal(textField(tree, label).props.required, false, label);
    assert.equal(textField(tree, 'Owner company code').props.error, false); // no red before the first Save attempt
    await button(tree, 'Save receipt').props.onClick(); assert.equal(calls.length, 0);
    tree = render(); assert.equal(textField(tree, 'Owner company code').props.error, true); assert.equal(textField(tree, 'Amount').props.error, true);
    assert.equal(textField(tree, 'Incoming date (YYYY-MM-DD)').props.error, false); assert.match(h.messages[0], /complete 8 fields marked in red\. Nothing was saved/);
    fillRequired(tree); textField(tree, 'Invoice date (YYYY-MM-DD)').props.onChange({ target: { value: '2026-11-17' } });
    textField(tree, 'Incoming date (YYYY-MM-DD)').props.onChange({ target: { value: '2026-11-17' } });
    tree = render(); assert.equal(textField(tree, 'Invoice number').props.error, true); assert.match(textField(tree, 'Invoice number').props.helperText, /invoice number too/);
    await button(tree, 'Save receipt').props.onClick(); assert.equal(calls.length, 0);
    textField(tree, 'Invoice number').props.onChange({ target: { value: 'INV-1' } });
    await button(render(), 'Save receipt').props.onClick(); assert.equal(calls.length, 1);
    assert.equal(calls[0].incoming_date, '2026-11-17'); assert.equal(calls[0].invoice_number, 'INV-1'); assert.equal(calls[0].invoice_date, '2026-11-17');
  } finally { global.fetch = old; }
});

test('ambiguous manual Save blocks a second submission without automatic retry', async () => {
  const h = component('ReceiptDialog'); let calls = 0; const d = deferred();
  const render = () => h.render(() => h.exports.ReceiptDialog({ open: true, onClose() {}, onSuccess() {} }));
  const old = global.fetch; global.fetch = (() => { calls++; return d.promise; }) as typeof fetch;
  try {
    render(); fillRequired(render()); const save = button(render(), 'Save receipt'); const pending = save.props.onClick(); await save.props.onClick(); assert.equal(calls, 1);
    assert.equal(button(render(), 'Saving…').props.disabled, true);
    d.resolve(Response.json({ code: 'REVIEW_REQUIRED' }, { status: 500 })); await pending;
    assert.equal(button(render(), 'Save receipt').props.disabled, true); await button(render(), 'Save receipt').props.onClick(); assert.equal(calls, 1);
  } finally { global.fetch = old; }
});

test('targeted status rejects each mismatched source tuple without enabling mutations', async () => {
  for (const patch of [{ company: 1370 }, { id: 2 }, { date: '2026-12-01' }, { reference: 'FI-1310-261202-002' }]) {
    const h = component(); const requests: ReturnType<typeof deferred>[] = []; const rows = [row];
    const render = () => h.render(() => h.exports.useReceiptStatuses(rows, '1310'));
    const old = global.fetch; global.fetch = (() => { const d = deferred(); requests.push(d); return d.promise; }) as typeof fetch;
    try {
      render(); requests[0].resolve(status()); await tick(); let hook = render();
      hook.invalidate(value); const pending = hook.refresh(value); requests[1].resolve(status({ ...value, ...patch }));
      await assert.rejects(pending); hook = render(); assert.equal(hook.stale.size, 1); assert.equal(hook.receipts.values().next().value.reference, value.reference);
    } finally { global.fetch = old; h.unmount(); }
  }
});

test('toolbar order and visual props match the actual Scrap source while retaining CG handlers and gates', () => {
  const toolbar = (file: string) => {
    const source = readFileSync(file, 'utf8'); const start = source.indexOf('<Stack direction="row" spacing={2}>');
    return [...source.slice(start, source.indexOf('</Stack>', start)).matchAll(/<Button\s([\s\S]*?)>([A-Za-z\s]+)<\/Button>/g)].map(m => ({
      label: m[2].trim(), variant: /variant="([^"]+)"/.exec(m[1])?.[1], color: /color="([^"]+)"/.exec(m[1])?.[1], icon: /startIcon=\{<([^ ]+)/.exec(m[1])?.[1], source: m[1],
    }));
  };
  const scrap = toolbar('app/(authenticated)/customs/scrap-transactions/page.tsx'); const cg = toolbar('app/(authenticated)/customs/capital-goods-transactions/page.tsx');
  assert.deepEqual(cg.map(b => b.label), ['Add IN', 'Add OUT', 'Import IN', 'Import OUT']);
  assert.equal(scrap.length, 4);
  cg.forEach((b, n) => { assert.deepEqual([b.variant, b.color, b.icon], [scrap[n].variant, scrap[n].color, scrap[n].icon]); assert.match(b.source, /disabled=\{loading/); });
  assert.match(cg[0].source, /!incomingStatus.create/); assert.match(cg[2].source, /!incomingStatus.create/);
  assert.match(cg[1].source, /onClick=\{handleAddOut\}/); assert.match(cg[3].source, /onClick=\{handleImportExcel\}/);
});

test('receipt modal shows Failed separately from UNKNOWN delivery and keeps Send disabled', () => {
  const h = component();
  const tree = h.render(() => h.exports.ReceiptStatus({ value: { ...value, send: 'UNKNOWN', observedHttp: 400, locked: true,
    reason: 'DELIVERY_REVIEW_REQUIRED', stock: 'COMPLETE', actions: { edit: false, stockRetry: false, submit: false, send: false } },
    invalidate: () => true, refresh: async () => value, onSuccess() {} }));
  const text = JSON.stringify(nodes(tree).filter(n => n.type === 'Typography').map(n => n.props.children));
  assert.match(text, /Failed/); assert.match(text, /UNKNOWN/);
  assert.equal(button(tree, 'Send INSW'), undefined);
  assert.match(nodes(tree).find(n => n.type === 'Tooltip').props.title, /INSW Failed · Delivery UNKNOWN/);
});

test('receipt without observed HTTP evidence does not imply a confirmed request failure', () => {
  const h = component();
  for (const send of ['UNKNOWN', 'PREP_FAILED', 'ARMED']) {
    const tree = h.render(() => h.exports.ReceiptStatus({ value: { ...value, send, locked: true,
      reason: 'DELIVERY_REVIEW_REQUIRED', actions: { edit: false, stockRetry: false, submit: false, send: false } },
      invalidate: () => true, refresh: async () => value, onSuccess() {} }));
    assert.doesNotMatch(nodes(tree).find(n => n.type === 'Tooltip').props.title, /INSW Failed/);
    assert.equal(button(tree, 'Send INSW'), undefined);
  }
});

test('committed Save with failed stock reports recovery and never sends another request', async () => {
  const h = component('ReceiptDialog');
  let calls = 0;
  let refreshed = 0;
  const old = global.fetch;
  global.fetch = (async () => {
    calls++;
    return Response.json({ success: true, receipts: [{ ...value, stock: { state: 'FAILED', remaining: 1 } }] });
  }) as typeof fetch;
  try {
    const render = () => h.render(() => h.exports.ReceiptDialog({
      open: true, onClose() {}, onSuccess() { refreshed++; },
    }));
    render(); fillRequired(render());
    await button(render(), 'Save receipt').props.onClick();
    assert.equal(calls, 1);
    assert.equal(refreshed, 1);
    assert.match(h.messages[0], /saved\..*Stock processing failed.*Retry Stock/);
  } finally { global.fetch = old; }
});

test('Capital Goods grid routes exact owned receipts to dedicated actions and preserves OUT controls', async () => {
  const receiptComponent = component();
  const sez = { ...value, company: 1370, stock: 'COMPLETE', actions: { edit: true, send: true, submit: false, stockRetry: false } };
  const bz = { ...value, actions: { ...value.actions, edit: true, stockRetry: false }, stock: 'COMPLETE' };
  const locked = { ...value, locked: true, actions: { edit: false, send: false, submit: false, stockRetry: false } };
  let company = '1370';
  let receipt = sez;
  let invalidated = false;
  const requests: any[] = [];
  const refreshes: any[] = [];
  const local = receiptComponent.exports;
  const grid = component('CapitalGoodsTransactions', 'app/(authenticated)/customs/capital-goods-transactions/page.tsx', {
    '@/app/components/customs/capital-goods-outgoing/OutgoingStatus': { outgoingTuple: () => null, useOutgoingStatuses: () => ({ receipts: new Map(), stale: new Set(), loaded: true, create: true }) },
    'next-auth/react': { useSession: () => ({ data: { user: { companyCode: company, role: 'ADMIN' } } }) },
    '@mui/x-data-grid': { DataGrid: 'DataGrid' },
    '@/app/components/customs/capital-goods-incoming/ReceiptDialog': { ReceiptDialog: 'ReceiptDialog' },
    '@/app/components/customs/capital-goods-incoming/ImportDialog': { ImportDialog: 'ImportDialog' },
    '@/app/components/customs/capital-goods-incoming/ReceiptStatus': {
      ...local, ReceiptStatus: 'ReceiptStatus',
      useReceiptStatuses: () => ({
        receipts: new Map([[ `${receipt.id}/${receipt.date}/${receipt.reference}`, receipt ]]), stale: new Set(),
        invalidate: () => { if (invalidated) return false; invalidated = true; return true; },
        refresh: async (v: any) => { refreshes.push(v); return v; },
      }),
    },
    ...Object.fromEntries(['ReportLayout', 'DateRangeFilter', 'ExportButtons', 'AddOutCapitalGoodsDialog',
      'ImportCeisaExcelDialog', 'EditCapitalGoodsTransactionDialog'].map(name => [`@/app/components/customs/${name}`, { [name]: name }])),
    '@/lib/customs/reporting-uom-columns': {}, '@/lib/exportUtils': {},
    '@/lib/utils/format': { formatQty: String, formatAmount: String },
  });
  const old = global.fetch;
  global.fetch = (async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/customs/capital-goods-transactions?')) return Response.json({ data: [] });
    requests.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json(url.endsWith('/send') ? { state: 'SUCCESS' } : { locked: true });
  }) as typeof fetch;
  try {
    const action = (r: unknown) => nodes(grid.render(() => grid.exports.default())).find(n => n.type === 'DataGrid')
      .props.columns.find((column: any) => column.field === 'actions').renderCell({ row: r });
    const cell = () => nodes(action(row)).find(n => n.type === 'ReceiptStatus');
    const buttons = (tree: any) => nodes(tree).filter(n => n.type === 'IconButton').map(n => n.props['aria-label']);
    assert.equal(cell().props.value, sez);
    assert.equal(nodes(action({ ...row, wmsId: 'ordinary' })).some(n => n.type === 'ReceiptStatus'), false);
    const legacyOutActions = nodes(action({ ...row, transactionType: 'OUT' }));
    assert.equal(legacyOutActions.filter(n => n.type === 'IconButton').length, 1);
    assert.ok(legacyOutActions.some(n => n.type === 'Tooltip' && n.props.title === 'Edit'));
    assert.ok(!legacyOutActions.some(n => n.type === 'Tooltip' && n.props.title === 'Delete'));
    const render = () => receiptComponent.render(() => local.ReceiptStatus(cell().props));
    assert.deepEqual(buttons(render()), ['Edit']);
    button(render(), 'View').props.onClick();
    assert.equal(nodes(render()).find(n => n.type === 'Dialog').props.open, true);
    assert.equal(button(render(), 'Confirm send'), undefined);
    nodes(render()).find(n => n.type === 'IconButton').props.onClick();
    assert.equal(nodes(render()).find(n => n.type === 'ReceiptDialog').props.receipt, sez);
    for (const [v, label, command] of [[sez, 'Send INSW', 'send'], [bz, 'Submit', 'submit']] as const) {
      const h = component(); receipt = v; company = String(v.company); invalidated = false;
      const render = () => h.render(() => h.exports.ReceiptStatus(cell().props));
      const before = requests.length;
      button(render(), label).props.onClick();
      assert.equal(requests.length, before);
      const confirm = button(render(), `Confirm ${command}`);
      const pending = confirm.props.onClick();
      await confirm.props.onClick();
      await pending;
      assert.equal(requests.length, before + 1);
      assert.deepEqual(requests.at(-1), { url: `/api/customs/capital-goods-incoming/1/${command}`,
        body: { incoming_date: v.date, reference: v.reference, version: v.version } });
      assert.equal(refreshes.at(-1), v);
    }
    receipt = locked;
    const lockedStatus = component();
    const tree = lockedStatus.render(() => lockedStatus.exports.ReceiptStatus(cell().props));
    assert.ok(button(tree, 'View'));
    assert.deepEqual(buttons(tree), []);
    assert.equal(button(tree, 'Submit'), undefined);
    company = '1380';
    assert.equal(cell(), undefined);
  } finally { global.fetch = old; }
});

for (const outcome of ['complete', 'uncertain', 'no progress', 'no change'] as const) {
  test(`Edit stock workflow handles ${outcome}`, async () => {
    const h = component('ReceiptDialog');
    const receipt = { ...value, version: 4, receipt: savedReceipt };
    const requests: any[] = [];
    let refreshed = 0;
    let closed = 0;
    const old = global.fetch;
    global.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
      if (requests.length === 1) return Response.json(outcome === 'no change'
        ? { version: 4, changed: false, stock: { state: 'COMPLETE', remaining: 0 } }
        : { version: 5, changed: true, stock: { state: 'PENDING', remaining: 101 } });
      if (requests.length === 2) return Response.json({ state: 'PENDING', remaining: 1 });
      if (outcome === 'uncertain') throw Error('connection lost');
      return Response.json(outcome === 'complete' ? { state: 'COMPLETE', remaining: 0 } : { state: 'PENDING', remaining: 1 });
    }) as typeof fetch;
    try {
      const render = () => h.render(() => h.exports.ReceiptDialog({ open: true, receipt, onClose() { closed++; }, onSuccess() { refreshed++; } }));
      render();
      await button(render(), 'Save receipt').props.onClick();
      assert.equal(requests[0].method, 'PATCH');
      if (outcome === 'no change') {
        assert.equal(requests.length, 1);
        assert.equal(refreshed, 0);
        assert.equal(closed, 1);
        return;
      }
      assert.equal(requests.length, 3);
      for (const [index, remaining] of [[1, 101], [2, 1]]) {
        assert.deepEqual(requests[index], { url: '/api/customs/capital-goods-incoming/1/stock-retry', method: 'POST',
          body: { incoming_date: value.date, reference: value.reference, version: 5, expected_remaining: remaining } });
      }
      assert.equal(refreshed, 1);
      assert.equal(closed, 1);
      assert.match(h.messages[0], outcome === 'complete' ? /Stock processing complete/ : /saved.*could not be confirmed/);
    } finally { global.fetch = old; }
  });
}

test('INSW list handler scopes the page and starts queue projection and resend checks together', async () => {
  const queue = deferred();
  const calls: any[] = [];
  const pending = { id: 'queue:abc', transaction_type: 'incoming', queue_id: 'abc', insw_status: 'NO_ATTEMPT_LOG' };
  const actionable = { id: '4', transaction_type: 'capital_goods_in', queue_id: null, insw_status: 'FAILED' };
  const success = { id: '3', transaction_type: 'incoming', queue_id: 'past', insw_status: 'SUCCESS' };
  const logs = [pending, actionable, success];
  const db = {};
  let canSend = true;
  const h = component('InswLogs', 'app/api/insw/logs/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/db/prisma': { prisma: db },
    '@/lib/insw-auth': { checkInswAuth: async () => ({ authenticated: true, session: 'session', grants: { canEdit: true, canSend } }) },
    '@/lib/company-validation': { validateCompanyCode: (s: string) => { assert.equal(s, 'session'); return { success: true, companyCode: 1370 }; } },
    '@/lib/insw-queue/operational-logs': {
      operationalLogRows: async (client: unknown, filters: unknown) => { assert.equal(client, db); calls.push(filters); return { total: 51, logs }; },
      currentQueueStates: async (_: unknown, company: number, ids: string[]) => {
        assert.equal(company, 1370); assert.deepEqual(ids, ['abc', 'past']);
        calls.push('queue'); await queue.promise;
        return new Map([['abc', { resolve_eligible: true }]]);
      },
    },
    '@/lib/insw-log-actions': { logResendEligibility: async (_: unknown, company: number, rows: unknown) => {
      assert.equal(company, 1370); assert.equal(rows, logs);
      calls.push('eligibility'); return new Set(['4']);
    } },
  });
  const request = new Request('https://offline.invalid/api/insw/logs?page=2&limit=25&date_from=2026-12-01&wms_id=FI');
  const result = h.exports.GET(request);
  await tick();
  assert.deepEqual(calls, [{ company_code: 1370, transaction_type: undefined, insw_status: undefined, wms_id: 'FI',
    date_from: '2026-12-01', date_to: undefined, offset: 25, limit: 25 }, 'queue', 'eligibility']);
  queue.resolve(Response.json({}));
  const body = await (await result).json();
  assert.equal(body.pagination.totalPages, 3);
  assert.deepEqual(body.data.map((log: any) => [log.id, log.can_resend, log.current_queue]), [
    ['queue:abc', false, { resolve_eligible: true }], ['4', true, null], ['3', false, null],
  ]);
  canSend = false;
  const viewer = await (await h.exports.GET(request)).json();
  assert.ok(viewer.data.every((log: any) => !log.can_resend));
  assert.equal(calls.filter(c => c === 'eligibility').length, 1);
});
