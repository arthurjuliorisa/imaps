'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  Box,
  CircularProgress,
  Stack,
  MenuItem,
  Alert,
  Typography,
  alpha,
  useTheme,
} from '@mui/material';
import { DatePicker } from '@mui/x-date-pickers/DatePicker';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';
import dayjs, { Dayjs } from 'dayjs';
import { Save, Close } from '@mui/icons-material';
import { useToast } from '@/app/components/ToastProvider';
import { formatQty } from '@/lib/utils/format';
import type { OutgoingDTO } from '@/lib/capital-goods-outgoing/contracts';
import type { CapitalGoodsTransaction } from '@/types/transaction';

interface FormData {
  date: Dayjs | null;
  qty: number;
  currency: string;
  amount: number;
  outgoingEvidenceNumber: string;
  recipientName: string;
  remarks: string;
  ppkekNumber: string;
  registrationDate: Dayjs | null;
  documentType: string;
}

interface StockCheckResult {
  currentStock: number;
  available: boolean;
  shortfall?: number;
}

interface EditCapitalGoodsTransactionDialogProps {
  open: boolean;
  transaction: CapitalGoodsTransaction | null;
  onClose: () => void;
  onSuccess: () => void;
  managed?: OutgoingDTO;
}

const CURRENCIES = ['USD', 'IDR', 'CNY', 'EUR', 'JPY'];
const DOCUMENT_TYPES = ['', 'BC25', 'BC27', 'BC27OUT', 'BC41', 'BC261'];

