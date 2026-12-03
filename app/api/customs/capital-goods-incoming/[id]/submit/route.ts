import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { submitReceipt } from '@/lib/capital-goods-incoming/lifecycle';
import { scopeFrom, expectedVersion } from '@/lib/capital-goods-incoming/contracts';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { const actor = await authorize(request, 'submit'); const { id } = await context.params; const body = await request.json();
    const scope = scopeFrom(actor.company, id, body);
    return Response.json(await submitReceipt(prisma, actor, scope, expectedVersion(body.version)));
  } catch (error) { return errorResponse(error, '[id]/submit'); }
}
