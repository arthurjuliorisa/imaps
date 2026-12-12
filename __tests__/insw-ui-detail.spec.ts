import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as mui from '@mui/material';
import dayjs from 'dayjs';
import * as presentation from '../lib/insw-log-presentation';
import * as wmsOptions from '../lib/wms-insw-status-options';
import * as regeneration from '../lib/insw-regeneration-messages';
import * as wmsFilters from '../lib/wms-log-filters';
import net from 'node:net';
import * as operational from '../lib/insw-queue/operational-state';

const savedConnect = net.Socket.prototype.connect, savedFetch = globalThis.fetch;
test.beforeAll(() => {
  net.Socket.prototype.connect = (() => { throw new Error('UI_NO_NETWORK'); }) as typeof savedConnect;
  globalThis.fetch = async () => { throw new Error('UI_NO_NETWORK'); };
});
test.afterAll(() => { net.Socket.prototype.connect = savedConnect; globalThis.fetch = savedFetch; });

// Render the actual page JSX with fixture state. This is static component
// verification, not an authenticated browser or CSS/keyboard acceptance test.
function render(overrides: Record<number, unknown> = {}, page: 'insw' | 'wms' = 'insw', globals: Record<string, unknown> = {}) {
  let slot = 0;
  const hooks = { ...React, useState: (initial: unknown) => {
    const index = slot++; return [index in overrides ? overrides[index] : initial, () => {}];
  }, useRef: (current: unknown) => ({ current }), useEffect: () => {} };
  const Empty = () => null;
  const charts = new Proxy({}, { get: () => Empty });
  const imports: Record<string, unknown> = {
    'next-auth/react': { useSession: () => ({ data: { user: { role: 'ADMIN', companyCode: '1370' } } }) },
    react: hooks, '@mui/material': { ...mui, useTheme: () => mui.createTheme() },
    '@mui/icons-material': require('@mui/icons-material'), recharts: charts,
    '@/app/components/DataTable': { DataTable: ({ columns, data, loading }: any) => React.createElement('div', null,
      loading ? 'Loading logs' : data.length ? data.map((row: any) => React.createElement('div', { key: row.id }, columns.map((c: any) => React.createElement('div', { key: c.id }, c.format ? c.format(row[c.id], row) : row[c.id])))) : 'No data available') },
    '@/app/components/ToastProvider': { useToast: () => ({}) }, dayjs,
    '@/lib/wms-insw-status-options': wmsOptions, '@/lib/insw-regeneration-messages': regeneration, '@/lib/wms-log-filters': wmsFilters,
    '@/lib/insw-queue/operational-state': operational, '@/lib/insw-log-presentation': presentation, 'react/jsx-runtime': require('react/jsx-runtime'),
  };
  const resolveExports: any = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('app/components/AdminResolve.tsx', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText, { exports: resolveExports, require: (name: string) => imports[name] });
  imports['@/app/components/AdminResolve'] = resolveExports;
  const source = readFileSync(page === 'insw' ? 'app/(authenticated)/insw/logs/page.tsx' : 'app/(authenticated)/settings/wms-logs/page.tsx', 'utf8');
  const exports: any = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText,
    { exports, require: (name: string) => imports[name], URLSearchParams, ...globals });
  // SSR does not render MUI portals. Render Dialog children inline for assertions.
  (imports['@mui/material'] as any).Dialog = ({ open, children }: any) => open ? React.createElement('section', null, children) : null;
  const tree = exports.default();
  const html = renderToStaticMarkup(tree);
  return { tree, html, text: html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, '') };
}
const q = { id: 'q', status: 'FAILED', delivery_state: 'KNOWN_FAILURE', cycle: 1, intent: 'SOURCE_COMMIT',
  retry_index: 10, max_auto_retry_snapshot: 10, attempts_started: 11, queued_at: '2026-11-01T00:00:00Z', next_eligible_at: '2026-11-01T00:00:00Z', latest_log_id: '11' };