export function EditCapitalGoodsTransactionDialog({
  open,
  transaction,
  onClose,
  onSuccess,
  managed,
}: EditCapitalGoodsTransactionDialogProps) {
  const submitting = useRef(false);
  const theme = useTheme();
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [formData, setFormData] = useState<FormData>({
    date: null,
    qty: 0,
    currency: 'USD',
    amount: 0,
    outgoingEvidenceNumber: '',
    recipientName: '',
    remarks: '',
    ppkekNumber: '',
    registrationDate: null,
    documentType: '',
  });

  const [errors, setErrors] = useState<Partial<Record<keyof FormData, string>>>({});
  const [stockCheckResult, setStockCheckResult] = useState<StockCheckResult | null>(null);
  const [checkingStock, setCheckingStock] = useState(false);
  const [originalQty, setOriginalQty] = useState(0);

  // Populate form when transaction changes
  useEffect(() => {
    if (transaction && open) {
      const qty = transaction.outQty;
      setFormData({
        date: transaction.docDate ? dayjs(transaction.docDate) : null,
        qty: qty,
        currency: transaction.currency || 'USD',
        amount: transaction.valueAmount || 0,
        outgoingEvidenceNumber: managed?.document.outgoing_evidence_number ?? transaction.docNumber ?? '',
        recipientName: transaction.recipientName || '',
        remarks: transaction.remarks || '',
        ppkekNumber: transaction.ppkekNumber || '',
        registrationDate: transaction.regDate ? dayjs(transaction.regDate) : null,
        documentType: transaction.docType || '',
      });
      setOriginalQty(qty);
      setErrors({});
      setStockCheckResult(null);
    }
  }, [transaction, open, managed]);

  /**
   * Pre-check stock availability when qty changes
   */
  const checkStockAvailabilityFn = async () => {
    if (managed || !transaction || !formData.qty || formData.qty <= 0) {
      setStockCheckResult(null);
      return;
    }

    const qtyDifference = formData.qty - originalQty;
    
    // Only check if qty is increased
    if (qtyDifference <= 0) {
      setStockCheckResult(null);
      return;
    }

    setCheckingStock(true);
    try {
      const dateObj = transaction.docDate ? new Date(transaction.docDate) : new Date();
      const year = dateObj.getFullYear();
      const month = String(dateObj.getMonth() + 1).padStart(2, '0');
      const day = String(dateObj.getDate()).padStart(2, '0');
      const dateStr = `${year}-${month}-${day}`;

      const response = await fetch('/api/customs/stock/check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          items: [
            {
              itemCode: transaction.itemCode,
              itemType: transaction.transactionType,
              qtyRequested: qtyDifference,
            },
          ],
          date: dateStr,
        }),
      });

      if (response.ok) {
        const result = await response.json();
        const itemResult = result.results[0];
        setStockCheckResult({
          currentStock: itemResult.currentStock,
          available: itemResult.available,
          shortfall: itemResult.shortfall,
        });
      } else {
        setStockCheckResult(null);
      }
    } catch (error) {
      console.error('Stock check error:', error);
      setStockCheckResult(null);
    } finally {
      setCheckingStock(false);
    }
  };

  /**
   * Trigger stock check when qty changes
   */
  useEffect(() => {
    const timer = setTimeout(() => {
      checkStockAvailabilityFn();
    }, 500);

    return () => clearTimeout(timer);
  }, [formData.qty, managed]);

  const validateForm = (): boolean => {
    const newErrors: Partial<Record<keyof FormData, string>> = {};

    if (!formData.date) {
      newErrors.date = 'Date is required';
    } else if (formData.date.startOf('day').isAfter(dayjs().startOf('day'))) {
      newErrors.date = 'Date cannot be in the future';
    }

    if (formData.qty <= 0) {
      newErrors.qty = 'Quantity must be greater than 0';
    }

    if (!formData.currency) {
      newErrors.currency = 'Currency is required';
    }

    if (formData.amount < 0) {
      newErrors.amount = 'Amount cannot be negative';
    }

    if (!formData.recipientName.trim()) {
      newErrors.recipientName = 'Recipient name is required';
    }

    if (managed && (!formData.outgoingEvidenceNumber.trim() || formData.outgoingEvidenceNumber.trim().length > 50 || /[\x00-\x1f\x7f]/.test(formData.outgoingEvidenceNumber.trim()))) {
      newErrors.outgoingEvidenceNumber = 'Evidence number is required, must not exceed 50 characters and must contain no control characters.';
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async () => {
    if (submitting.current) return;
    if (!validateForm() || !transaction) {
      return;
    }

    submitting.current = true;
    setLoading(true);
    try {
      const response = await fetch(`/api/customs/capital-goods-transactions/${transaction.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...(managed ? { outgoing_date: managed.date, reference: managed.reference, version: managed.version, itemId: transaction.sourceItemId, outgoingEvidenceNumber: formData.outgoingEvidenceNumber.trim() } : {}),
          docDate: formData.date?.toISOString(),
          qty: formData.qty,
          currency: formData.currency,
          amount: formData.amount,
          recipientName: formData.recipientName,
          remarks: formData.remarks,
          ppkekNumber: formData.ppkekNumber,
          registrationDate: formData.registrationDate?.toISOString(),
          documentType: formData.documentType || null,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.message || 'Failed to update transaction');
      }

      toast.success('Transaction updated successfully');
      onSuccess();
      onClose();
    } catch (error) {
      console.error('Error updating transaction:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to update transaction');
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  };

  const handleClose = () => {
    if (!loading) {
      onClose();
    }
  };

  if (!transaction) {
    return null;
  }

  return (
    <LocalizationProvider dateAdapter={AdapterDayjs}>
      <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth>
        <DialogTitle>
          Edit Capital Goods Transaction
        </DialogTitle>
        <DialogContent>
          <Alert severity="info" sx={{ mb: 2 }}>
            This transaction is from the outgoing goods record. Changes will update the outgoing goods data.
          </Alert>

          <Stack spacing={2} sx={{ mt: 2 }}>
            <TextField label="Document Number" value={managed?.reference ?? transaction.wmsId ?? ''} disabled fullWidth />
            <TextField label="Evidence Number" value={formData.outgoingEvidenceNumber} required={!!managed}
              disabled={loading || !managed || !managed.actions.edit || managed.locked}
              onChange={e => setFormData({ ...formData, outgoingEvidenceNumber: e.target.value })}
              error={!!errors.outgoingEvidenceNumber} helperText={errors.outgoingEvidenceNumber || (managed ? 'Applies to the entire document.' : '')} fullWidth />
            {managed && <TextField label="Invoice Number" value={managed.document.invoice_number} disabled fullWidth />}
            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <TextField
                label="Transaction Type"
                value={transaction.transactionType}
                disabled
                fullWidth
              />
              <TextField
                label="Item Code"
                value={transaction.itemCode}
                disabled
                fullWidth
              />
            </Box>

            <TextField
              label="Item Name"
              value={transaction.itemName}
              disabled
              fullWidth
            />

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <DatePicker
                label="Transaction Date *"
                value={formData.date}
                onChange={(newValue) => setFormData({ ...formData, date: newValue })}
                disabled
                slotProps={{
                  textField: {
                    fullWidth: true,
                    error: !!errors.date,
                    helperText: errors.date || "Cannot be changed (part of record key)",
                    disabled: true,
                  },
                }}
              />
              <TextField
                label="Quantity *"
                type="number"
                value={formData.qty}
                onChange={(e) => setFormData({ ...formData, qty: parseFloat(e.target.value) || 0 })}
                error={!!errors.qty}
                helperText={errors.qty}
                disabled={loading}
                fullWidth
                InputProps={{ inputProps: { min: 0, step: 0.001 } }}
              />
            </Box>

            {/* Stock Check Result Display */}
            {formData.qty > originalQty && (
              <>
                {checkingStock && (
                  <Alert severity="info" icon={<CircularProgress size={20} />}>
                    Checking stock availability...
                  </Alert>
                )}

                {!checkingStock && stockCheckResult && (
                  <Alert
                    severity={stockCheckResult.available ? 'success' : 'error'}
                    sx={{ mt: 1 }}
                  >
                    {stockCheckResult.available ? (
                      <Typography variant="body2">
                        Stock tersedia: {formatQty(stockCheckResult.currentStock)} untuk penambahan {formatQty(formData.qty - originalQty)} unit
                      </Typography>
                    ) : (
                      <Typography variant="body2">
                        Stock tidak mencukupi. Tersedia {formatQty(stockCheckResult.currentStock)} unit, tidak cukup untuk menambah {formatQty(formData.qty - originalQty)} unit (kurang {formatQty(stockCheckResult.shortfall || 0)} unit)
                      </Typography>
                    )}
                  </Alert>
                )}
              </>
            )}

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <TextField
                label="Currency *"
                select
                value={formData.currency}
                onChange={(e) => setFormData({ ...formData, currency: e.target.value })}
                error={!!errors.currency}
                helperText={errors.currency}
                disabled={loading}
                fullWidth
              >
                {CURRENCIES.map((currency) => (
                  <MenuItem key={currency} value={currency}>
                    {currency}
                  </MenuItem>
                ))}
              </TextField>
              <TextField
                label="Amount *"
                type="number"
                value={formData.amount}
                onChange={(e) => setFormData({ ...formData, amount: parseFloat(e.target.value) || 0 })}
                error={!!errors.amount}
                helperText={errors.amount}
                disabled={loading}
                fullWidth
                InputProps={{ inputProps: { min: 0, step: 0.01 } }}
              />
            </Box>

            <TextField
              label="Recipient Name *"
              value={formData.recipientName}
              onChange={(e) => setFormData({ ...formData, recipientName: e.target.value })}
              error={!!errors.recipientName}
              helperText={errors.recipientName}
              disabled={loading}
              fullWidth
            />

            <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
              <TextField
                label="PPKEK Number"
                value={formData.ppkekNumber}
                onChange={(e) => setFormData({ ...formData, ppkekNumber: e.target.value })}
                disabled={loading}
                fullWidth
              />
              <TextField
                label="Document Type"
                select
                value={formData.documentType}
                onChange={(e) => setFormData({ ...formData, documentType: e.target.value })}
                disabled={loading}
                fullWidth
              >
                {DOCUMENT_TYPES.map((type) => (
                  <MenuItem key={type} value={type}>
                    {type || '(None)'}
                  </MenuItem>
                ))}
              </TextField>
            </Box>

            <DatePicker
              label="Registration Date"
              value={formData.registrationDate}
              onChange={(newValue) => setFormData({ ...formData, registrationDate: newValue })}
              slotProps={{
                textField: {
                  fullWidth: true,
                  disabled: loading,
                },
              }}
            />

            <TextField
              label="Remarks"
              value={formData.remarks}
              onChange={(e) => setFormData({ ...formData, remarks: e.target.value })}
              disabled={loading}
              multiline
              rows={3}
              fullWidth
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleClose} disabled={loading} startIcon={<Close />}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            variant="contained"
            disabled={loading}
            startIcon={loading ? <CircularProgress size={20} /> : <Save />}
          >
            {loading ? 'Saving...' : 'Save Changes'}
          </Button>
        </DialogActions>
      </Dialog>
    </LocalizationProvider>
  );
}
