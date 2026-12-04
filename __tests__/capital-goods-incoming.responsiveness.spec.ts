import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { readResult } from '../lib/capital-goods-incoming/error-messages';

// Execute actual handlers/hooks with React/MUI doubles, without a browser or server.
function component(file = 'ReceiptStatus') {
  const Module = require('node:module');
  const mod = new Module(`${process.cwd()}/app/components/customs/capital-goods-incoming/${file}.tsx`);
  const slots: any[] = []; let cursor = 0; let effects: (() => void)[] = []; const cleanup: (() => void)[] = [];
  const react = {
    useState(initial: any) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial; return [slots[index], (next: any) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }]; },
    useRef(initial: any) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(fn: any, deps: any[]) { const index = cursor++; const previous = slots[index]; if (!previous || deps.some((v, n) => previous[n] !== v)) { slots[index] = deps; effects.push(() => { cleanup[index]?.(); cleanup[index] = fn(); }); } },
  };
  const messages: string[] = [];
  mod.require = (name: string) => name === 'react' ? react
    : ['@mui/material', '@mui/icons-material'].includes(name) ? new Proxy({}, { get: (_, key) => key })
    : name === '@mui/material/styles' ? { alpha: () => '' }
    : name.includes('ToastProvider') ? { useToast: () => ({ success: (s: string) => messages.push(s), error: (s: string) => messages.push(s) }) }
    : name === './ReceiptDialog' ? { ReceiptDialog: 'ReceiptDialog', ReceiptDetails: 'ReceiptDetails' }
    : name.includes('error-messages') ? require('../lib/capital-goods-incoming/error-messages')
    : name.includes('customs-document-types') ? { INCOMING_CUSTOMS_TYPES: [] } : require(name);
  mod._compile(ts.transpileModule(readFileSync(mod.id, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX } }).outputText, mod.id);
  return { exports: mod.exports, messages, render(fn: () => any) { cursor = 0; const result = fn(); const pending = effects; effects = []; pending.forEach(f => f()); return result; }, unmount() { cleanup.forEach(f => f?.()); } };
}
const nodes = (node: any): any[] => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const button = (tree: any, label: string) => nodes(tree).find(n => n.type === 'Button' && n.props.children === label);
const deferred = () => { let resolve!: (r: Response) => void; const promise = new Promise<Response>(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise<void>(r => setImmediate(r));
const value = { company: 1310, id: 1, date: '2026-12-02', reference: 'FI-1310-261202-001', version: 1, stock: 'PENDING', locked: false, send: 'NONE', actions: { edit: false, stockRetry: true, submit: true, send: false }, receipt: {} };
const row = { id: 'IN-1-item', transactionType: 'IN', docDate: value.date, wmsId: value.reference };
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
    nodes(render()).find(n => n.type === 'IconButton').props.onClick();
    assert.equal(nodes(render()).find(n => n.type === 'Dialog').props.open, true); assert.equal(calls.length, 0);
    const action = button(render(), 'Process stock'); const run = action.props.onClick(); await action.props.onClick();
    assert.equal(calls.length, 1); assert.equal(button(render(), 'Process stock').props.disabled, true);
    assert.ok(nodes(render()).some(n => n.type === 'Alert' && n.props.children === 'Processing…'));
    command.resolve(Response.json({ state: 'COMPLETE', remaining: 0 })); await run;
    assert.equal(calls.length, 2); assert.deepEqual(calls[1].body.tuples, [{ id: 1, incoming_date: value.date, reference: value.reference }]);
    assert.equal(current.stock, 'COMPLETE'); assert.equal(button(render(), 'Process stock').props.disabled, true);
    assert.ok(h.messages.includes('Stock: COMPLETE'));
  } finally { global.fetch = old; }
});

test('failed authoritative refresh keeps stale status disabled and exposes the error', async () => {
  const h = component(); let refreshes = 0;
  const render = () => h.render(() => h.exports.ReceiptStatus({ value, stale: false, invalidate: () => true, refresh: async () => { refreshes++; throw Error('unknown'); }, onSuccess() { throw Error('list reload'); } }));
  const old = global.fetch; global.fetch = (async () => Response.json({ state: 'COMPLETE' })) as typeof fetch;
  try { await button(render(), 'Process stock').props.onClick(); assert.equal(refreshes, 1); assert.equal(button(render(), 'Process stock').props.disabled, true); assert.ok(h.messages.some(m => m.includes('Receipt status refresh could not be confirmed'))); }
  finally { global.fetch = old; }
});

