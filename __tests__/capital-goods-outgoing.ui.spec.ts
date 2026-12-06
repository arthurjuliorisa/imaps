import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Execute actual handlers/hooks with React/MUI doubles, without a browser or server.
function component(file = 'OutgoingStatus', path = `app/components/customs/capital-goods-outgoing/${file}.tsx`, stubs: Record<string, any> = {}) {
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
const value: any = { company: 1370, id: 7, date: '2026-12-05', reference: 'FO-1370-261205-001', version: 1, locked: false, send: 'NONE', reason: null,
  document: { recipient_name: 'Recipient', outgoing_evidence_number: 'EV', invoice_number: 'INV', invoice_date: '2026-12-05', customs_document_type: 'BC27', ppkek_number: 'PP', items: [{ id: 1, item_type: 'HIBE-M', item_code: 'M1', qty: '2', uom: 'PCS', amount: '5', incoming_ppkek_numbers: ['IN-1'] }] },
  actions: { send: true, submit: false, edit: true, delete: true } };
const row: any = { id: 'OUT-7-M1-1', transactionType: 'OUT', wmsId: value.reference, docDate: value.date, sourceItemId: 1 };
const status = (v = value) => Response.json({ feature: { create: true }, transactions: [{ ...v, owned: true }] });

test('OUT View/cancel make no requests; dedicated Send requires confirmation, blocks double click and refreshes exact document', async () => {
  const h = component(); const command = deferred(); const calls: any[] = []; let stale = false;
  const original = global.fetch;
  global.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return command.promise; }) as typeof fetch;
  const props = { value, stale: false, invalidate: () => { if (stale) return false; stale = true; return true; }, refresh: async (v: any) => { calls.push({ url: '/status', tuple: [v.company, v.id, v.date, v.reference] }); return { ...v, locked: true, send: 'SUCCESS', actions: { send: false, submit: false, edit: false, delete: false } }; }, onEdit() {}, onDelete() {} };
  const render = () => h.render(() => h.exports.OutgoingStatus(props));
  try {
    button(render(), 'View').props.onClick(); assert.equal(calls.length, 0);
    button(render(), 'Cancel').props.onClick(); assert.equal(calls.length, 0);
    button(render(), 'Send INSW').props.onClick(); assert.equal(calls.length, 0);
    const confirm = button(render(), 'Confirm Send INSW'); const pending = confirm.props.onClick(); await confirm.props.onClick();
    assert.equal(calls.length, 1); assert.equal(calls[0].url, '/api/customs/capital-goods-transactions/out/7/send');
    assert.deepEqual(calls[0].body, { outgoing_date: value.date, reference: value.reference, version: 1 });
    assert.equal(button(render(), 'Processing…').props.disabled, true);
    command.resolve(Response.json({ state: 'SUCCESS' })); await pending;
    assert.equal(calls.length, 2); assert.deepEqual(calls[1].tuple, [1370, 7, value.date, value.reference]);
    assert.match(h.messages[0], /confirmed successful/);
  } finally { global.fetch = original; h.unmount(); }
});

test('locked OUT retains View and all document lines while hiding edit/delete/send/submit', () => {
  const h = component(); const tree = h.render(() => h.exports.OutgoingStatus({ value: { ...value, locked: true, send: 'SUCCESS', actions: { edit: false, delete: false, send: false, submit: false } }, stale: false, invalidate() { throw Error('View cannot invalidate'); }, refresh() { throw Error('View cannot fetch'); }, onEdit() { throw Error('locked'); }, onDelete() { throw Error('locked'); } }));
  assert.ok(button(tree, 'View')); assert.equal(button(tree, 'Send INSW'), undefined); assert.equal(button(tree, 'Submit'), undefined);
  assert.equal(nodes(tree).filter(n => n.type === 'IconButton').length, 0);
  assert.ok(nodes(tree).some(n => n.type === 'TableRow' && n.props.children.some((c: any) => [c?.props?.children].flat().join('').includes('M1'))));
});

test('visible OUT item rows share one status batch and exact tuple refresh; ordinary/IN rows are not adopted by prefix', async () => {
  const h = component(); const calls: any[] = []; const original = global.fetch;
  global.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return status(); }) as typeof fetch;
  const rows = [row, { ...row, id: 'OUT-7-M2-2', sourceItemId: 2 }, { ...row, id: 'IN-7-M1-3', transactionType: 'IN' }];
  const render = () => h.render(() => h.exports.useOutgoingStatuses(rows, '1370'));
  try {
    render(); await tick(); const hook = render(); assert.equal(calls.length, 1); assert.equal(calls[0].body.tuples.length, 1); assert.equal(hook.receipts.size, 1);
    assert.equal(h.exports.outgoingTuple(rows[2]), null);
    assert.equal(hook.invalidate(value), true); await hook.refresh(value);
    assert.equal(calls.length, 2); assert.deepEqual(calls[1].body.tuples, [{ id: 7, outgoing_date: value.date, reference: value.reference }]);
  } finally { global.fetch = original; h.unmount(); }
});