const log = { id: '11', transaction_type: 'incoming', insw_status: 'FAILED', retry_count: 10, current_queue: q,
  queue_id: 'q', can_resend: false, metadata: {}, attempt_history: { truncated: false, entries: [0, 1, 2].map(i => ({ id: `a${i}`,
    cycle: 1, retry_index: i, max_auto_retry_snapshot: 2, delivery_state: 'KNOWN_FAILURE', outcome: 'FAILED',
    claimed_at: '2026-11-01T00:00:00Z', started_at: null, completed_at: null, log_id: String(i + 1),
    provenance: i === 0 ? 'SIMULATED_REMOTE_REJECTION' : i === 2 ? 'REAL_INSW_TEST_RESPONSE' : null, http_code: '503' })) } };

const cgBody = { data: [{ kdKegiatan: '30', dokumenKegiatan: [{ barangTransaksi: [{ kdBarang: 'SYNTHETIC' }] }] }] };
const cgLog = { ...log, transaction_type: 'capital_goods_in', current_queue: null, queue_id: null, attempt_history: null,
  insw_status: 'FAILED', insw_request_payload: JSON.stringify(cgBody), insw_error: 'UNRECOGNIZED_CODE_02',
  insw_response: { status: false, code: '02', message: 'Validasi dokumen <script>synthetic</script> gagal', httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json; charset=utf-8' },
  metadata: { capitalGoodsInOutcome: { state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02', http: 400, bytes: 90,
    observedAt: '2026-12-03T14:30:25.595Z', evidence: { state: 'COMPLETE', format: 'JSON', contentType: 'application/json' } } } };
const elements = (tree: any): any[] => !tree || typeof tree !== 'object' ? []
  : Array.isArray(tree) ? tree.flatMap(elements) : [tree, ...elements(tree.props?.children)];

test('Capital Goods IN uses producer FAILED and response fields while preserving the frozen request', () => {
  const original = cgLog.insw_request_payload;
  const view = render({ 1: false, 15: true, 16: '11', 17: cgLog });
  const pres = elements(view.tree).filter(e => e.type === 'pre').map(e => e.props.children);
  expect(JSON.parse(pres[0])).toEqual(cgBody); expect(pres[0]).toContain('\n');
  expect(JSON.parse(pres[1])).toEqual(cgLog.insw_response);
  expect(view.text).toContain('Validasi dokumen');
  expect(view.text).toContain('UNRECOGNIZED_CODE_02'); expect(view.text).toContain('httpStatus');
  expect(view.text).toContain('Failed'); expect(view.text).toContain('remote receipt may still need verification'); expect(view.html).not.toContain('<script>synthetic</script>');
  expect(cgLog.insw_request_payload).toBe(original);
});

test('Capital Goods IN request copy and large request download both use formatted objects without changing evidence', async () => {
  let copied = ''; let downloaded: Blob | undefined;
  const globals = { navigator: { clipboard: { writeText: async (s: string) => { copied = s; } } }, setTimeout: () => 0,
    Blob, URL: { createObjectURL: (blob: Blob) => { downloaded = blob; return 'blob:offline'; }, revokeObjectURL() {} },
    document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } } };
  const small = render({ 1: false, 15: true, 16: '11', 17: cgLog }, 'insw', globals);
  elements(small.tree).find(e => e.props?.['aria-label'] === 'Copy request payload').props.onClick();
  expect(JSON.parse(copied)).toEqual(cgBody); expect(copied).toContain('\n');
  const body = { data: [{ dokumenKegiatan: [{ barangTransaksi: Array.from({ length: 101 }, () => ({ kdBarang: 'SYNTHETIC' })) }] }] };
  const original = JSON.stringify(body);
  const large = render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, insw_request_payload: original } }, 'insw', globals);
  elements(large.tree).find(e => e.props?.children === 'Download JSON Payload').props.onClick();
  expect(JSON.parse(await downloaded!.text())).toEqual(body); expect(await downloaded!.text()).toContain('\n');
  expect(original).toBe(JSON.stringify(body));
});

