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
    useCallback(fn: () => unknown, deps: any[]) { const index = cursor++; const previous = slots[index]; if (!previous || deps.some((v, n) => previous.deps[n] !== v)) slots[index] = { fn, deps }; return slots[index].fn; },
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
const status = (v = value) => Response.json({ feature: { create: true, type: 'SEZ' }, transactions: [{ ...v, owned: true }] });

test('OUT View/cancel make no requests; dedicated Send requires confirmation, blocks double click and refreshes exact document', async () => {
  const h = component(); const command = deferred(); const calls: any[] = []; let stale = false;
  const original = global.fetch;
  global.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return command.promise; }) as typeof fetch;
  const props = { value, stale: false, invalidate: () => { if (stale) return false; stale = true; return true; }, refresh: async (v: any) => { calls.push({ url: '/status', tuple: [v.company, v.id, v.date, v.reference] }); return { ...v, locked: true, send: 'SUCCESS', actions: { send: false, submit: false, edit: false, delete: false } }; }, onEdit() {}, onDelete() {} };
  const render = () => h.render(() => h.exports.OutgoingStatus(props));
  try {
    assert.equal(nodes(render()).find(n => n.type === 'Stack').props.sx['& .MuiButton-root'].minHeight, 36);
    assert.equal(nodes(render()).find(n => n.type === 'Stack').props.spacing, 1);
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
    render(); await tick(); const hook = render(); assert.equal(calls.length, 1); assert.equal(calls[0].body.tuples.length, 1); assert.equal(hook.receipts.size, 1); assert.equal(hook.companyType, 'SEZ');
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
    assert.equal(field(render(), 'Document Number').props.value, 'Generated on Save');
    for (const invalid of ['', '   ', 'x'.repeat(51), 'bad\nnumber']) {
      field(render(), 'Evidence Number').props.onChange({ target: { value: invalid } });
      await button(render(), 'Save Entry').props.onClick();
      assert.equal(calls.filter(c => c.includes('/capital-goods-transactions/')).length, 0);
      assert.equal(field(render(), 'Evidence Number').props.error, true);
    }
    field(render(), 'Evidence Number').props.onChange({ target: { value: '  DELIVERY-NOTE  ' } });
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

test('eligible and locked OUT never expose Delete; View keeps independent document/evidence/invoice and all children', () => {
  const h = component();
  for (const locked of [false, true]) {
    const tree = h.render(() => h.exports.OutgoingStatus({ value: { ...value, locked, document: { ...value.document, items: [...value.document.items, { ...value.document.items[0], id: 2, item_code: 'M2' }] } }, stale: false, invalidate: () => true, refresh: async () => value, onEdit() {} }));
    assert.ok(button(tree, 'View')); assert.equal(nodes(tree).filter(n => n.type === 'Tooltip' && n.props.title === 'Delete').length, 0);
    const printed = nodes(tree).flatMap(n => [n.props?.children].flat()).filter(v => typeof v === 'string').join(' ');
    for (const text of [value.reference, 'EV', 'INV', 'M1', 'M2']) assert.ok(printed.includes(text), text);
  }
});

test('spaced page badges preserve both status dimensions, mixed item rows, exact actions, batched statuses, search/pagination and full filtered-page exports', async () => {
  const out = component().exports;
  const incoming = { company: 1370, id: 8, date: value.date, reference: 'FI-1370-261205-001', version: 1, locked: true, send: 'NONE', actions: {} };
  const records = [
    { ...row, companyName: 'Company', transactionDate: value.date, docNumber: 'EV', inQty: 0, outQty: 2, itemCode: 'M1' },
    { ...row, id: 'OUT-7-M2-2', sourceItemId: 2, companyName: 'Company', transactionDate: value.date, docNumber: 'EV', inQty: 0, outQty: 3, itemCode: 'M2' },
    { ...row, id: 'OUT-9-OLD-3', wmsId: 'OLD', companyName: 'Company', docNumber: 'HISTORICAL', transactionDate: value.date },
    { ...row, id: 'IN-8-M1-4', transactionType: 'IN', wmsId: incoming.reference, inQty: 4, outQty: 0, transactionDate: value.date },
  ];
  const outStatus = { receipts: new Map([[`${value.id}/${value.date}/${value.reference}`, value]]), stale: new Set(), loaded: true, companyType: 'SEZ', create: true };
  const calls: string[] = [], exports: any[] = [];
  const toast = { error() {}, success() {} };
  const h = component('page', 'app/(authenticated)/customs/capital-goods-transactions/page.tsx', {
    '@/app/components/ToastProvider': { useToast: () => toast },
    'next-auth/react': { useSession: () => ({ data: { user: { companyCode: '1370', role: 'ADMIN' } } }) },
    '@mui/x-data-grid': { DataGrid: 'DataGrid' },
    '@/app/components/customs/capital-goods-outgoing/OutgoingStatus': { ...out, OutgoingStatus: 'OutgoingStatus', useOutgoingStatuses: () => outStatus },
    '@/app/components/customs/capital-goods-incoming/ReceiptStatus': {
      ReceiptStatus: 'ReceiptStatus', receiptKey: out.outgoingKey,
      receiptTuple: (r: any) => r.transactionType === 'IN' ? { id: 8, incoming_date: value.date, reference: incoming.reference } : null,
      useReceiptStatuses: () => ({ create: true, receipts: new Map([[`8/${value.date}/${incoming.reference}`, incoming]]), stale: new Set(), loaded: true }),
    },
    '@/app/components/customs/capital-goods-incoming/ReceiptDialog': { ReceiptDialog: 'ReceiptDialog' },
    '@/app/components/customs/capital-goods-incoming/ImportDialog': { ImportDialog: 'ImportDialog' },
    ...Object.fromEntries(['ReportLayout','DateRangeFilter','ExportButtons','AddOutCapitalGoodsDialog','ImportCeisaExcelDialog','EditCapitalGoodsTransactionDialog','DeleteCapitalGoodsDialog'].map(name => [`@/app/components/customs/${name}`, { [name]: name }])),
    '@/lib/customs/reporting-uom-columns': { reportingUomPdfColumns: (v: any) => v },
    '@/lib/exportUtils': { formatDate: String, exportToExcel: (...args: any[]) => exports.push(args), exportToPDF: (...args: any[]) => exports.push(args) },
    '@/lib/utils/format': { formatQty: String },
  });
  const original = global.fetch;
  global.fetch = (async (url: any) => { calls.push(String(url)); return Response.json({ data: records, pagination: { totalRecords: 41 } }); }) as typeof fetch;
  const render = () => h.render(() => h.exports.default());
  try {
    render(); await tick(); const tree = render(); const grid = nodes(tree).find(n => n.type === 'DataGrid');
    assert.equal(grid.props.rows.length, 4); assert.equal(grid.props.rowCount, 41); assert.equal(grid.props.paginationMode, 'server');
    assert.deepEqual(grid.props.columns.map((c: any) => c.headerName), ['No','Company Name','Transaction Date','Type','Document Number','Evidence Number','Item Code','Item Name','Quantity','UOM','Transaction Status','INSW Status','Actions']);
    assert.equal(grid.props.density, 'standard');
    assert.equal(grid.props.getRowHeight(), 'auto');
    assert.equal(grid.props.getEstimatedRowHeight(), 56);
    assert.equal(grid.props.sx['& .MuiDataGrid-cell'].py, 1.25);
    assert.equal(grid.props.sx['& .capital-goods-description'].whiteSpace, 'normal');
    assert.equal(grid.props.sx['& .MuiDataGrid-cell--textRight'].justifyContent, 'flex-end');
    assert.ok(nodes(tree).some(n => n.type === 'Box' && n.props.sx?.overflowX === 'auto' && n.props.sx?.minWidth === 0));
    assert.ok(grid.props.columns.find((c: any) => c.field === 'actions').width >= 330);
    for (const record of records) {
      for (const dimension of ['transaction', 'insw']) {
        const cell = grid.props.columns.find((c: any) => c.field === `${dimension}Status`).renderCell({ row: record });
        assert.equal(cell.props.dimension, dimension);
        assert.equal(cell.props.companyType, 'SEZ');
        if (record.wmsId === 'OLD') assert.equal(cell.props.value, undefined);
        else assert.equal(cell.props.value, record.transactionType === 'IN' ? incoming : value);
      }
    }
    // Both directions use the same presentation and already-loaded evidence, regardless of owner/reference.
    for (const direction of ['IN', 'OUT']) {
      const badge = (dimension: string, v: any, companyType: string | undefined, loading = false, stale = false) => {
        const Badge = grid.props.columns.find((c: any) => c.field === 'inswStatus').renderCell({ row: records[0] }).type;
        const tree = Badge({ dimension, value: v, companyType, loading, stale });
        const chip = nodes(tree).find(n => n.type === 'Chip');
        assert.equal(chip.props.variant, 'outlined');
        assert.ok(chip.props['aria-label'].includes(chip.props.label));
        return chip.props;
      };
      const base = direction === 'IN' ? { ...incoming, locked: false } : value;
      for (const companyType of ['BZ', 'SEZ']) {
        assert.equal(badge('transaction', { ...base, locked: false }, companyType).label, 'Open');
        assert.equal(badge('transaction', { ...base, locked: true }, companyType).label, companyType === 'BZ' ? 'Locked · Submitted' : 'Locked');
      }
      assert.equal(badge('transaction', { ...base, locked: true }, undefined).label, 'Locked');
      assert.equal(badge('transaction', undefined, 'SEZ').label, 'Not Available');
      assert.equal(badge('transaction', undefined, undefined, true).label, 'Loading…');
      for (const send of ['NONE','SUCCESS','REJECTED','UNKNOWN','CLAIMED','FROZEN','ARMED','REPAIR_NEEDED','PREP_FAILED']) {
        assert.equal(badge('insw', { ...base, send }, 'BZ').label, 'Not Applicable');
        assert.equal(badge('insw', { ...base, send, locked: true }, 'BZ').label, 'Not Applicable');
      }
      for (const [send, label, color] of [
        ['NONE','Not Sent','default'], ['SUCCESS','Sent','success'], ['REJECTED','Failed','error'],
        ['CLAIMED','Processing','warning'], ['FROZEN','Processing','warning'], ['ARMED','Unconfirmed','warning'],
        ['UNKNOWN','Unconfirmed','warning'], ['REPAIR_NEEDED','Unconfirmed','warning'], ['PREP_FAILED','Preparation Failed','error'],
      ]) {
        const chip = badge('insw', { ...base, locked: false, send }, 'SEZ');
        assert.equal(chip.label, label, `${direction}: ${send}`); assert.equal(chip.color, color);
      }
      for (const send of ['CLAIMED', 'FROZEN']) assert.equal(badge('insw', { ...base, send, reason: 'DELIVERY_REVIEW_REQUIRED' }, 'SEZ').label, 'Unconfirmed');
      assert.equal(badge('insw', { ...base, locked: true, send: 'NONE' }, 'SEZ').label, 'Unconfirmed');
      assert.equal(badge('insw', { ...base, reason: 'DELIVERY_HISTORY_REVIEW_REQUIRED' }, 'SEZ').label, 'Unconfirmed');
      assert.equal(badge('insw', { ...base, send: 'UNKNOWN', observedHttp: 500 }, 'SEZ').label, 'Failed');
      assert.equal(badge('insw', { ...base, send: 'UNKNOWN', observedHttp: 200 }, 'SEZ').label, 'Unconfirmed');
      assert.equal(badge('insw', base, undefined).label, 'Unconfirmed');
      assert.equal(badge('insw', undefined, 'BZ').label, 'Not Applicable');
      assert.equal(badge('insw', undefined, 'SEZ').label, 'Not Available');
      assert.equal(badge('insw', undefined, undefined, true).label, 'Loading…');
      assert.equal(badge('insw', { ...base, send: 'SUCCESS' }, 'SEZ', false, true).label, 'Status Unavailable');
    }
    const quantity = grid.props.columns.find((c: any) => c.field === 'quantity');
    assert.equal(quantity.align, 'right'); assert.deepEqual(records.slice(0,2).map(r => quantity.valueGetter(null,r)), [2,3]); assert.equal(quantity.valueGetter(null,records[3]),4);
    const actions = grid.props.columns.find((c: any) => c.field === 'actions');
    for (const record of records) {
      const cells = nodes(actions.renderCell({ row: record }));
      // Delete follows the server action: managed unlocked OUT only, never the locked IN or a non-manual legacy row.
      assert.equal(cells.some(n => n.type === 'IconButton' && n.props['aria-label'] === 'Delete'), record.id.startsWith('OUT-7-'), record.id);
      const managed = cells.find(n => n.type === 'OutgoingStatus');
      if (record.id.startsWith('OUT-7-')) { assert.ok(managed); assert.equal(managed.props.onDelete, undefined); managed.props.onEdit(); }
      if (record.transactionType === 'IN') assert.ok(cells.some(n => n.type === 'ReceiptStatus' && n.props.value.locked));
    }
    const editDialog = nodes(render()).find(n => n.type === 'EditCapitalGoodsTransactionDialog');
    assert.equal(editDialog.props.transaction.sourceItemId, 2);
    assert.equal(editDialog.props.managed, value);
    const removeButton = nodes(actions.renderCell({ row: records[1] })).find(n => n.type === 'IconButton' && n.props['aria-label'] === 'Delete');
    assert.equal(nodes(render()).some(n => n.type === 'DeleteCapitalGoodsDialog'), false);
    removeButton.props.onClick();
    const removeDialog = nodes(render()).find(n => n.type === 'DeleteCapitalGoodsDialog');
    assert.equal(removeDialog.props.row.sourceItemId, 2); removeDialog.props.onClose();
    assert.equal(nodes(render()).some(n => n.type === 'DeleteCapitalGoodsDialog'), false);
    const exporter = nodes(tree.props.actions).find(n => n.type === 'ExportButtons'); exporter.props.onExportExcel(); exporter.props.onExportPDF();
    for (const exported of exports) assert.equal(exported[0].length, 4);
    assert.ok('Value Amount' in exports[0][0][0]); assert.ok('Doc Type' in exports[0][0][0]); assert.ok('Recipient Name' in exports[0][0][0]);
    assert.equal(exports[0][0][0]['Doc Number'], 'EV'); // Existing export contract retained.
    assert.equal(calls.length, 1); // Status hooks are supplied as page-scope doubles; no per-row fetch.
    grid.props.onPaginationModelChange({ page: 1, pageSize: 20 }); render(); await tick();
    assert.ok(calls.at(-1)?.includes('page=2&pageSize=20'));
    nodes(render()).find(n => n.type === 'TextField' && n.props.placeholder === 'Search transactions...').props.onChange({ target: { value: 'M1' } }); render(); await tick();
    assert.ok(calls.at(-1)?.includes('search=M1')); assert.ok(calls.at(-1)?.includes('page=1'));
  } finally { global.fetch = original; h.unmount(); }
});


test('Delete dialog preselects the row item, sends one exact request and never repeats an unconfirmed deletion', async () => {
  const items = [1, 2].map(id => ({ id, item_type: 'HIBE-M', item_code: `M${id}`, item_name: 'Machine', uom: 'PCS', qty: '1.000', currency: 'USD', amount: '1' }));
  const original = global.fetch;
  try {
    for (const scenario of ['partial', 'document', 'refused', 'lost', 'blocked']) {
      const h = component('DeleteCapitalGoodsDialog', 'app/components/customs/DeleteCapitalGoodsDialog.tsx'); const calls: any[] = []; const outcomes: any[] = [];
      global.fetch = (async (url: any, init: any) => {
        calls.push([init?.method ?? 'GET', String(url), init?.body && JSON.parse(init.body)]);
        if (init?.method !== 'DELETE') return Response.json({ direction: 'OUT', reference: value.reference, date: value.date, version: 4, items,
          blocked: scenario === 'blocked' ? 'DOCUMENT_LOCKED' : null, message: scenario === 'blocked' ? 'Locked.' : null });
        if (scenario === 'lost') throw new Error('network');
        if (scenario === 'refused') return Response.json({ code: 'STOCK_ALREADY_USED', message: 'Stock was already used.' }, { status: 409 });
        const ids = JSON.parse(init.body).itemIds; return Response.json({ success: true, reference: value.reference, documentDeleted: ids.length === 2, deleted: items.filter(i => ids.includes(i.id)) });
      }) as typeof fetch;
      const props = { row, onClose: () => outcomes.push('closed'), onDeleted: (n: number) => outcomes.push(n) };
      const render = () => h.render(() => h.exports.DeleteCapitalGoodsDialog(props));
      const boxes = () => nodes(render()).filter(n => n.type === 'Checkbox');
      render(); await tick(); await tick();
      assert.match(calls[0][1], /capital-goods-transactions\/OUT-7-M1-1\?date=2026-12-05&reference=FO-1370-261205-001$/);
      assert.deepEqual(boxes().map(n => n.props.checked), [false, true, false]);
      if (scenario === 'blocked') {
        assert.ok(boxes().every(n => n.props.disabled)); assert.equal(button(render(), 'Delete selected items'), undefined);
        button(render(), 'Close').props.onClick(); assert.deepEqual(outcomes, ['closed']); assert.equal(calls.length, 1); h.unmount(); continue;
      }
      if (scenario === 'document') boxes()[0].props.onChange();
      const press = button(render(), scenario === 'document' ? 'Delete document' : 'Delete selected items').props.onClick;
      await Promise.all([press(), press()]);
      assert.equal(calls.filter(c => c[0] === 'DELETE').length, 1);
      assert.deepEqual(calls[1][2], { date: value.date, reference: value.reference, version: 4, itemIds: scenario === 'document' ? [1, 2] : [1] });
      if (scenario === 'partial' || scenario === 'document') assert.deepEqual(outcomes, [scenario === 'document' ? 2 : 1]);
      else {
        assert.deepEqual(outcomes, []); assert.equal(button(render(), 'Delete selected items'), undefined);
        const text = nodes(render()).filter(n => n.type === 'Alert').map(n => [n.props.children].flat().join('')).join(' ');
        assert.match(text, scenario === 'lost' ? /could not be confirmed/ : /already used/);
        button(render(), 'Close').props.onClick(); assert.deepEqual(outcomes, [0]);
      }
      h.unmount();
    }
  } finally { global.fetch = original; }
});

test('BZ OUT Submit cancel is read-only and confirmation retains exact version and targeted refresh', async () => {
  const h = component(); const original = global.fetch; const calls: any[] = [];
  const bz = { ...value, company: 1310, actions: { edit: true, delete: true, send: false, submit: true } };
  const props = { value: bz, stale: false, invalidate: () => true, refresh: async (v: any) => { calls.push(['refresh', v.id, v.date, v.reference, v.version]); return { ...v, locked: true }; }, onEdit() {} };
  const render = () => h.render(() => h.exports.OutgoingStatus(props));
  global.fetch = (async (url: any, init: any) => { calls.push([String(url), JSON.parse(init.body)]); return Response.json({ locked: true }); }) as typeof fetch;
  try {
    assert.equal(button(render(), 'Send INSW'), undefined);
    button(render(), 'Submit').props.onClick(); button(render(), 'Cancel').props.onClick(); assert.equal(calls.length, 0);
    button(render(), 'Submit').props.onClick(); await button(render(), 'Confirm Submit').props.onClick();
    assert.deepEqual(calls, [['/api/customs/capital-goods-transactions/out/7/submit', { outgoing_date: bz.date, reference: bz.reference, version: 1 }], ['refresh', 7, bz.date, bz.reference, 1]]);
  } finally { global.fetch = original; h.unmount(); }
});

test('company-type presentation is scoped to the loaded batch and clears on company changes or errors', async () => {
  const h = component(); const original = global.fetch; const requests: ReturnType<typeof deferred>[] = [];
  let company = '1370'; const rows = [row];
  const render = () => h.render(() => h.exports.useOutgoingStatuses(rows, company));
  global.fetch = (() => { const pending = deferred(); requests.push(pending); return pending.promise; }) as typeof fetch;
  try {
    assert.equal(render().companyType, undefined); requests[0].resolve(status()); await tick();
    assert.equal(render().companyType, 'SEZ'); company = '1310';
    assert.equal(render().companyType, undefined); assert.equal(render().loaded, false);
    requests[1].resolve(Response.json({}, { status: 500 })); await tick();
    assert.equal(render().companyType, undefined); assert.ok(render().error);
  } finally { global.fetch = original; h.unmount(); }
});


// Missing-native capability regression: execute the real helper and mounted forms.
async function withBrowserCrypto(crypto: unknown, run: () => void | Promise<void>) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: crypto });
  try { await run(); }
  finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
}

