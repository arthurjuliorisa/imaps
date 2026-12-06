import { type PrismaClient } from '@prisma/client';
import { capitalGoodsResendEvidence } from './capital-goods-incoming/send';
import { outgoingResendEvidence } from './capital-goods-outgoing/send';
import { wmsLogResendEligibility, wmsLogTypes } from './insw-queue/wms-coordination';

/** Shared batched eligibility for list/detail. CG IN uses its own durable direct evidence. */
export async function logResendEligibility(db: PrismaClient, companyCode: number, logs: {
  id: string | bigint; transaction_type: string; insw_status?: string; queue_attempt_id?: string | null;
}[]) {
  const history = logs.filter(log => !String(log.id).startsWith('queue:'));
  const wmsIds = history.filter(log => log.queue_attempt_id !== null &&
    (log.insw_status === undefined || log.insw_status === 'FAILED') && wmsLogTypes.some(t => t === log.transaction_type)).map(log => BigInt(log.id));
  const [eligible, direct, outgoing] = await Promise.all([
    wmsLogResendEligibility(db, companyCode, wmsIds),
    capitalGoodsResendEvidence(db, companyCode, history.filter(log => log.transaction_type === 'capital_goods_in' && !log.queue_attempt_id &&
      (log.insw_status === undefined || ['FAILED', 'UNKNOWN', 'REJECTED'].includes(log.insw_status))).map(log => BigInt(log.id))),
    outgoingResendEvidence(db, companyCode, history.filter(log => log.transaction_type === 'capital_goods_out' && !log.queue_attempt_id &&
      (log.insw_status === undefined || ['FAILED', 'UNKNOWN', 'REJECTED'].includes(log.insw_status))).map(log => BigInt(log.id))),
  ]);
  for (const id of direct.keys()) eligible.add(id);
  for (const id of outgoing.keys()) eligible.add(id);
  return eligible;
}
