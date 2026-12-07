import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { recoverStock } from '@/lib/capital-goods-incoming/stock';
import { scopeFrom, expectedVersion, fail } from '@/lib/capital-goods-incoming/contracts';
import { assertGate } from '@/lib/capital-goods-incoming/auth';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try { const actor = await authorize(request, 'edit'); const { id } = await context.params; const body = await request.json();
    const scope = scopeFrom(actor.company, id, body);
    assertGate(actor.company);
    const remaining = body.expected_remaining;
    if (remaining !== undefined && (!Number.isSafeInteger(remaining) || remaining < 1 || remaining > 1000)) fail('STOCK_PROGRESS_CHANGED', 400);
    return Response.json(await recoverStock(prisma, scope, expectedVersion(body.version), remaining));
  } catch (error) { return errorResponse(error, '[id]/stock-retry'); }
}