test('browser UUID prefers bound native, falls back to bound secure bytes with v4 bits, and never mutates Crypto', async () => {
  const { browserRandomUUID } = require('../lib/utils/browser-uuid');
  let calls = 0;
  const crypto = Object.freeze({ getRandomValues(bytes: Uint8Array) {
    assert.equal(this, crypto); assert.equal(bytes.length, 16);
    bytes.fill(calls++ === 0 ? 0 : 255); return bytes;
  } });
  await withBrowserCrypto(crypto, () => {
    const before = Object.getOwnPropertyDescriptors(crypto);
    assert.equal(browserRandomUUID(), '00000000-0000-4000-8000-000000000000');
    assert.equal(browserRandomUUID(), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
    assert.equal(globalThis.crypto, crypto);
    assert.deepEqual(Object.getOwnPropertyDescriptors(crypto), before);
  });
  const native = Object.freeze({ randomUUID() { assert.equal(this, native); return 'native-uuid'; },
    getRandomValues() { throw Error('native must be preferred'); } });
  await withBrowserCrypto(native, () => assert.equal(browserRandomUUID(), 'native-uuid'));
  for (const unavailable of [undefined, {}, { randomUUID: 'not callable' }]) {
    await withBrowserCrypto(unavailable, () => assert.throws(browserRandomUUID, /Secure random generation is unavailable/));
  }
});

for (const file of ['AddOutCapitalGoodsDialog', 'ImportCeisaExcelDialog']) {
  test(`${file}: HTTP fallback key survives renders, pending double click and retry; reopen renews; missing randomness blocks Save`, async () => {
    let generations = 0;
    const crypto: any = { getRandomValues(bytes: Uint8Array) { assert.equal(this, crypto); bytes.fill(++generations); return bytes; } };
    await withBrowserCrypto(crypto, async () => {
      const h = managedForm(file); const original = global.fetch; const originalError = console.error;
      const calls: any[] = []; let command = deferred(); let successes = 0; let closes = 0;
      const props = { open: false, transactionType: 'CAPITAL_GOODS', defaultDirection: 'OUT', allowDirectionChange: false,
        onClose() { closes++; }, onSuccess() { successes++; } };
      const render = () => h.render(() => h.exports[file](props));
      const label = file === 'AddOutCapitalGoodsDialog' ? 'Save Entry' : 'Import';
      global.fetch = (async (url: any, init: any) => {
        if (String(url).includes('/master/')) return Response.json([]);
        calls.push({ url: String(url), body: init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body) });
        return command.promise;
      }) as typeof fetch;
      console.error = () => {}; // Expected synthetic response failures only.
      const fill = () => {
        if (file === 'ImportCeisaExcelDialog') {
          nodes(render()).find(n => n.type === 'input' && n.props.type === 'file').props.onChange({ target: { files: [new File(['offline'], 'offline.xlsx')] } });
        } else {
          nodes(render()).find(n => n.type === 'Autocomplete' && n.props.getOptionLabel).props.onChange(null, { itemCode: 'A', itemName: 'Item', itemType: 'HIBE-T', uom: 'EA' });
          for (const [label, value] of [['Quantity', '1'], ['Recipient Name', 'Recipient'], ['PPKEK Number', 'PP'], ['Evidence Number', 'EV']]) {
            field(render(), label).props.onChange({ target: { value } });
          }
          nodes(render()).find(n => n.type === 'DatePicker' && n.props.label === 'Registration Date').props.onChange(require('dayjs')());
        }
      };
      try {
        render(); assert.equal(generations, 0);
        props.open = true; render(); await tick(); fill(); render(); render();
        assert.equal(generations, 1);
        const save = button(render(), label).props.onClick;
        const first = save(); await save(); assert.equal(calls.length, 1);
        assert.match(calls[0].body.saveKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(calls[0].body.workflow, 'LOCAL_CAPITAL_GOODS_OUT_V1');
        assert.equal(calls[0].url, file === 'AddOutCapitalGoodsDialog' ? '/api/customs/capital-goods-transactions/out' : '/api/customs/import-ceisa-excel');
        command.resolve(Response.json({ message: 'offline rejection' }, { status: 400 })); await first;
        assert.equal(successes, 0); assert.equal(closes, 0);
        command = deferred(); const retry = button(render(), label).props.onClick();
        assert.deepEqual(calls[1].body, calls[0].body); assert.equal(generations, 1);
        command.resolve(Response.json({ data: { wmsId: 'FO-offline', itemCount: 1 } })); await retry;
        assert.equal(successes, 1); assert.equal(closes, 1);
        props.open = false; render(); props.open = true; render(); await tick(); fill();
        assert.equal(generations, 2);
        command = deferred(); const reopened = button(render(), label).props.onClick();
        assert.notEqual(calls[2].body.saveKey, calls[0].body.saveKey);
        command.resolve(Response.json({ message: 'offline rejection' }, { status: 400 })); await reopened;
        props.open = false; render(); delete crypto.getRandomValues;
        props.open = true; render(); await tick(); fill();
        await button(render(), label).props.onClick();
        assert.equal(calls.length, 3); // A previous session's key must not be reused.
        assert.ok(h.messages.some(message => message.includes('Secure random generation is unavailable')));
      } finally { global.fetch = original; console.error = originalError; h.unmount(); }
    });
  });
}
