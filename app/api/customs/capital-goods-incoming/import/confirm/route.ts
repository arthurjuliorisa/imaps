import { prisma } from '@/lib/prisma';
import { authorize, assertGate, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { confirmWorkbook, confirmWorkbookRequest } from '@/lib/capital-goods-incoming/excel';
export async function POST(request: Request) {
  try { const actor = await authorize(request, 'create'); assertGate(actor.company);
    const { buffer, reviewed } = await confirmWorkbookRequest(request);
    return Response.json(await confirmWorkbook(prisma, actor, buffer, reviewed));
  } catch (error) { return errorResponse(error, 'import/confirm'); }
}