test('normalization supports frozen OUT bytes, preserves malformed/scalar text and ordinary paths', () => {
  for (const raw of ['{"data":', '<script>text</script>', 'null', 'false']) {
    const view = render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, insw_request_payload: raw } });
    expect(elements(view.tree).find(e => e.type === 'pre').props.children).toBe(JSON.stringify(raw, null, 2));
    expect(view.html).not.toContain('<script>text</script>');
  }
  for (const type of ['incoming', 'scrap_in', 'capital_goods_out']) {
    const view = render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, transaction_type: type } });
    expect(elements(view.tree).find(e => e.type === 'pre').props.children).toBe(JSON.stringify(type === 'capital_goods_out' ? JSON.parse(cgLog.insw_request_payload as string) : cgLog.insw_request_payload, null, 2));
    expect(view.text).not.toContain('INSW Message');
  }
});

test('existing response renderer preserves malformed content and absent historical evidence safely', () => {
  for (const response of [{ rawResponse: '{"message":', httpStatus: 400 }, { data: null, httpStatus: 400 }, { data: false, httpStatus: 400 }]) {
    const view = render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, insw_response: response } });
    expect(JSON.parse(elements(view.tree).filter(e => e.type === 'pre')[1].props.children)).toEqual(response);
  }
  const historical = render({ 1: false, 15: true, 16: '149765', 17: { ...cgLog, id: '149765', insw_status: 'UNKNOWN', metadata: {}, insw_response: { state: 'UNKNOWN', code: 'UNRECOGNIZED_CODE_02', http: 400, bytes: 61 } } });
  expect(historical.text).not.toContain('Data belum diproses.'); expect(historical.text).not.toContain('Validasi dokumen');
  expect(historical.text).toContain('On Hold');
  expect(() => render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, insw_response: null } })).not.toThrow();
});

test('rendered history shows readable chronology and explicit persisted provenance', () => {
  const view = render({ 1: false, 15: true, 16: '11', 17: log });
  expect(view.text).not.toContain('retry index');
  expect(view.text).not.toContain('SOURCE_COMMIT');
  expect(view.text.indexOf('Transmission 1')).toBeLessThan(view.text.indexOf('Transmission 2'));
  expect(view.text.indexOf('Transmission 2')).toBeLessThan(view.text.indexOf('Transmission 3'));
  expect(view.text).not.toContain('Policy snapshot');
  expect(view.text.match(/Simulated remote rejection/g)).toHaveLength(1);
  expect(view.text).toContain('Actual INSW TEST response');
  expect(view.text).toContain('HTTP 503');
  expect(view.text).toContain('November-26');
});

for (const status of ['READY', 'CLAIMED', 'FAILED', 'SUCCEEDED', 'HELD']) {
  test(`rendered ${status} state remains separate from historical FAILED; server flag controls RESEND`, () => {
    const row = { ...log, current_queue: { ...q, status, hold_reason: status === 'HELD' ? 'DELIVERY_UNKNOWN' : null } };
    const view = render({ 0: [row], 1: false });
    expect(view.text).toContain(({ READY: 'Retry', CLAIMED: 'Sending', FAILED: 'Failed', SUCCEEDED: 'Success', HELD: 'On Hold' } as Record<string, string>)[status]);
    expect(view.text).toContain('Failed');
    expect(view.html).toContain('aria-label="View details for log 11"');
    expect(view.html).toContain('aria-label="Refresh INSW logs"');
    expect(view.html).not.toContain('aria-label="Manual Resend"');
    if (status === 'HELD') expect(view.text).toContain('confirm receipt before sending again');
  });
}

test('server-eligible row offers RESEND with concise failure guidance', () => {
  const view = render({ 0: [{ ...log, can_resend: true, current_queue: { ...q, retry_index: 0, max_auto_retry_snapshot: 0, attempts_started: 1 } }], 1: false });
  expect(view.html).toContain('aria-label="Manual Resend"');
  expect(view.text).toContain('Review the error before using Resend');
});

