import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { saveManualReceipt } from '@/lib/capital-goods-incoming/lifecycle';
export async function POST(request: Request) {
  try { const actor = await authorize(request, 'create'); const value = await request.json();
    const scopes = await saveManualReceipt(prisma, actor, value);
    return Response.json({ success: true, receipts: scopes }, { status: 201 });
  } catch (error) { return errorResponse(error, 'save'); }
}
