import { sendReceipt } from '@/lib/capital-goods-incoming/send';
import { sendOutgoing } from '@/lib/capital-goods-outgoing/send';
import { ReceiptError, scopeFrom, expectedVersion } from '@/lib/capital-goods-incoming/contracts';
import { WmsAdmissionError, resendWmsLog, wmsLogTypes } from '@/lib/insw-queue/wms-coordination';
import { NextResponse } from 'next/server';
import { checkInswAuth } from '@/lib/insw-auth';
import { validateCompanyCode } from '@/lib/company-validation';
import { prisma } from '@/lib/prisma';
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authCheck = await checkInswAuth('edit');
    if (!authCheck.authenticated) {
      return authCheck.response;
    }

    const { session } = authCheck as { authenticated: true; session: any };
    const companyValidation = validateCompanyCode(session);
    if (!companyValidation.success) {
      return companyValidation.response;
    }

    const { companyCode } = companyValidation;
    const { id: idParam } = await params;
    if (!/^[1-9][0-9]{0,18}$/.test(idParam)) return NextResponse.json({ success: false, message: 'Invalid log ID' }, { status: 400 });
    const logId = BigInt(idParam);

    const log = await prisma.insw_tracking_log.findFirst({
      where: { id: logId, company_code: companyCode }, select: { transaction_type: true, transaction_id: true, wms_id: true, metadata: true },
    });

    if (!log) {
      return NextResponse.json(
        { success: false, message: 'Log not found' },
        { status: 404 }
      );
    }

    if (['capital_goods_in', 'capital_goods_out'].includes(log.transaction_type) || wmsLogTypes.some(type => type === log.transaction_type)) {
      const body = await request.json().catch(() => ({}));
      if (typeof body?.reason !== 'string' || !body.reason.trim() || body.reason.length > 500
        || body.reason.trim() !== body.reason || /[\u0000-\u001f]/.test(body.reason) || body.commitment !== true) {
        return NextResponse.json({ success: false, message: 'A reason (1–500 characters) and manual resend risk acknowledgement are required.' }, { status: 400 });
      }
      if (['capital_goods_in', 'capital_goods_out'].includes(log.transaction_type)) {
        const outgoing = log.transaction_type === 'capital_goods_out';
        if (!session?.user?.id) return NextResponse.json({ success: false, message: 'Session required' }, { status: 401 });
        const metadata = log.metadata as { date?: unknown; version?: unknown } | null;
        if (!metadata || !log.transaction_id || !log.wms_id) return NextResponse.json({ success: false, status: 'not_eligible', message: 'Complete direct attempt evidence required.' }, { status: 409 });
        const scope = scopeFrom(companyCode, String(log.transaction_id), { incoming_date: metadata.date, reference: log.wms_id });
        const version = expectedVersion(metadata.version);
        const result = await (outgoing ? sendOutgoing : sendReceipt)(prisma, { company: companyCode, user: String(session.user.id), grants: authCheck.grants },
          scope, version, { parent: logId, reason: body.reason, commitment: body.commitment });
        const blocked = ['EXISTING_CLAIM_READ_STATUS', 'PREPARATION_REVIEW_REQUIRED'].includes(result.code ?? '');
        return NextResponse.json({ success: !blocked, delivery: 'direct', ...result,
          message: result.state === 'SUCCESS' ? `Capital Goods ${outgoing ? 'OUT' : 'IN'} resend confirmed successful by INSW.`
            : result.state === 'REJECTED' ? `Capital Goods ${outgoing ? 'OUT' : 'IN'} resend rejected by INSW. Review the new attempt.`
            : `Capital Goods ${outgoing ? 'OUT' : 'IN'} resend outcome requires review. Refresh the attempt history before any further action.`,
        }, { status: blocked ? 409 : 200 });
      }
      const result = await resendWmsLog(prisma, companyCode, logId, String(session.user.id), body.reason, body.commitment);
      return NextResponse.json(result, { status: 202 });
    }

    return NextResponse.json({ success: false, status: 'not_eligible',
      message: 'Frozen exhausted queue and approved last failure evidence required for ordinary Manual Resend.' }, { status: 409 });
  } catch (error: any) {
    if (error instanceof ReceiptError) return NextResponse.json({ success: false, status: 'not_eligible', message: error.code }, { status: error.status });
    if (error instanceof WmsAdmissionError) return NextResponse.json({ success: false, status: 'not_eligible', message: error.message }, { status: 409 });
    console.error('Error resending INSW log:', error);
    return NextResponse.json(
      { success: false, message: 'Unable to queue manual resend. Refresh the log and try again.' },
      { status: 500 }
    );
  }
}