for (const message of ['data barang 0471A11000PR tidak ada',
  'Atas nomor dokumen kegiatan DOC sudah pernah dikirim', 'API rate limit exceeded']) {
  test(`reviewed recorded error is literal in list and detail: ${message}`, () => {
    const row = { ...log, insw_error: message, current_queue: { ...q, error_message: 'MISSING_ITEM_VALIDATION' } };
    const list = render({ 0: [row], 1: false });
    const detail = render({ 1: false, 15: true, 16: '11', 17: row });
    expect(list.text).toContain(`Recorded error: ${message}`);
    expect(detail.text).toContain(`Recorded error: ${message}`);
    expect(detail.text).toContain(message);
    expect(list.text).toContain('Failed');
    expect(list.text).not.toContain('MISSING_ITEM_VALIDATION');
  });
}

for (const message of ['<script>secret-token</script>', '{"token":"secret-token"}',
  'Atas nomor dokumen kegiatan ' + 'X'.repeat(501) + ' sudah pernah dikirim', 'unreviewed technical secret-token']) {
  test(`untrusted list error is summarized: ${message.slice(0, 40)}`, () => {
    const view = render({ 0: [{ ...log, insw_error: message }], 1: false });
    expect(view.text).toContain('Recorded error: Transmission could not be completed.');
    expect(view.html).not.toContain(message);
    expect(view.html).not.toContain('secret-token');
  });
}

test('historical error stays attached to selected attempt after current cycle succeeds; queue fallback remains safe', () => {
  const message = 'data barang ITEM tidak ada';
  const row = { ...log, insw_error: message, current_queue: { ...q, status: 'SUCCEEDED', latest_log_id: '12' } };
  const view = render({ 0: [row], 1: false });
  expect(view.text).toContain('Success');
  expect(view.text).toContain('Failed');
  expect(view.text).toContain(`Recorded error: ${message}`);
  expect(view.text).toContain('View latest transmission');
  const fallback = render({ 0: [{ ...log, current_queue: { ...q, error_message: '<html>secret-token</html>' } }], 1: false });
  expect(fallback.text).toContain('Review the recorded error with support');
  expect(fallback.html).not.toContain('secret-token');
});

test('linked identity conflict shows On Hold in list and detail without changing the recorded Failed result', () => {
  const row = { ...log, current_queue: { ...q, status: 'SUCCEEDED', stable_reference_conflict: true } };
  for (const view of [render({ 0: [row], 1: false }), render({ 1: false, 15: true, 16: '11', 17: row })]) {
    expect(view.text).toContain('On Hold');
    expect(view.text).toContain('Conflicting queue identities');
    expect(view.text).toContain('Failed');
    expect(view.text).not.toContain('successful response is recorded for the current cycle');
  }
});

test('detail loading, failure/retry and empty history have visible feedback', () => {
  expect(render({ 15: true, 18: true }).html).toContain('role="progressbar"');
  // Last useState slot is the newly appended detail error state.
  const error = render({ 15: true, 34: 'Fixture detail unavailable' });
  expect(error.text).toContain('Fixture detail unavailable');
  expect(error.text).toContain('Retry');
  expect(render({ 15: true, 16: '11', 17: { ...log, attempt_history: { entries: [], truncated: false } } }).text).toContain('No transmissions recorded yet');
  expect(render({ 1: false }).text).toContain('No data available');
});


test('Resolved latest row reads Success (by resolved), earlier rows keep Failed; detail shows actor/time/notes and historical conflict', () => {
  const row = { ...log, current_queue: { ...q, stable_reference_conflict: true,
    resolution: { resolved_by: 'Admin identity', resolved_at: '2026-11-11T01:00:00Z', notes: 'Externally reconciled <script>text</script>' } } };
  const list = render({ 0: [row], 1: false });
  expect(list.text).toContain('Resolved');
  expect(list.text).toContain('Success (by resolved)');
  expect(list.html).toContain('does not confirm receipt by INSW');
  expect(list.text).not.toContain('Externally reconciled');
  const earlier = render({ 0: [{ ...row, id: '10' }], 1: false });
  expect(earlier.text).toContain('Failed');
  expect(earlier.text).not.toContain('Success (by resolved)');
  expect(presentation.recordedResult({ ...row, current_queue: { ...row.current_queue, resolution: null } } as any).label).toBe('Failed');
  expect(presentation.recordedResult({ id: 'queue:q', insw_status: 'NO_ATTEMPT_LOG', current_queue: { ...row.current_queue, latest_log_id: null } } as any).label).toBe('Success (by resolved)');
  const detail = render({ 1: false, 15: true, 16: '11', 17: row });
  for (const text of ['Resolved By', 'Admin identity', 'Resolved At', 'Resolution Notes', 'Externally reconciled', 'Historical queue state', 'Conflicting queue identities']) expect(detail.text).toContain(text);
  expect(detail.html).not.toContain('<script>text</script>');
  expect(detail.text).not.toContain('Confirm resolution');
});

