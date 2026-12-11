'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { Add, Close, Save } from '@mui/icons-material';
import { useToast } from '@/app/components/ToastProvider';
import { errorMessage, readResult, requestMessage, uncertainRequest } from '@/lib/capital-goods-incoming/error-messages';
import type { ReceiptDTO } from '@/lib/capital-goods-incoming/contracts';
import { INCOMING_CUSTOMS_TYPES } from '@/lib/validators/constants/customs-document-types';
const line = () => ({ item_type: 'HIBE-M', item_code: '', item_name: '', hs_code: '', uom: '', qty: '', currency: 'IDR', amount: '' });
const initial = () => ({ wms_id: '', incoming_date: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date()), owner: '',
  customs_document_type: 'N', ppkek_number: 'N', customs_registration_date: 'N', incoming_evidence_number: '', invoice_number: '', invoice_date: '', shipper_name: '', items: [line()] });
// Mirrors only the "is it filled" part of server validation; the server stays authoritative for formats and rules.
const REQUIRED_HEADER = ['incoming_date', 'owner', 'incoming_evidence_number', 'shipper_name', 'customs_document_type', 'ppkek_number', 'customs_registration_date'];
const REQUIRED_ITEM = ['item_type', 'item_code', 'item_name', 'uom', 'qty', 'currency', 'amount'];
const HINTS: Record<string, string> = { incoming_date: 'Today or an earlier date', invoice_number: 'Optional: fill both invoice number and date, or leave both blank',
  qty: 'Greater than 0, up to 3 decimals', amount: 'Use 0 if there is no value; up to 4 decimals' };
