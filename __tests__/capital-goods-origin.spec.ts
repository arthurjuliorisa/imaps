import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { z } from 'zod';
import ExcelJS from 'exceljs';

// Reuse the nearby transpiled-route harness, with a closed import table and a
// synthetic process per fixture. No application auth, database, provider, env
// files, global process mutation, generated files, or fallback require.
function load(path: string, imports: Record<string, any>, env: Record<string, string> = {}) {
  const exports: any = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText, {
    exports, require(name: string) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name} in ${path}`); return imports[name]; },
    process: { env }, URL, Request, Response, Buffer, Date, Set, Map, Error, SyntaxError, console: { error() {} },
  }, { filename: path });
  return exports;
}
const source = (path: string) => readFileSync(path, 'utf8');
const publicOrigin = 'https://public.example:13443';
const root = 'app/api/customs/';
const incoming = 'capital-goods-incoming/';
const outgoing = 'capital-goods-transactions/';
const scope = { company: 1370, id: 7, date: '2026-12-06', reference: 'FI-1370-261206-001' };
const workflow = 'LOCAL_CAPITAL_GOODS_OUT_V1';
const context = { params: Promise.resolve({ id: '7' }) };
function fixture(config: Record<string, string> = {}) {
  const env = { NEXTAUTH_URL: publicOrigin + '/api/auth', ALLOWED_ORIGINS: 'https://additional.example/app,http://localhost:3000/path',
    CG_IN_CUTOVER_VERIFIED: 'guards-drained-history-acl-uat', CG_IN_ENABLED_COMPANIES: '1370', ...config };
  const state = { authenticated: true, user: { id: 'offline', role: 'USER', companyCode: '1370' } as any,
    grants: { canView: true, canCreate: true, canEdit: true, canDelete: true, canSend: true }, authCalls: 0, menuCalls: 0 };
  const checkAuth = async () => { state.authCalls++; return { authenticated: state.authenticated, session: { user: state.user }, response: Response.json({}, { status: 401 }) }; };
  const contracts = load('lib/capital-goods-incoming/contracts.ts', {});
  const errors = load('lib/capital-goods-incoming/error-response.ts', {
    './contracts': contracts, 'node:crypto': { randomUUID: () => 'offline-diagnostic' },
  });
  const auth = load('lib/capital-goods-incoming/auth.ts', {
    '../api-auth': { checkAuth }, '../menu-auth': { resolveMenuGrants: async () => { state.menuCalls++; return state.grants; } },
    '../security/request-origin': load('lib/security/request-origin.ts', {}, env), './contracts': contracts, './error-response': errors,
  }, env);
  const outContracts = load('lib/capital-goods-outgoing/contracts.ts', {
    '../capital-goods-incoming/contracts': contracts, '../capital-goods-incoming/auth': auth,
  });
  const request = (origin: string | null = publicOrigin, init: RequestInit = {}, url = 'http://127.0.0.1:3000/api/offline') => new Request(url, {
    method: 'POST', ...init, headers: { ...(origin === null ? {} : { Origin: origin }), 'Sec-Fetch-Site': 'same-origin', ...init.headers },
  });
  return { env, state, auth, contracts, outContracts, checkAuth, request };
}
function rejectsOrigin(h: ReturnType<typeof fixture>, request: Request) {
  assert.throws(() => h.auth.assertOrigin(request), (error: any) => error.code === 'INVALID_ORIGIN' && error.status === 403);
}

test('configured public HTTPS, normalized paths/ports, additive origins and configured localhost ignore internal URL', () => {
  const h = fixture();
  for (const origin of [publicOrigin, 'https://additional.example', 'http://localhost:3000']) h.auth.assertOrigin(h.request(origin));
  const normalized = fixture({ NEXTAUTH_URL: 'https://PUBLIC.example:443/api/auth', ALLOWED_ORIGINS: ' https://OTHER.example:14443/path, https://third.example:443/path ' });
  for (const origin of ['https://public.example', 'https://other.example:14443', 'https://third.example']) normalized.auth.assertOrigin(normalized.request(origin));
  const malformedApp = fixture({ NEXTAUTH_URL: 'not-a-url' });
  malformedApp.auth.assertOrigin(malformedApp.request('https://additional.example'));
  rejectsOrigin(malformedApp, malformedApp.request(publicOrigin));
});

for (const origin of [null, '', 'null', 'not-a-url', 'https://public.example:13443/',
  'https://public.example:13443/path', 'https://PUBLIC.example:13443', 'https://public.example:13443?x=1',
  'https://public.example:13443#x', 'https://user@public.example:13443', 'https://public.example:13443, https://evil.example',
  'https://public.example:13443.evil.example', 'https://public.example.evil.example:13443',
  'http://public.example:13443', 'https://public.example', 'https://public.example:14443',
  'https://public.example:013443', 'http://localhost:3001', 'https://localhost:3000', 'http://127.0.0.1:3000',
  'ftp://public.example:13443', 'file:///', 'data:text/plain,hello']) {
  test(`strict origin rejects ${JSON.stringify(origin)}`, () => { const h = fixture(); rejectsOrigin(h, h.request(origin)); });
}

test('cross-site metadata and URL/Host/forwarded claims cannot establish configured trust, even in development', () => {
  const h = fixture();
  rejectsOrigin(h, h.request(publicOrigin, { headers: { 'Sec-Fetch-Site': 'cross-site' } }));
  for (const phase of ['development', 'production']) {
    const empty = fixture({ NEXTAUTH_URL: '', ALLOWED_ORIGINS: '', ALLOWED_HOSTS: 'forged.example,localhost', AUTH_TRUST_HOST: 'true', NODE_ENV: phase });
    for (const origin of ['https://forged.example', 'http://localhost:3000']) rejectsOrigin(empty, empty.request(origin, { headers: {
      Host: new URL(origin).host, 'X-Forwarded-Host': new URL(origin).host, 'X-Forwarded-Proto': new URL(origin).protocol.slice(0, -1),
      Forwarded: `host=${new URL(origin).host};proto=https`,
    } }, origin + '/api/offline'));
  }
});

test('real authorize preserves Origin-first ordering, session, company, view and command grants', async () => {
  const h = fixture();
  await assert.rejects(h.auth.authorize(h.request('https://evil.example'), 'create'), /INVALID_ORIGIN/);
  assert.equal(h.state.authCalls, 0);
  h.state.authenticated = false;
  await assert.rejects(h.auth.authorize(h.request(), 'create'), /UNAUTHORIZED/);
  h.state.authenticated = true; h.state.user.id = '';
  await assert.rejects(h.auth.authorize(h.request(), 'create'), /UNAUTHORIZED/);
  h.state.user.id = 'offline';
  for (const company of [null, '9999', '1370.5']) {
    h.state.user.companyCode = company;
    await assert.rejects(h.auth.authorize(h.request(), 'create'), /COMPANY_REQUIRED/);
  }
  h.state.user.companyCode = '1370';
  for (const action of ['view', 'create', 'edit', 'delete', 'submit', 'send']) {
    h.state.grants = { canView: false, canCreate: true, canEdit: true, canDelete: true, canSend: true };
    await assert.rejects(h.auth.authorize(h.request(), action), /FORBIDDEN/);
  }
  for (const action of ['create', 'edit', 'delete', 'submit', 'send']) {
    h.state.grants = { canView: true, canCreate: !['create', 'submit'].includes(action), canEdit: action !== 'edit', canDelete: action !== 'delete', canSend: action !== 'send' };
    await assert.rejects(h.auth.authorize(h.request(), action), /FORBIDDEN/);
  }
  for (const role of ['ADMIN', 'SUPER_ADMIN']) {
    h.state.user.role = role;
    assert.equal((await h.auth.authorize(h.request(), 'send')).company, 1370);
  }
  h.state.user.role = 'USER'; h.state.grants = { canView: true, canCreate: true, canEdit: true, canDelete: true, canSend: true };
  assert.equal((await h.auth.authorize(h.request(null, { method: 'GET' }), 'view')).company, 1370);
});

const inPaths = ['route.ts', '[id]/route.ts', 'import/preview/route.ts', 'import/confirm/route.ts', 'status/route.ts',
  'preview-reference/route.ts', '[id]/stock-retry/route.ts', '[id]/submit/route.ts', '[id]/send/route.ts'];
const outPaths = [outgoing + 'out/route.ts', outgoing + '[id]/route.ts', 'import-ceisa-excel/route.ts',
  outgoing + 'out/status/route.ts', outgoing + 'out/[id]/submit/route.ts', outgoing + 'out/[id]/send/route.ts'];
test('all 15 target route modules retain shared authorization and managed selectors', () => {
  for (const path of inPaths) {
    const code = source(root + incoming + path);
    assert.match(code, /import \{[^}]*authorize[^}]*\} from '@\/lib\/capital-goods-incoming\/auth'/);
    assert.match(code, /await authorize\(request,/);
  }
  for (const path of outPaths) {
    const code = source(root + path);
    assert.match(code, /import \{[^}]*authorize[^}]*\} from '@\/lib\/capital-goods-outgoing\/contracts'/);
    assert.match(code, /await authorize\(request,/);
  }
  assert.match(source('lib/capital-goods-outgoing/contracts.ts'), /export \{ authorize \} from '\.\.\/capital-goods-incoming\/auth'/);
  assert.match(source(root + outgoing + 'out/route.ts'), /managed = body.workflow === localWorkflow/);
  assert.match(source(root + outgoing + '[id]/route.ts'), /const actor = control \? await authorize\(request, 'edit'\) : undefined/);
  assert.match(source(root + 'import-ceisa-excel/route.ts'), /managed = transactionType === 'CAPITAL_GOODS' && direction === 'OUT' && formData.get\('workflow'\) === localWorkflow/);
});

test('IN manual Save/Edit and both status handlers execute with real shared authorization and closed business doubles', async () => {
  const h = fixture(); const calls: string[] = [];
  const business = (name: string, value: any) => async (_db: any, actor: any, ...args: any[]) => {
    assert.equal(actor.company, 1370); calls.push(name);
    if (name === 'edit') { assert.deepEqual(JSON.parse(JSON.stringify(args[0])), scope); assert.equal(args[1], 2); }
    return value;
  };
  const imports = {
    '@/lib/prisma': { prisma: {} }, '@/lib/capital-goods-incoming/auth': h.auth,
    '@/lib/capital-goods-incoming/contracts': h.contracts, '@/lib/capital-goods-outgoing/contracts': h.outContracts,
    '@/lib/capital-goods-incoming/lifecycle': { saveManualReceipt: business('save', [scope]), editReceipt: business('edit', { version: 3, changed: true }) },
    '@/lib/capital-goods-incoming/stock': { stockContinuationDeadline: () => 42, processSavedStock: async () => ({ state: 'COMPLETE', remaining: 0 }) },
    '@/lib/capital-goods-incoming/status': { statusBatch: business('in-status', { receipts: [] }) },
    '@/lib/capital-goods-outgoing/status': { statusBatch: business('out-status', { receipts: [] }) },
  };
  for (const [path, method, body, status] of [
    [incoming + 'route.ts', 'POST', { incoming_date: scope.date }, 201],
    [incoming + '[id]/route.ts', 'PATCH', { incoming_date: scope.date, reference: scope.reference, version: 2, receipt: {} }, 200],
    [incoming + 'status/route.ts', 'POST', { tuples: [{ id: 7, incoming_date: scope.date, reference: scope.reference }] }, 200],
    [outgoing + 'out/status/route.ts', 'POST', { tuples: [{ id: 7, outgoing_date: scope.date, reference: scope.reference }] }, 200],
  ] as const) {
    const route = load(root + path, imports);
    const run = (origin: string) => route[method](h.request(origin, { method, body: JSON.stringify(body) }), context);
    const denied = await run('https://evil.example'); assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'INVALID_ORIGIN');
    const before = calls.length; assert.equal((await run(publicOrigin)).status, status); assert.equal(calls.length, before + 1);
  }
  assert.deepEqual(calls, ['save', 'edit', 'in-status', 'out-status']);
});

test('binary XLSX Preview/Confirm execute real body parsers and guard; workbook processing stays doubled', async () => {
  const h = fixture();
  const excel = load('lib/capital-goods-incoming/excel.ts', {
    exceljs: ExcelJS, jszip: {}, saxes: {}, 'node:zlib': {}, 'node:stream': {}, unzipper: {},
    './contracts': h.contracts, './validation': {}, './namespace': {}, './repository': {}, './lifecycle': {}, './send': {},
  });
  const book = new ExcelJS.Workbook(); book.addWorksheet('data').addRow(['offline']);
  const workbook = Buffer.from(await book.xlsx.writeBuffer());
  const reviewed = { workbookHash: 'offline-hash', groups: [{ group: 'one', reference: scope.reference }] };
  const json = Buffer.from(JSON.stringify(reviewed)); const length = Buffer.alloc(4); length.writeUInt32BE(json.length);
  const calls: string[] = [];
  for (const phase of ['preview', 'confirm']) {
    const route = load(root + incoming + `import/${phase}/route.ts`, {
      '@/lib/prisma': { prisma: {} }, '@/lib/capital-goods-incoming/auth': h.auth,
      '@/lib/capital-goods-incoming/excel': { workbookRequest: excel.workbookRequest, confirmWorkbookRequest: excel.confirmWorkbookRequest,
        previewWorkbook: async (_: any, actor: any, bytes: Buffer) => { assert.equal(actor.company, 1370); assert.deepEqual(bytes, workbook); calls.push('preview'); return { receipts: [] }; },
        confirmWorkbook: async (_: any, actor: any, bytes: Buffer, review: any) => { assert.equal(actor.company, 1370); assert.deepEqual(bytes, workbook); assert.equal(JSON.stringify(review), JSON.stringify(reviewed)); calls.push('confirm'); return { receipts: [] }; },
      },
    });
    const body = phase === 'preview' ? workbook : Buffer.concat([length, json, workbook]);
    const run = (origin: string) => route.POST(h.request(origin, { body, headers: { 'Content-Type': 'application/octet-stream' } }));
    assert.equal((await run('https://evil.example')).status, 403);
    assert.equal((await run(publicOrigin)).status, 200);
  }
  assert.deepEqual(calls, ['preview', 'confirm']);
});

// Mixed legacy/managed OUT routes are exercised through their real selectors
// and real guard, stopping at a deterministic post-authorization boundary. No
// business transaction or provider runs; lifecycle/stock tests live nearby.
function outHarness(h: ReturnType<typeof fixture>) {
  const state = { companyReads: 0, control: { version: 2, lock_kind: null as string | null, send_state: 'NONE' }, controlled: true };
  const imports: Record<string, any> = {
    'next/server': { NextResponse: Response }, zod: { z }, '@prisma/client': { Prisma: {} },
    '@/lib/prisma': { prisma: {
      companies: { findUnique: async () => { state.companyReads++; throw new h.contracts.ReceiptError('AFTER_ORIGIN', 418); } },
      outgoing_goods: { findFirst: async () => ({ items: [{ id: 11, qty: 1 }], outgoing_date: new Date(scope.date) }) },
      $queryRaw: async () => state.controlled ? [state.control] : [],
    } },
    '@/lib/api-auth': { checkAuth: h.checkAuth },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }) },
    '@/lib/capital-goods-outgoing/contracts': h.outContracts,
    '@/lib/capital-goods-outgoing/repository': { localWorkflow: workflow },
    '@/lib/capital-goods-outgoing/stock': {}, '@/lib/capital-goods-outgoing/reference': {},
    '@/lib/capital-goods-outgoing/lifecycle': {}, '@/lib/utils/stock-checker': {}, '@/lib/log-activity': {},
    '@/lib/services/insw-service.factory': {}, '@/lib/validators/constants/customs-document-types': { OUTGOING_CUSTOMS_TYPES: [] },
    '@/lib/scrap-document-number': {}, '@/lib/ceisa40ExcelParser': {}, '@/lib/scrap-validation': {},
  };
  return { imports, state };
}

test('OUT managed Save and real multipart CEISA Import reach configured guard; unmanaged selectors stay separate', async () => {
  const h = fixture(); const f = outHarness(h);
  for (const kind of ['save', 'import']) {
    const route = load(root + (kind === 'save' ? outgoing + 'out/route.ts' : 'import-ceisa-excel/route.ts'), f.imports);
    const run = (origin: string, managed = true) => {
      let body: string | FormData;
      if (kind === 'save') body = JSON.stringify({ workflow: managed ? workflow : undefined });
      else {
        body = new FormData(); body.set('transactionType', 'CAPITAL_GOODS'); body.set('direction', 'OUT');
        if (managed) body.set('workflow', workflow);
        body.set('file', new Blob(['offline']), 'offline.xlsx');
        // Unmanaged request stops safely at the existing missing-file check.
        if (!managed) body.delete('file');
      }
      return route.POST(h.request(origin, { body }));
    };
    const denied = await run('https://evil.example'); assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'INVALID_ORIGIN');
    const before = f.state.companyReads;
    const accepted = await run(publicOrigin); assert.equal(accepted.status, 418); assert.equal((await accepted.json()).code, 'AFTER_ORIGIN');
    assert.equal(f.state.companyReads, before + 1);
    assert.equal((await run('https://evil.example', false)).status, 400);
    assert.equal(f.state.companyReads, before + 1);
  }
});

test('OUT exact-child Edit retains control selection, version and lock rejection after real guard', async () => {
  const h = fixture(); const f = outHarness(h);
  const route = load(root + outgoing + '[id]/route.ts', { ...f.imports, '@/lib/capital-goods-delete/service': {} });
  const run = (origin: string, version = 2) => route.PUT(h.request(origin, { method: 'PUT', body: JSON.stringify({ qty: 1, version, itemId: 999 }) }), { params: Promise.resolve({ id: 'OUT-7-child' }) });
  const denied = await run('https://evil.example'); assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'INVALID_ORIGIN');
  const exact = await run(publicOrigin); assert.equal(exact.status, 400); assert.equal((await exact.json()).code, 'EXACT_CHILD_REQUIRED');
  const stale = await run(publicOrigin, 1); assert.equal(stale.status, 409); assert.equal((await stale.json()).code, 'EDIT_NOT_ALLOWED');
  f.state.control.lock_kind = 'SEZ'; assert.equal((await run(publicOrigin)).status, 409);
  f.state.control.lock_kind = null; f.state.control.send_state = 'FROZEN'; assert.equal((await run(publicOrigin)).status, 409);
});
