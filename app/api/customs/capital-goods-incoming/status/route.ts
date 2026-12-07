import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { statusBatch } from '@/lib/capital-goods-incoming/status';
import { fail, scopeFrom } from '@/lib/capital-goods-incoming/contracts';
export async function POST(request: Request) {
  try { const actor = await authorize(request, 'view'); const { tuples } = await request.json();
    if (!Array.isArray(tuples) || tuples.length > 100) fail('BATCH_LIMIT', 400);
    const scopes = tuples.map((t: { id: unknown; incoming_date: unknown; reference: unknown }) => scopeFrom(actor.company, String(t.id), t));
    return Response.json(await statusBatch(prisma, actor, scopes));
  } catch (error) { return errorResponse(error, 'status'); }
}
