import { randomUUID } from 'node:crypto';
import { ReceiptError } from './contracts';
// Never log the exception object, message, stack, SQL or bound values.
export function errorResponse(error: unknown, operation = 'local-in'): Response {
  if (error instanceof ReceiptError) return Response.json({ success: false, code: error.code, ...(error.context ? { context: error.context } : {}) }, { status: error.status });
  const diagnostic = randomUUID();
  const candidate = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const technicalCode = typeof candidate === 'string' && /^(P\d{4}|[0-9A-Z]{5})$/.test(candidate) ? candidate : 'UNEXPECTED_EXCEPTION';
  const meta = error && typeof error === 'object' && 'meta' in error ? error.meta : undefined;
  const sqlState = meta && typeof meta === 'object' && 'code' in meta && typeof meta.code === 'string' && /^[0-9A-Z]{5}$/.test(meta.code) ? meta.code : undefined;
  const category = error instanceof SyntaxError ? 'INVALID_JSON' : technicalCode === 'P2028' ? 'TRANSACTION_ERROR' : technicalCode === 'P2010' ? 'DATABASE_QUERY_ERROR' : 'UNEXPECTED_EXCEPTION';
  console.error('[capital-goods-incoming]', { diagnostic, operation, technicalCode, category, ...(sqlState ? { sqlState } : {}) });
  return Response.json({ success: false, code: 'REVIEW_REQUIRED', diagnostic }, { status: 500 });
}
