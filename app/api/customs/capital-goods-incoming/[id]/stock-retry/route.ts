import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { recoverStock } from '@/lib/capital-goods-incoming/stock';
import { scopeFrom, expectedVersion } from '@/lib/capital-goods-incoming/contracts';
import { assertGate } from '@/lib/capital-goods-incoming/auth';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { const actor = await authorize(request, 'edit'); const { id } = await context.params; const body = await request.json();
    const scope = scopeFrom(actor.company, id, body);
    assertGate(actor.company);
    return Response.json(await recoverStock(prisma, scope, expectedVersion(body.version)));
  } catch (error) { return errorResponse(error, '[id]/stock-retry'); }
}
