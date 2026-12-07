import { prisma } from '@/lib/prisma';
import { authorize, errorResponse, scopeFrom, expectedVersion } from '@/lib/capital-goods-outgoing/contracts';
import { sendOutgoing } from '@/lib/capital-goods-outgoing/send';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await authorize(request, 'send');
    const { id } = await context.params; const body = await request.json();
    return Response.json(await sendOutgoing(prisma, actor, scopeFrom(actor.company, id, body), expectedVersion(body.version)));
  } catch (error) { return errorResponse(error); }
}