function managedForm(file: string) {
  return component(file, `app/components/customs/${file}.tsx`, {
    dayjs: { default: require('dayjs') },
    '@mui/material': new Proxy({}, { get: (_, key) => key === 'useTheme' ? () => ({ palette: { primary: { main: '#000' }, info: { main: '#000' } } }) : key === 'alpha' ? () => '' : key }),
    '@mui/x-date-pickers/DatePicker': { DatePicker: 'DatePicker' },
    '@mui/x-date-pickers/LocalizationProvider': { LocalizationProvider: 'LocalizationProvider' },
    '@mui/x-date-pickers/AdapterDayjs': { AdapterDayjs: 'AdapterDayjs' },
    '@/lib/utils/format': { formatQty: String },
  });
}
const field = (tree: any, label: string) => nodes(tree).find(n => n.type === 'TextField' && n.props.label === label);

test('managed Add allows valid input without snapshot precheck; preserves pending/double-click and authoritative stock error', async () => {
  const h = managedForm('AddOutCapitalGoodsDialog'); const original = global.fetch; const calls: string[] = []; const command = deferred();
  global.fetch = (async (url: any) => { calls.push(String(url)); if (String(url).includes('/master/')) return Response.json([]); assert.equal(String(url), '/api/customs/capital-goods-transactions/out'); return command.promise; }) as typeof fetch;
  const props = { open: true, onClose() {}, onSuccess() { throw Error('insufficient must not succeed'); } };
  const render = () => h.render(() => h.exports.AddOutCapitalGoodsDialog(props));
  try {
    render(); await tick();
    nodes(render()).find(n => n.type === 'Autocomplete' && n.props.getOptionLabel).props.onChange(null, { itemCode: 'A', itemName: 'Item', itemType: 'HIBE-T', uom: 'EA' });
    field(render(), 'Quantity').props.onChange({ target: { value: '1' } });
    field(render(), 'Recipient Name').props.onChange({ target: { value: 'Recipient' } });
    field(render(), 'PPKEK Number').props.onChange({ target: { value: 'PP' } });
    nodes(render()).find(n => n.type === 'DatePicker' && n.props.label === 'Registration Date').props.onChange(require('dayjs')());
    assert.equal(button(render(), 'Save Entry').props.disabled, false);
    const save = button(render(), 'Save Entry').props.onClick;
    const pending = save(); await save();
    assert.equal(calls.filter(c => c.includes('/capital-goods-transactions/')).length, 1);
    assert.equal(button(render(), 'Saving...').props.disabled, true);
    const message = 'Stock tidak cukup: A (HIBE-T, EA) pada 2026-12-05. Projected balance: -1; shortfall: 1 EA.';
    command.resolve(Response.json({ message }, { status: 400 })); await pending;
    assert.ok(h.messages.includes(message)); assert.ok(calls.every(c => !c.includes('/stock/check')));
  } finally { global.fetch = original; h.unmount(); }
});

test('managed Edit bypasses snapshot precheck and surfaces server first-day/UOM error', async () => {
  const h = managedForm('EditCapitalGoodsTransactionDialog'); const original = global.fetch; const calls: string[] = [];
  const message = 'Stock tidak cukup: M1 (HIBE-M, PCS) pada 2026-12-06. Projected balance: -5; shortfall: 5 PCS.';
  global.fetch = (async (url: any) => { calls.push(String(url)); assert.ok(!String(url).includes('/stock/check')); return Response.json({ message }, { status: 400 }); }) as typeof fetch;
  const props = { open: true, managed: value, transaction: { ...row, qty: 10, currency: 'IDR', amount: 1, recipientName: 'Recipient', itemCode: 'M1' }, onClose() {}, onSuccess() { throw Error('must reject'); } };
  const render = () => h.render(() => h.exports.EditCapitalGoodsTransactionDialog(props));
  try {
    render(); field(render(), 'Quantity *').props.onChange({ target: { value: '15' } }); render();
    await new Promise(resolve => setTimeout(resolve, 520));
    assert.equal(calls.length, 0);
    await button(render(), 'Save Changes').props.onClick();
    assert.equal(calls.length, 1); assert.ok(h.messages.includes(message));
  } finally { global.fetch = original; h.unmount(); }
});