function renderResolveControl(role: string, values: unknown[] = [true, '', false, null]) {
  let index = 0;
  const hooks = { ...React, useState: () => [values[index++], () => {}], useRef: () => ({ current: false }) };
  const imports: any = { react: hooks, 'react/jsx-runtime': require('react/jsx-runtime'),
    'next-auth/react': { useSession: () => ({ data: { user: { role } } }) }, dayjs, '@mui/icons-material': require('@mui/icons-material'),
    '@mui/material': { ...mui, Dialog: ({ open, children }: any) => open ? React.createElement('section', null, children) : null } };
  const exports: any = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('app/components/AdminResolve.tsx', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText, { exports, require: (name: string) => imports[name] });
  const html = renderToStaticMarkup(React.createElement(exports.AdminResolve, { queueId: 'exact-queue', eligible: true, onResolved: async () => {} }));
  return { html, text: html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, '') };
}

test('Admin Resolve dialog renders required bounded notes and explicit no-receipt/no-resend confirmation', () => {
  const view = renderResolveControl('ADMIN');
  expect(view.text).toContain('exact-queue');
  expect(view.text).toContain('This records an administrative resolution only. It does not confirm successful receipt by INSW and does not resend the transaction.');
  expect(view.html).toContain('maxLength="2000"');
  expect(view.html).toContain('required');
  expect(view.html).toMatch(/<button[^>]*disabled[^>]*>Confirm resolution<\/button>/);
  expect(view.html).toMatch(/<button[^>]*MuiButton-contained[^>]*>.*Resolve<\/button>/); // filled, clearly clickable
});

test('Shared Resolve control hides action from non-Admins and disables submission during save', () => {
  expect(renderResolveControl('USER').html).toBe('');
  expect(renderResolveControl('SUPER_ADMIN').html).toBe('');
  const saving = renderResolveControl('ADMIN', [true, 'Checked externally', true, null]);
  expect(saving.html).toMatch(/<button[^>]*disabled[^>]*>Saving…<\/button>/);
});


test('WMS list/detail use shared Resolve control and resolution details without rewriting WMS SUCCESS', () => {
  const row = { id: '1', action: 'WMS_PROCESS_INCOMING_GOODS', wms_id: 'DOC', company_code: 1370,
    transmission_status: 'SUCCESS', summary: 'Accepted locally', created_at: '2026-11-11T01:00:00Z', expires_at: '2026-12-11T01:00:00Z',
    insw: { label: 'Failed', operationalLabel: 'Failed', queueId: 'exact-queue', canResolve: true, explanation: 'Failed externally' } };
  const eligible = render({ 0: [row], 3: false }, 'wms');
  expect(eligible.text).toContain('Resolve'); expect(eligible.text).toContain('SUCCESS');
  const resolved = { ...row, insw: { ...row.insw, label: 'Resolved', operationalLabel: 'Resolved', canResolve: false,
    resolution: { resolved_by: 'Admin identity', resolved_at: '2026-11-11T01:00:00Z', notes: 'Externally reconciled' } } };
  const list = render({ 0: [resolved], 3: false }, 'wms');
  expect(list.text).toContain('Resolved'); expect(list.text).toContain('SUCCESS'); expect(list.text).not.toContain('Externally reconciled');
  const detail = render({ 3: false, 13: true, 14: resolved }, 'wms');
  for (const text of ['Resolved By', 'Resolved At', 'Resolution Notes', 'Admin identity', 'Externally reconciled']) expect(detail.text).toContain(text);
});

