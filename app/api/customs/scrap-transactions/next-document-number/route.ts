import { NextResponse } from 'next/server';
import { checkAuth } from '@/lib/api-auth';
import { validateCompanyCode } from '@/lib/company-validation';
import { prisma } from '@/lib/prisma';
import { normalizeScrapDate, utcToday } from '@/lib/scrap-validation';
import { scrapNumberMaxima, scrapNumberPrefix, nextScrapNumber, scrapNumberError } from '@/lib/scrap-document-number';

export async function GET(request: Request) {
  try {
    const auth = await checkAuth();
    if (!auth.authenticated) return auth.response;
    const company = validateCompanyCode(auth.session);
    if (!company.success) return company.response;
    const params = new URL(request.url).searchParams;
    const direction = params.get('direction');
    const date = normalizeScrapDate(params.get('date'));
    if ((direction !== 'IN' && direction !== 'OUT') || !date || date > utcToday()) {
      return NextResponse.json({ message: 'Valid direction and non-future transaction date are required' }, { status: 400 });
    }
    const maxima = await scrapNumberMaxima(prisma, company.companyCode, direction, [date]);
    const documentNumber = nextScrapNumber(scrapNumberPrefix(company.companyCode, direction, date), maxima.get(date.toISOString().slice(0, 10)) ?? '0', direction);
    return NextResponse.json({ documentNumber }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const mapped = scrapNumberError(error);
    return NextResponse.json(mapped?.body ?? { message: 'Unable to preview Document Number' }, { status: mapped?.status ?? 500 });
  }
}
