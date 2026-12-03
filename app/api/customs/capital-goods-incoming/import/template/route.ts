import { authorize, assertGate, errorResponse } from '@/lib/capital-goods-incoming/auth';
import { workbookTemplate } from '@/lib/capital-goods-incoming/excel';
export async function GET(request: Request) {
  try { const actor = await authorize(request, 'create'); assertGate(actor.company);
    return new Response(new Uint8Array(await workbookTemplate()), { headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename=capital-goods-in.xlsx' } });
  } catch (error) { return errorResponse(error, 'import/template'); }
}
