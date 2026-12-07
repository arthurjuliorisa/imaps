import { prisma } from '@/lib/prisma';
import { authorize, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { assertGate } from '@/lib/capital-goods-incoming/auth';
import { previewReferences } from '@/lib/capital-goods-incoming/namespace';
import { realDate, jakartaToday } from '@/lib/capital-goods-incoming/validation';
import { fail } from '@/lib/capital-goods-incoming/contracts';
export async function POST(request: Request) {
  try { const actor = await authorize(request, 'create'); assertGate(actor.company); const { dates } = await request.json();
    if (!Array.isArray(dates) || !dates.length || dates.length > 100 || dates.some(d => typeof d !== 'string' || !realDate(d) || d > jakartaToday())) fail('INVALID_DATES', 400);
    return Response.json({ references: await previewReferences(prisma, actor.company, dates) });
  } catch (error) { return errorResponse(error, 'preview-reference'); }
}
