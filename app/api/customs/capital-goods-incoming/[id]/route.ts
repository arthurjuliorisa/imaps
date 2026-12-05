import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { scopeFrom, expectedVersion, fail } from '@/lib/capital-goods-incoming/contracts';
import { statusBatch } from '@/lib/capital-goods-incoming/status';
import { editReceipt } from '@/lib/capital-goods-incoming/lifecycle';
import { processSavedStock, stockContinuationDeadline } from '@/lib/capital-goods-incoming/stock';
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, context: Context) {
  try { const actor = await authorize(request, 'view'); const { id } = await context.params; const q = new URL(request.url).searchParams;
    const scope = scopeFrom(actor.company, id, { incoming_date: q.get('incoming_date'), reference: q.get('reference') });
    const result = await statusBatch(prisma, actor, [scope]); if (!result.receipts[0]?.owned) fail('NOT_LOCAL_RECEIPT', 404);
    return Response.json(result.receipts[0]);
  } catch (error) { return errorResponse(error, 'receipt-read'); }
}
export async function PATCH(request: Request, context: Context) {
  const deadline = stockContinuationDeadline();
  try { const actor = await authorize(request, 'edit'); const { id } = await context.params; const body = await request.json();
    const scope = scopeFrom(actor.company, id, body);
    const result = await editReceipt(prisma, actor, scope, expectedVersion(body.version), body.receipt);
    const stock = result.changed ? await processSavedStock(prisma, scope, result.version, deadline, request.signal) : { state: 'COMPLETE', remaining: 0 };
    return Response.json({ ...result, stock });
  } catch (error) { return errorResponse(error, 'edit'); }
}
