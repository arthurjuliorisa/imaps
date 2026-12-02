import type { Session } from 'next-auth';
import { checkAuth } from '../api-auth';
import { resolveMenuGrants } from '../menu-auth';
import { fail, ReceiptError, type Actor, type Grants } from './contracts';
export type Action = 'view' | 'create' | 'edit' | 'submit' | 'send';
export function allowed(g: Grants, action: Action): boolean {
  return g.canView && (action === 'view' || (action === 'create' ? g.canCreate : action === 'edit' ? g.canEdit : g.canCreate && g.canEdit));
}
export function gates(company: number, env: Record<string, string | undefined> = process.env) {
  const member = (key: string) => (env[key] ?? '').split(',').some(v => v === String(company));
  const verified = env.CG_IN_CUTOVER_VERIFIED === 'guards-drained-history-acl-uat';
  return { entry: verified && [1310, 1370, 1380].includes(company) && member('CG_IN_ENABLED_COMPANIES'),
    send: verified && [1370, 1380].includes(company) && member('CG_IN_ENABLED_COMPANIES') && member('CG_IN_SEND_ENABLED_COMPANIES') };
}
export function assertGate(company: number, send = false) {
  if (!(send ? gates(company).send : gates(company).entry)) fail('CAPITAL_GOODS_IN_DISABLED', 503);
}
export function assertOrigin(request: Request) {
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin || request.headers.get('sec-fetch-site') === 'cross-site') fail('INVALID_ORIGIN', 403);
}
export async function authorize(request: Request, action: Action): Promise<Actor> {
  if (request.method !== 'GET') assertOrigin(request);
  const auth = await checkAuth();
  if (!auth.authenticated) fail('UNAUTHORIZED', 401);
  const session = auth.session as Session;
  if (!session?.user?.id) fail('UNAUTHORIZED', 401);
  const company = Number(session.user.companyCode);
  if (!Number.isSafeInteger(company) || ![1310, 1370, 1380].includes(company)) fail('COMPANY_REQUIRED', 403);
  const grants = ['ADMIN', 'SUPER_ADMIN'].includes(session.user.role)
    ? { canView: true, canCreate: true, canEdit: true } : await resolveMenuGrants(session, '/customs/capital-goods-transactions');
  if (!allowed(grants, action)) fail('FORBIDDEN', 403);
  return { company, user: String(session.user.id), grants };
}
export function errorResponse(error: unknown): Response {
  return Response.json({ success: false, code: error instanceof ReceiptError ? error.code : 'REVIEW_REQUIRED' },
    { status: error instanceof ReceiptError ? error.status : 500 });
}
