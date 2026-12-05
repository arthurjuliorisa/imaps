import type { Session } from 'next-auth';
import { NextResponse } from 'next/server';
import { checkAuth } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { resolveQueue, ResolutionError } from '@/lib/insw-queue/admin-resolution';
import { getAllowedOrigins } from '@/lib/security/request-origin';

// Match Cleanup/Recovery's configured trust boundary. Proxy headers and the
// internal request URL cannot establish trust in a browser-facing origin.
function resolutionOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
    if (getAllowedOrigins().has(origin)) return true;
    return !!process.env.NEXTAUTH_URL && origin === new URL(process.env.NEXTAUTH_URL).origin;
  } catch { return false; }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await checkAuth();
  if (!auth.authenticated) return auth.response;
  const session = auth.session as Session | null;
  if (!session?.user || session.user.role !== 'ADMIN') {
    return NextResponse.json({ success: false, message: 'FORBIDDEN' }, { status: 403 });
  }
  if (!resolutionOriginAllowed(request.headers.get('origin')) || request.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json({ success: false, message: 'INVALID_ORIGIN' }, { status: 403 });
  }
  try {
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new ResolutionError('INVALID_REQUEST', 400);
    let body: unknown;
    try { body = await request.json(); } catch { throw new ResolutionError('INVALID_REQUEST', 400); }
    const { id } = await params;
    return NextResponse.json(await resolveQueue(prisma, session.user, id, body));
  } catch (error) {
    const known = error instanceof ResolutionError;
    return NextResponse.json({ success: false, message: known ? error.code : 'Resolution could not be recorded. Refresh and try again.' },
      { status: known ? error.status : 409 });
  }
}