test('batch cache rejects late company/list results, deduplicates rows, and accepts only exact nonolder targeted status', async () => {
  const h = component(); let rows: any[] = [row, row]; let company = '1310'; const requests: any[] = [];
  const render = () => h.render(() => h.exports.useReceiptStatuses(rows, company));
  const old = global.fetch; global.fetch = ((url: any, init: any) => { const d = deferred(); requests.push({ ...d, body: JSON.parse(init.body), signal: init.signal }); return d.promise; }) as typeof fetch;
  try {
    render(); assert.equal(requests[0].body.tuples.length, 1); requests[0].resolve(status()); await tick();
    let hook = render(); assert.equal(hook.receipts.size, 1); assert.equal(hook.invalidate(value), true); assert.equal(hook.invalidate(value), false);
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
  const old = global.fetch; global.fetch = (async (url: any, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return String(url).includes('preview-reference') ? Response.json({ references: [value.reference] }) : String(url).endsWith('/1') ? Response.json({ version: 2, changed: true }) : Response.json({ success: true, receipts: [{ ...value, reference: 'FI-1310-261202-009' }] }); }) as typeof fetch;
  try {
    render(); let tree = render(); assert.equal(button(tree, 'Save receipt').props.disabled, false);
    await button(tree, 'Save receipt').props.onClick(); assert.equal('wms_id' in calls[0].body, false); assert.equal(closed, 1);
    assert.match(h.messages[0], /FI-1310-261202-009: saved/);
    await button(render(), 'Preview reference').props.onClick(); await button(render(), 'Save receipt').props.onClick(); assert.equal(calls[2].body.wms_id, value.reference);
    nodes(render()).find(n => n.type === 'TextField' && n.props.label === 'Incoming date (YYYY-MM-DD)').props.onChange({ target: { value: '2026-12-01' } });
    await button(render(), 'Save receipt').props.onClick(); assert.equal('wms_id' in calls[3].body, false); assert.equal(calls[3].body.incoming_date, '2026-12-01');
    receipt = { ...value, receipt: { wms_id: value.reference, incoming_date: value.date, owner: 1310, items: [], is_non_facility: true } };
    // Remount Edit as the page does; reference is required and remains explicit.
    const edit = component('ReceiptDialog'); const editRender = () => edit.render(() => edit.exports.ReceiptDialog({ open: true, receipt, onClose() {}, onSuccess() {} }));
    editRender(); await button(editRender(), 'Save receipt').props.onClick(); assert.equal(calls[4].body.receipt.wms_id, value.reference); assert.equal(calls[4].body.reference, value.reference);
  } finally { global.fetch = old; }
});

test('ambiguous manual Save blocks a second submission without automatic retry', async () => {
  const h = component('ReceiptDialog'); let calls = 0; const d = deferred();
  const render = () => h.render(() => h.exports.ReceiptDialog({ open: true, onClose() {}, onSuccess() {} }));
  const old = global.fetch; global.fetch = (() => { calls++; return d.promise; }) as typeof fetch;
  try {
    render(); const save = button(render(), 'Save receipt'); const pending = save.props.onClick(); await save.props.onClick(); assert.equal(calls, 1);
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
  assert.equal(button(tree, 'SEZ Send').props.disabled, true);
  assert.match(nodes(tree).find(n => n.type === 'IconButton').props['aria-label'], /INSW Failed · Delivery UNKNOWN/);
});

test('receipt without observed HTTP evidence does not imply a confirmed request failure', () => {
  const h = component();
  for (const send of ['UNKNOWN', 'PREP_FAILED', 'ARMED']) {
    const tree = h.render(() => h.exports.ReceiptStatus({ value: { ...value, send, locked: true,
      reason: 'DELIVERY_REVIEW_REQUIRED', actions: { edit: false, stockRetry: false, submit: false, send: false } },
      invalidate: () => true, refresh: async () => value, onSuccess() {} }));
    assert.doesNotMatch(nodes(tree).find(n => n.type === 'IconButton').props['aria-label'], /INSW Failed/);
    assert.equal(button(tree, 'SEZ Send').props.disabled, true);
  }
});
