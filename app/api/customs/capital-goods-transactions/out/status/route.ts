import { prisma } from '@/lib/prisma';
import { authorize, errorResponse, fail, scopeFrom } from '@/lib/capital-goods-outgoing/contracts';
import { statusBatch } from '@/lib/capital-goods-outgoing/status';
export async function POST(request: Request) {
  try {
    const actor = await authorize(request, 'view'); const { tuples } = await request.json();
    if (!Array.isArray(tuples) || tuples.length > 100) fail('BATCH_LIMIT', 400);
    return Response.json(await statusBatch(prisma, actor, tuples.map(t => scopeFrom(actor.company, String(t.id), t))));
  } catch (error) { return errorResponse(error); }
}
