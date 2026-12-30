import type { Session } from 'next-auth';
import { checkAuth } from '../api-auth';
import { resolveMenuGrants } from '../menu-auth';
import { getAllowedOrigins } from '../security/request-origin';
import { fail, type Actor, type Grants } from './contracts';
export type Action = 'view' | 'create' | 'edit' | 'delete' | 'submit' | 'send';
export function allowed(g: Grants, action: Action): boolean {
  if (!g.canView) return false;
  switch (action) {
    case 'view': return true;
    case 'create': return g.canCreate;
    case 'edit': return g.canEdit;
    case 'delete': return g.canDelete;
    case 'send': return g.canSend;
    case 'submit': return g.canCreate && g.canEdit;
  }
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
  if (!origin || request.headers.get('sec-fetch-site') === 'cross-site') fail('INVALID_ORIGIN', 403);
  try {
    // Match Resolve/Cleanup/Recovery: only configured, serialized HTTP(S) origins
    // establish trust, independently of the internal URL or proxy headers.
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) fail('INVALID_ORIGIN', 403);
    if (getAllowedOrigins().has(origin)) return;
    if (process.env.NEXTAUTH_URL && origin === new URL(process.env.NEXTAUTH_URL).origin) return;
  } catch { fail('INVALID_ORIGIN', 403); }
  fail('INVALID_ORIGIN', 403);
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
    ? { canView: true, canCreate: true, canEdit: true, canDelete: true, canSend: true } : await resolveMenuGrants(session, '/customs/capital-goods-transactions');
  if (!allowed(grants, action)) fail('FORBIDDEN', 403);
  return { company, user: String(session.user.id), grants };
}
export { errorResponse } from './error-response';