const blank = (s: unknown) => String(s ?? '').trim() === '';
function missingFields(v: ReturnType<typeof initial>) {
  const issues: Record<string, string> = {};
  for (const k of REQUIRED_HEADER) if (blank(v[k as keyof typeof v])) issues[k] = k === 'ppkek_number' || k === 'customs_registration_date' ? 'Required (use N for non facility)' : 'Required';
  if (blank(v.invoice_number) !== blank(v.invoice_date)) issues[blank(v.invoice_number) ? 'invoice_number' : 'invoice_date'] = blank(v.invoice_number)
    ? 'Fill in the invoice number too, or clear the invoice date' : 'Fill in the invoice date too, or clear the invoice number';
  v.items.forEach((item, n) => { for (const k of REQUIRED_ITEM) if (blank(item[k as keyof typeof item])) issues[`items.${n}.${k}`] = 'Required'; });
  return issues;
}
export function ReceiptDialog({ open, onClose, onSuccess, receipt }: { open: boolean; onClose: () => void; onSuccess: (version?: number) => void; receipt?: ReceiptDTO }) {
  const toast = useToast(); const [value, setValue] = useState(initial); const [busy, setBusy] = useState(false); const [processing, setProcessing] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(false); const inFlight = useRef(false);
  const [checked, setChecked] = useState(false); const issues: Record<string, string> = checked ? missingFields(value) : {};
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!open || uncertain) return;
    setError(''); setChecked(false);
    if (receipt) {
      const r = receipt.receipt;
      setValue({ ...r, owner: String(r.owner), customs_document_type: r.is_non_facility ? 'N' : r.customs_document_type ?? '',
        customs_registration_date: r.is_non_facility ? 'N' : r.customs_registration_date ?? '', invoice_number: r.invoice_number ?? '', invoice_date: r.invoice_date ?? '',
        items: r.items.map(i => ({ ...i, hs_code: i.hs_code ?? '' })) });
    } else setValue(initial());
  }, [open, uncertain]);
  const preview = async () => {
    if (inFlight.current || uncertain) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const response = await fetch('/api/customs/capital-goods-incoming/preview-reference', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dates: [value.incoming_date] }) });
      const result = await readResult(response, 'reference');
      setValue(v => ({ ...v, wms_id: result.references[0] }));
    } catch (e) { setError(requestMessage(e, 'reference')); } finally { setBusy(false); inFlight.current = false; }
  };
  const save = async () => {
    if (inFlight.current || uncertain) return;
    const missing = Object.keys(missingFields(value)).length;
    if (missing) { const message = `Save: complete ${missing} field${missing > 1 ? 's' : ''} marked in red. Nothing was saved.`; setChecked(true); setError(message); toast.error(message); return; }
    inFlight.current = true; setBusy(true); setError('');
    let saved = false;
    try {
      const payload = { ...(receipt || value.wms_id ? { wms_id: value.wms_id } : {}), incoming_date: value.incoming_date, owner: Number(value.owner), customs_document_type: value.customs_document_type,
        ppkek_number: value.ppkek_number, customs_registration_date: value.customs_registration_date, incoming_evidence_number: value.incoming_evidence_number,
        invoice_number: value.invoice_number || null, invoice_date: value.invoice_date || null, shipper_name: value.shipper_name,
        items: value.items.map(i => ({ ...i, hs_code: i.hs_code || null })) };
      const response = await fetch(receipt ? `/api/customs/capital-goods-incoming/${receipt.id}` : '/api/customs/capital-goods-incoming', {
        method: receipt ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(receipt ? { incoming_date: receipt.date, reference: receipt.reference, version: receipt.version, receipt: payload } : payload) });
      const result = await readResult(response, receipt ? 'edit' : 'save'); saved = true;
      if (!mounted.current) return;
      const savedReceipt = receipt ? { ...receipt, version: result.version, stock: result.stock, continueStock: result.changed } : result.receipts[0];
      const prefix = `${savedReceipt.reference}: saved.`;
      let stock = savedReceipt.stock ?? { state: 'UNCONFIRMED' };
      if (stock?.state === 'PENDING' && savedReceipt.continueStock && Number.isSafeInteger(savedReceipt.version) && savedReceipt.version > 0) {
        setProcessing(true);
        try {
          for (let batch = 0; batch < 10 && stock.state === 'PENDING'; batch++) {
            const previous = stock.remaining;
            if (!Number.isSafeInteger(previous) || previous < 1 || previous > 1000) throw new Error('Unknown stock progress');
            const response = await fetch(`/api/customs/capital-goods-incoming/${savedReceipt.id}/stock-retry`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000),
              body: JSON.stringify({ incoming_date: savedReceipt.date, reference: savedReceipt.reference, version: savedReceipt.version, expected_remaining: previous }),
            });
            stock = await readResult(response, 'stock-retry');
            if (!mounted.current) return;
            if (stock.state === 'PENDING' && !(Number.isSafeInteger(stock.remaining) && stock.remaining > 0 && stock.remaining < previous)
              || stock.state === 'COMPLETE' && stock.remaining !== 0) throw new Error('Unknown stock progress');
          }
        } catch (error) {
          if (!mounted.current) return;
          toast.warning(`${prefix} ${requestMessage(error, 'stock-retry')}`);
          stock = undefined;
        }
      }
      if (stock !== undefined) switch (stock?.state) {
        case 'COMPLETE': toast.success(`${prefix} Stock processing complete.`); break;
        case 'PENDING': toast.warning(`${prefix} Stock processing was interrupted. Open this receipt to check its progress and use Retry Stock if available.`); break;
        case 'FAILED': toast.warning(`${prefix} ${errorMessage('stock-retry', 'STOCK_CALCULATION_FAILED', stock.diagnostic)}`); break;
        default: toast.warning(`${prefix} ${errorMessage('stock-retry', stock?.code, stock?.diagnostic)}`);
      }
      if (!receipt || result.changed) onSuccess(receipt ? result.version : undefined);
      onClose();
    } catch (e) {
      if (!mounted.current) return;
      const message = saved ? `Receipt saved. ${errorMessage('status')}` : requestMessage(e, receipt ? 'edit' : 'save'); setError(message); toast.error(message);
      if (saved || uncertainRequest(e)) setUncertain(true);
    } finally { setProcessing(false); setBusy(false); inFlight.current = false; }
  };
  const field = (key: keyof Omit<typeof value, 'items'>, label: string, immutable = false) => <TextField key={key} fullWidth label={label} value={value[key]} disabled={busy || !!receipt && immutable}
    required={REQUIRED_HEADER.includes(key)} error={!!issues[key]} helperText={issues[key] ?? HINTS[key]}
    onChange={e => setValue(v => ({ ...v, [key]: e.target.value, ...(key === 'incoming_date' ? { wms_id: '' } : {}) }))} />;
  return <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="md" fullWidth PaperProps={{ sx: { borderRadius: 2 } }}>
    <DialogTitle sx={theme => ({ bgcolor: alpha(theme.palette.primary.main, 0.08), borderBottom: `1px solid ${alpha(theme.palette.primary.main, 0.1)}` })}>
      <Typography component="div" fontWeight="bold" color="primary.main" sx={{ fontSize: '1.25rem' }}>{receipt ? 'Edit Capital Goods IN' : 'Add Capital Goods IN'}</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>Record incoming capital goods transaction</Typography>
    </DialogTitle>
    <DialogContent sx={{ mt: 3 }}><Stack spacing={3} sx={{ textAlign: 'left' }}>
      {error && <Alert severity="error">{error}</Alert>}
      <Alert severity="info">Save records the receipt and starts stock processing. Reference and date stay fixed after Save. Fields marked * are required.</Alert>
      <Box sx={{ p: 2, borderRadius: 1, border: '1px solid', borderColor: 'divider', bgcolor: theme => alpha(theme.palette.primary.main, 0.02), display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 2 }}>
        {field('incoming_date', 'Incoming date (YYYY-MM-DD)', true)}
        <TextField fullWidth label={receipt ? "Reviewed FI reference" : "FI reference (optional preview)"} value={value.wms_id} slotProps={{ input: { readOnly: true } }} helperText={receipt ? undefined : "Leave unpreviewed to allocate on Save. A preview is non-reserving; Save uses that exact FI."} />
        {!receipt && <Button variant="outlined" sx={{ textTransform: 'none' }} onClick={preview} disabled={busy}>Preview reference</Button>}
        {field('owner', 'Owner company code')}{field('incoming_evidence_number', 'Evidence number')}{field('shipper_name', 'Supplier')}
        <TextField fullWidth select required label="Customs type" value={value.customs_document_type} disabled={busy || !!receipt} error={!!issues.customs_document_type} helperText={issues.customs_document_type}
          onChange={e => setValue(v => ({ ...v, customs_document_type: e.target.value, ...(e.target.value === 'N' ? { ppkek_number: 'N', customs_registration_date: 'N' } : { ppkek_number: '', customs_registration_date: '' }) }))}>
          <MenuItem value="N">N — Non facility</MenuItem>{INCOMING_CUSTOMS_TYPES.map(t => <MenuItem key={t} value={t}>{t}</MenuItem>)}
        </TextField>
        {field('ppkek_number', 'PPKEK / N', true)}{field('customs_registration_date', 'Registration date / N', true)}
        {field('invoice_number', 'Invoice number')}{field('invoice_date', 'Invoice date (YYYY-MM-DD)')}
      </Box>
      {value.items.map((item, index) => <Box key={index} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, bgcolor: theme => alpha(theme.palette.primary.main, 0.02) }}>
        <Typography variant="subtitle2" fontWeight="bold" sx={{ mb: 2 }}>Item {index + 1}</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 2 }}>
          {Object.keys(line()).map(k => { const key = k as keyof typeof item;
            const immutable = !!receipt && 'id' in item && ['item_type','item_code','uom'].includes(k);
            return <TextField key={k} fullWidth label={k.split('_').map(word => word === 'uom' || word === 'hs' ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)).join(' ')} value={item[key]} disabled={busy || immutable}
              required={REQUIRED_ITEM.includes(k)} error={!!issues[`items.${index}.${k}`]} helperText={issues[`items.${index}.${k}`] ?? HINTS[k]}
              onChange={e => setValue(v => ({ ...v, items: v.items.map((i, n) => n === index ? { ...i, [key]: e.target.value } : i) }))} />;
          })}
        </Box>
      </Box>)}
      <Button variant="outlined" startIcon={<Add />} sx={{ alignSelf: 'flex-start', textTransform: 'none' }} onClick={() => setValue(v => ({ ...v, items: [...v.items, line()] }))} disabled={busy || value.items.length >= 1000}>Add item</Button>
    </Stack></DialogContent>
    <DialogActions sx={{ px: 3, py: 2 }}>{uncertain && <Button onClick={() => onSuccess()} disabled={busy}>Refresh saved receipts</Button>}<Button startIcon={<Close />} sx={{ textTransform: 'none' }} onClick={onClose} disabled={busy}>Cancel</Button><Button variant="contained" color="primary" startIcon={busy ? <CircularProgress size={20} /> : <Save />} sx={{ textTransform: 'none', borderRadius: 2, px: 3 }} onClick={save} disabled={busy || uncertain || !!receipt && !value.wms_id}>{processing ? 'Processing stock…' : busy ? 'Saving…' : 'Save receipt'}</Button></DialogActions>
  </Dialog>;
}

