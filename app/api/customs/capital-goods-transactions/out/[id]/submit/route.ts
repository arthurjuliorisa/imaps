import { prisma } from '@/lib/prisma';
import { authorize, errorResponse, scopeFrom, expectedVersion } from '@/lib/capital-goods-outgoing/contracts';
import { submitOutgoing } from '@/lib/capital-goods-outgoing/lifecycle';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await authorize(request, 'submit');
    const { id } = await context.params; const body = await request.json();
    return Response.json(await submitOutgoing(prisma, actor, scopeFrom(actor.company, id, body), expectedVersion(body.version)));
  } catch (error) { return errorResponse(error); }
}