for (const [reason, commitment, enabled] of [['', false, false], ['reviewed', false, false], ['', true, false], ['reviewed', true, true]] as const) {
  test(`Resend confirmation requires reason and risk acknowledgement: ${reason}/${commitment}`, () => {
    const view = render({ 1: false, 27: true, 28: reason, 29: commitment });
    expect(view.text).toContain('Reason for Resending');
    expect(view.text).toContain('INSW may have already processed the transaction');
    const button = view.html.match(/<button[^>]*>Confirm Resend<\/button>/)?.[0];
    expect(button).toBeTruthy();
    expect(button!.includes('disabled')).toBe(!enabled);
  });
}

for (const can_resend of [false, true]) test(`HELD list/detail respect backend supersession eligibility: ${can_resend}`, () => {
  const row = { ...log, can_resend, current_queue: { ...q, status: 'HELD', delivery_state: 'POSSIBLY_STARTED',
    hold_reason: 'DELIVERY_UNKNOWN', error_message: 'MISSING_ITEM_VALIDATION' } };
  for (const view of [render({ 0: [row], 1: false }), render({ 1: false, 15: true, 16: '11', 17: row })]) {
    expect(view.text).toContain('On Hold');
    expect(view.text).toContain('Failed');
    if (can_resend) {
      expect(view.text).toContain('duplicate-processing risk');
      expect(view.text).not.toContain('ordinary Manual Resend is unavailable');
      expect(view.html).toContain('Manual Resend');
    } else expect(view.text).not.toContain('duplicate-processing risk');
  }
});

test('reported CG IN response shows Failed and observed HTTP fields through existing response and copy controls', async () => {
  const response = { code: '02', status: false, message: 'Data belum diproses.', httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json; charset=utf-8' };
  const fixture = { ...cgLog, insw_response: response, metadata: { capitalGoodsInOutcome: {
    ...cgLog.metadata.capitalGoodsInOutcome, evidence: { state: 'COMPLETE', format: 'JSON', contentType: 'application/json; charset=utf-8', statusText: 'Bad Request' },
  } } };
  let copied = '';
  const view = render({ 1: false, 15: true, 16: '11', 17: fixture }, 'insw', {
    navigator: { clipboard: { writeText: async (s: string) => { copied = s; } } }, setTimeout: () => 0,
  });
  expect(view.text).toContain('Failed'); expect(view.text).not.toContain('Not Recorded');
  const list = render({ 0: [fixture], 1: false });
  expect(list.text).toContain('Failed'); expect(list.html).not.toContain('Manual Resend');
  expect(view.text).toContain(response.message); expect(view.text).toContain('remote receipt may still need verification');
  expect(view.html).not.toContain('Manual Resend');
  const rendered = JSON.parse(elements(view.tree).filter(e => e.type === 'pre')[1].props.children);
  expect(rendered).toEqual(response);
  expect(view.text).toContain('httpStatus'); expect(view.text).toContain('Bad Request');
  expect(view.text).toContain('application/json; charset=utf-8');
  await elements(view.tree).find(e => e.props?.['aria-label'] === 'Copy INSW response').props.onClick();
  expect(JSON.parse(copied)).toEqual(rendered); expect(fixture.insw_response).toEqual(response);
});

test('existing detail shows conflicting provider fields inside data and observed HTTP metadata', () => {
  const provider = { ...cgLog.insw_response, httpStatus: 999, httpStatusText: 'provider value' };
  const response = { data: provider, httpStatus: 400, httpStatusText: 'Bad Request', contentType: 'application/json; charset=utf-8' };
  const view = render({ 1: false, 15: true, 16: '11', 17: { ...cgLog, insw_response: response } });
  expect(JSON.parse(elements(view.tree).filter(e => e.type === 'pre')[1].props.children)).toEqual(response);
  expect(view.text).toContain('provider value'); expect(view.text).toContain('Bad Request');
});
