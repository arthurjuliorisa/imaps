import { planOutgoingStock, refreshOutgoingStock } from '@/lib/capital-goods-outgoing/stock';
import { authorize, errorResponse, ReceiptError, managedEvidenceNumber, fail, scopeFrom, type Control } from '@/lib/capital-goods-outgoing/contracts';
import { mutationControl, bumpVersion } from '@/lib/capital-goods-outgoing/lifecycle';
import { deleteItems, previewDelete, deleteErrorResponse } from '@/lib/capital-goods-delete/service';
import type { Direction } from '@/lib/capital-goods-delete/contracts';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { checkAuth } from '@/lib/api-auth';
import { validateCompanyCode } from '@/lib/company-validation';
import { checkStockAvailability } from '@/lib/utils/stock-checker';
import { logActivity } from '@/lib/log-activity';
import { Prisma } from '@prisma/client';
import { OUTGOING_CUSTOMS_TYPES } from '@/lib/validators/constants/customs-document-types';

/**
 * PUT /api/customs/capital-goods-transactions/[id]
 * Update a capital goods transaction
 *
 * ID format: OUT-{id}-{item_code}-{index}
 * Capital goods transactions come from outgoing_goods table
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  let managed = false;
  try {
    const authCheck = await checkAuth();
    if (!authCheck.authenticated) {
      return authCheck.response;
    }

    const { session } = authCheck as { authenticated: true; session: any };

    // Validate company code
    const companyValidation = validateCompanyCode(session);
    if (!companyValidation.success) {
      return companyValidation.response;
    }
    const { companyCode } = companyValidation;

    const { id } = await params;
    const transactionId = id;

    // Parse the ID to extract the actual DB ID
    if (!transactionId.startsWith('OUT-')) {
      return NextResponse.json(
        { message: 'Invalid transaction ID format' },
        { status: 400 }
      );
    }

    const parts = transactionId.replace('OUT-', '').split('-');
    const actualId = parseInt(parts[0], 10);

    if (isNaN(actualId)) {
      return NextResponse.json(
        { message: 'Invalid transaction ID' },
        { status: 400 }
      );
    }

    // Get the request body
    const body = await request.json();
    const {
      docDate,
      qty,
      currency,
      amount,
      recipientName,
      remarks,
      ppkekNumber,
      registrationDate,
      documentType,
    } = body;

    if (documentType && !OUTGOING_CUSTOMS_TYPES.includes(documentType)) {
      return NextResponse.json(
        { message: `Document Type must be one of: ${OUTGOING_CUSTOMS_TYPES.join(', ')}` },
        { status: 400 }
      );
    }

    // Validate qty is provided and is positive
    if (!qty || qty <= 0) {
      return NextResponse.json(
        { message: 'Quantity must be a positive number' },
        { status: 400 }
      );
    }

    // Verify the transaction exists and belongs to the company
    const transaction = await prisma.outgoing_goods.findFirst({
      where: {
        id: actualId,
        company_code: companyCode,
        deleted_at: null,
      },
      include: {
        items: {
          where: {
            deleted_at: null,
            item_type: { in: ['HIBE-M', 'HIBE-E', 'HIBE-T'] },
          },
        },
      },
    });

    if (!transaction) {
      return NextResponse.json(
        { message: 'Transaction not found or already deleted' },
        { status: 404 }
      );
    }

    if (!transaction.items || transaction.items.length === 0) {
      return NextResponse.json(
        { message: 'Transaction item not found' },
        { status: 404 }
      );
    }

    const [control] = await prisma.$queryRaw<Control[]>`SELECT * FROM capital_goods_outgoing_controls WHERE company_code = ${companyCode} AND outgoing_good_id = ${actualId}`;
    managed = Boolean(control);
    const actor = control ? await authorize(request, 'edit') : undefined;
    if (control && (control.lock_kind || control.send_state !== 'NONE' || control.version !== body.version)) fail('EDIT_NOT_ALLOWED');
    const selectedItem = control ? transaction.items.find(item => item.id === body.itemId) : transaction.items[0];
    if (!selectedItem) fail('EXACT_CHILD_REQUIRED', 400);
    let existingItem = selectedItem;
    let qtyDifference = control ? 0 : qty - Number(existingItem.qty);

    // Early validation: Check stock availability with detailed information
    let stockCheckResult = null;
    if (!control && qtyDifference > 0) {
      stockCheckResult = await checkStockAvailability(
        companyCode,
        existingItem.item_code,
        existingItem.item_type,
        qtyDifference,
        transaction.outgoing_date
      );

      if (!stockCheckResult.available) {
        return NextResponse.json(
          {
            success: false,
            message: `Stock tidak cukup untuk ${existingItem.item_code}. Tersedia: ${stockCheckResult.currentStock}, Diminta: ${qtyDifference}`,
            errors: [
              {
                field: 'qty',
                message: `Hanya tersedia ${stockCheckResult.currentStock} unit. Anda mencoba menambah ${qtyDifference} unit, kurang ${stockCheckResult.shortfall} unit`,
              },
            ],
            data: {
              itemCode: existingItem.item_code,
              itemType: existingItem.item_type,
              itemName: existingItem.item_name,
              currentQty: Number(existingItem.qty),
              newQty: qty,
              qtyDifference: qtyDifference,
              availableStock: stockCheckResult.currentStock,
              requestedQty: qtyDifference,
              shortfall: stockCheckResult.shortfall,
            },
          },
          { status: 400 }
        );
      }
    } else if (!control && qtyDifference < 0) {
      // When qty is decreased, provide info about stock release
      stockCheckResult = await checkStockAvailability(
        companyCode,
        existingItem.item_code,
        existingItem.item_type,
        Math.abs(qtyDifference),
        transaction.outgoing_date
      );
    } else if (!control) {
      // When qty is not changed, still fetch current stock info
      stockCheckResult = await checkStockAvailability(
        companyCode,
        existingItem.item_code,
        existingItem.item_type,
        0,
        transaction.outgoing_date
      );
    }

    let managedDelta: Prisma.Decimal | undefined;
    // Execute update with snapshot recalculation
    const snapshotItems: Array<{ itemType: string; itemCode: string; itemName: string; uom: string; date: Date }> = [];
    
    const result = await prisma.$transaction(async (tx) => {
      const owned = await mutationControl(tx, companyCode, actualId, body, actor);
      if (managed && !owned) fail('OWNERSHIP_LINKAGE_MISMATCH');
      if (owned) {
        const persisted = owned.items.find(i => i.id === body.itemId);
        if (!persisted) fail('EXACT_CHILD_REQUIRED', 400);
        existingItem = persisted;
        managedDelta = new Prisma.Decimal(qty).minus(persisted.qty);
        qtyDifference = managedDelta.toNumber();
        await bumpVersion(tx, scopeFrom(companyCode, String(actualId), body), owned.control.version, actor!.user);
      }
      const stockPlan = owned && qtyDifference !== 0 ? await planOutgoingStock(tx, companyCode, [{
        itemType: existingItem.item_type, itemCode: existingItem.item_code, itemName: existingItem.item_name,
        uom: existingItem.uom, date: owned.header.outgoing_date, deduction: managedDelta!,
      }]) : [];
      if (owned && stockPlan.length) stockCheckResult = {
        itemCode: existingItem.item_code, itemType: existingItem.item_type, uom: existingItem.uom,
        currentStock: new Prisma.Decimal(stockPlan[0].closing).plus(managedDelta!).toNumber(),
        qtyRequested: qtyDifference, available: true,
      };
      // Update the outgoing good
      // Note: outgoing_date is part of compound key and should not be updated
      await tx.outgoing_goods.update({
        where: { id: actualId },
        data: {
          ...(owned && body.outgoingEvidenceNumber !== undefined ? { outgoing_evidence_number: managedEvidenceNumber(body.outgoingEvidenceNumber) } : {}),
          ppkek_number: ppkekNumber || '',
          customs_registration_date: registrationDate ? new Date(registrationDate) : undefined,
          customs_document_type: documentType || '',
          recipient_name: recipientName || '',
        },
      });

      // Update the outgoing good items using Prisma client (not raw query)
      await tx.outgoing_good_items.update({
        where: {
          id: existingItem.id,
        },
        data: {
          qty: new Prisma.Decimal(qty),
          currency: currency,
          amount: new Prisma.Decimal(amount),
        },
      });

      // Collect snapshot item for direct calculation
      if (!owned) snapshotItems.push({
        itemType: existingItem.item_type,
        itemCode: existingItem.item_code,
        itemName: existingItem.item_name,
        uom: existingItem.uom,
        date: transaction.outgoing_date,
      });

      if (owned) await refreshOutgoingStock(tx, companyCode, stockPlan);
      return { date: transaction.outgoing_date };
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 30000,
    });

    // Execute direct snapshot recalculation (outside transaction, non-blocking)
    if (snapshotItems.length > 0) {
      (async () => {
        for (const item of snapshotItems) {
          try {
            await prisma.$executeRawUnsafe(
              'SELECT upsert_item_stock_snapshot($1::int, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::date)',
              companyCode,
              item.itemType,
              item.itemCode,
              item.itemName,
              item.uom,
              item.date
            );
            console.log('[API Info] Direct snapshot calculation executed', {
              companyCode,
              itemType: item.itemType,
              itemCode: item.itemCode,
              date: item.date.toISOString().split('T')[0],
            });
          } catch (snapshotError) {
            console.error('[API Error] Snapshot calculation failed', {
              companyCode,
              itemType: item.itemType,
              itemCode: item.itemCode,
              date: item.date.toISOString().split('T')[0],
              errorMessage: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
            });
          }
        }
      })().catch(err => console.error('[API Error] Background snapshot task failed:', err));
    }

    // Log activity
    await logActivity({
      action: 'EDIT_CAPITAL_GOODS_TRANSACTION',
      description: `Updated capital goods transaction: ${transaction.wms_id} - ${transaction.recipient_name}. Qty changed from ${existingItem.qty} to ${qty}`,
      status: 'success',
      metadata: {
        transactionId,
        wmsId: transaction.wms_id,
        recipientName: transaction.recipient_name,
        oldQty: Number(existingItem.qty),
        newQty: qty,
        companyCode,
      },
    });

    return NextResponse.json({
      success: true,
      message: 'Transaction updated successfully',
      data: {
        transactionId,
        wmsId: transaction.wms_id,
        itemCode: existingItem.item_code,
        itemName: existingItem.item_name,
        itemType: existingItem.item_type,
        oldQty: Number(existingItem.qty),
        newQty: qty,
        qtyDifference: qtyDifference,
        currency: currency,
        amount: amount,
        stockInfo: {
          availableStock: stockCheckResult?.currentStock || 0,
          qtyAfterUpdate: qtyDifference < 0 
            ? `${stockCheckResult?.currentStock || 0} + ${Math.abs(qtyDifference)}` 
            : `${stockCheckResult?.currentStock || 0} - ${qtyDifference}`,
        },
      },
    });
  } catch (error) {
    if (error instanceof ReceiptError || managed && ['P2034', 'P2002'].includes((error as { code?: string }).code ?? '')) return errorResponse(error);
    console.error('[API Error] Failed to update capital goods transaction:', error);
    return NextResponse.json(
      { message: 'Error updating transaction', error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

/** Accepts the list row ID: IN-{id}-... or OUT-{id}-... */
function deleteTarget(company: number, rowId: string, input: { date?: unknown; reference?: unknown }) {
  const match = /^(IN|OUT)-([1-9]\d*)-/.exec(rowId);
  if (!match) return fail('INVALID_TRANSACTION_ID', 400);
  return { direction: match[1] as Direction, scope: scopeFrom(company, match[2], { outgoing_date: input.date, reference: input.reference }) };
}

