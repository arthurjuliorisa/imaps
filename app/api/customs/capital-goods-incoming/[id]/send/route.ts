import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { sendReceipt } from '@/lib/capital-goods-incoming/send';
import { scopeFrom, expectedVersion } from '@/lib/capital-goods-incoming/contracts';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { const actor = await authorize(request, 'send'); const { id } = await context.params; const body = await request.json();
    const scope = scopeFrom(actor.company, id, body);
    return Response.json(await sendReceipt(prisma, actor, scope, expectedVersion(body.version)));
  } catch (error) { return errorResponse(error, '[id]/send'); }
}
