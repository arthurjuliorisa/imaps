import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { NextResponse } from 'next/server';

test('Scrap Send stops before any database or INSW work without the SEND grant', async () => {
  let grants = { canView: true, canSend: false }; let reached = 0;
  const imports: Record<string, unknown> = {
    'next/server': { NextResponse }, '@prisma/client': { Prisma: {} }, '@/lib/prisma': { prisma: {} },
    '@/lib/api-auth': { checkAuth: async () => ({ authenticated: true, session: { user: { id: 'u', role: 'USER' } } }) },
    '@/lib/menu-auth': { resolveOperatorGrants: async (_s: unknown, path: string) => { assert.equal(path, '/customs/scrap-transactions'); return grants; } },
    '@/lib/company-validation': { validateCompanyCode: () => ({ success: true, companyCode: 1370 }), validateSEZCompany: async () => { reached++; return { success: false, response: NextResponse.json({}, { status: 418 }) }; } },
    '@/lib/scrap-validation': {}, '@/lib/services/insw-transmission.service': {}, '@/lib/log-activity': {}, '@/lib/scrap-insw-finalization': {},
  };
  const exports: { POST?: (r: Request, c: unknown) => Promise<Response> } = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('app/api/customs/scrap-transactions/[id]/transmit-insw/route.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText,
    { exports, require: (name: string) => { assert.ok(name in imports, name); return imports[name]; }, console });
  const post = () => exports.POST!(new Request('https://offline.invalid', { method: 'POST' }), { params: Promise.resolve({ id: '1' }) });
  assert.equal((await post()).status, 403); assert.equal(reached, 0);
  grants = { canView: false, canSend: true }; assert.equal((await post()).status, 403); assert.equal(reached, 0);
  grants = { canView: true, canSend: true }; assert.equal((await post()).status, 418); assert.equal(reached, 1);
});