/** GET /api/customs/capital-goods-transactions/[id]?date=&reference=
 * Items of the document and whether it can be deleted. Read only. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = await authorize(request, 'delete');
    const query = new URL(request.url).searchParams;
    const { direction, scope } = deleteTarget(actor.company, (await params).id, { date: query.get('date'), reference: query.get('reference') });
    return NextResponse.json(await previewDelete(prisma, actor, direction, scope));
  } catch (error) {
    return deleteErrorResponse(error);
  }
}

/** DELETE /api/customs/capital-goods-transactions/[id]
 * Soft delete selected items of one manually entered IN or OUT document.
 * The header is deleted with its last item. Stock is recalculated in the same transaction. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = await authorize(request, 'delete');
    const body = await request.json().catch(() => ({})) ?? {};
    const { direction, scope } = deleteTarget(actor.company, (await params).id, body);
    const result = await deleteItems(prisma, actor, direction, scope, body.version, body.itemIds);
    await logActivity({
      action: 'DELETE_CAPITAL_GOODS_TRANSACTION',
      description: `Deleted ${result.documentDeleted ? 'document' : `${result.deleted.length} item(s) from`} Capital Goods ${direction} ${result.reference}`,
      status: 'success',
      companyCode: actor.company,
      metadata: { direction, reference: result.reference, date: scope.date, transactionId: scope.id,
        documentDeleted: result.documentDeleted, items: result.deleted },
    });
    return NextResponse.json(result);
  } catch (error) {
    return deleteErrorResponse(error);
  }
}
