import { prisma } from '@/lib/prisma';
import { authorize, assertGate, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { previewWorkbook, workbookRequest } from '@/lib/capital-goods-incoming/excel';
export async function POST(request: Request) {
  try { const actor = await authorize(request, 'create'); assertGate(actor.company);
    return Response.json(await previewWorkbook(prisma, actor, await workbookRequest(request)));
  } catch (error) { return errorResponse(error, 'import/preview'); }
}
