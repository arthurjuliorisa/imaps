import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { saveManualReceipt } from '@/lib/capital-goods-incoming/lifecycle';
import { processSavedStock, stockContinuationDeadline } from '@/lib/capital-goods-incoming/stock';
export async function POST(request: Request) {
  const deadline = stockContinuationDeadline();
  try { const actor = await authorize(request, 'create'); const value = await request.json();
    const [scope] = await saveManualReceipt(prisma, actor, value);
    const version = 1;
    const stock = await processSavedStock(prisma, scope, version, deadline, request.signal);
    return Response.json({ success: true, receipts: [{ ...scope, version, stock, ...(stock.state === 'PENDING' && actor.grants.canEdit ? { continueStock: true } : {}) }] }, { status: 201 });
  } catch (error) { return errorResponse(error, 'save'); }
}