export function ReceiptDetails({ receipt: r }: { receipt: Omit<import('@/lib/capital-goods-incoming/contracts').ReceiptInput, 'is_non_facility'> & { is_non_facility?: boolean } }) {
  const fields = [ ['Reference', r.wms_id], ['Incoming date', r.incoming_date], ['Owner', r.owner], ['Evidence', r.incoming_evidence_number],
    ['Supplier', r.shipper_name], ['Customs type', r.is_non_facility ? 'N (Non facility)' : r.customs_document_type ?? '—'], ['PPKEK', r.ppkek_number],
    ['Registration date', r.customs_registration_date ?? '—'], ['Invoice', r.invoice_number ?? '—'], ['Invoice date', r.invoice_date ?? '—'] ];
  return <Stack spacing={2} sx={{ textAlign: 'left', overflowX: 'auto' }}>
    <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: '150px 1fr', gap: 1, m: 0 }}>
      {fields.map(([label, value]) => <Box key={String(label)} sx={{ display: 'contents' }}><Typography component="dt" variant="body2" color="text.secondary">{label}</Typography><Typography component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere' }}>{value}</Typography></Box>)}
    </Box>
    <table style={{ textAlign: 'left', borderCollapse: 'collapse', fontSize: 13 }}><thead><tr>{['Type','Code','Name','HS','UOM','Quantity','Currency','Amount'].map(h => <th key={h} style={{ padding: 6, textAlign: 'left' }}>{h}</th>)}</tr></thead>
      <tbody>{r.items.map((i, n) => <tr key={i.id ?? n}>{[i.item_type,i.item_code,i.item_name,i.hs_code ?? '—',i.uom,i.qty,i.currency,i.amount].map((v, j) => <td key={j} style={{ padding: 6, textAlign: 'left', borderTop: '1px solid #ddd' }}>{v}</td>)}</tr>)}</tbody>
    </table>
  </Stack>;
}
