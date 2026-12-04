import { type PrismaClient } from '@prisma/client';
import { capitalGoodsResendEvidence } from './capital-goods-incoming/send';
import { wmsLogResendEligibility, wmsLogTypes } from './insw-queue/wms-coordination';

/** Shared batched eligibility for list/detail. CG IN uses its own durable direct evidence. */
export async function logResendEligibility(db: PrismaClient, companyCode: number, logs: {
  id: string | bigint; transaction_type: string;
}[]) {
  const history = logs.filter(log => !String(log.id).startsWith('queue:'));
  const wmsIds = history.filter(log => wmsLogTypes.some(t => t === log.transaction_type)).map(log => BigInt(log.id));
  const [eligible, direct] = await Promise.all([
    wmsLogResendEligibility(db, companyCode, wmsIds),
    capitalGoodsResendEvidence(db, companyCode, history.filter(l => l.transaction_type === 'capital_goods_in').map(l => BigInt(l.id))),
  ]);
  for (const id of direct.keys()) eligible.add(id);
  return eligible;
}
