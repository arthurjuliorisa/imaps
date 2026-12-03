'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { InfoOutlined } from '@mui/icons-material';
import type { ReceiptDTO } from '@/lib/capital-goods-incoming/contracts';
import type { CapitalGoodsTransaction } from '@/types/transaction';
import { useToast } from '@/app/components/ToastProvider';
import { commandOutcome, errorMessage, readResult, requestMessage, uncertainRequest } from '@/lib/capital-goods-incoming/error-messages';
import { ReceiptDialog, ReceiptDetails } from './ReceiptDialog';
export function receiptTuple(row: CapitalGoodsTransaction) {
  const match = /^IN-([1-9]\d*)-/.exec(row.id);
  const ref = (row as CapitalGoodsTransaction & { wmsId?: string }).wmsId;
  if (row.transactionType !== 'IN' || !match || !ref || !row.docDate) return null;
  return { id: Number(match[1]), incoming_date: String(row.docDate).slice(0, 10), reference: ref };
}
export function useReceiptStatuses(rows: CapitalGoodsTransaction[], revision: number) {
  const [state, setState] = useState<{ create: boolean; receipts: Map<string, ReceiptDTO>; error: string }>({ create: false, receipts: new Map(), error: '' });
  useEffect(() => {
    const controller = new AbortController();
    const tuples = [...new Map(rows.flatMap(row => { const t = receiptTuple(row); return t ? [[JSON.stringify(t), t] as const] : []; })).values()];
    setState({ create: false, receipts: new Map(), error: '' });
    fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples }) })
      .then(async r => { return readResult(r, 'status'); })
      .then(result => { if (!controller.signal.aborted) setState({ create: !!result.feature?.create, error: '', receipts: new Map(result.receipts.filter((r: { owned: boolean }) => r.owned).map((r: ReceiptDTO) => [`${r.id}/${r.date}/${r.reference}`, r])) }); })
      .catch(e => { if (!controller.signal.aborted) setState({ create: false, receipts: new Map(), error: requestMessage(e, 'status') }); });
    return () => controller.abort();
  }, [rows, revision]);
  return state;
}
export function ReceiptStatus({ value, onSuccess }: { value?: ReceiptDTO; onSuccess: () => void }) {
  const toast = useToast(); const [open, setOpen] = useState(false); const [editing, setEditing] = useState(false); const [confirm, setConfirm] = useState<'submit' | 'send' | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [blocked, setBlocked] = useState(false); const [uncertain, setUncertain] = useState(false); const inFlight = useRef(false);
  if (!value) return null;
  const label = `Local IN receipt status: Stock ${value.stock} · ${value.locked ? 'Locked' : 'Open'} · INSW ${value.send}`;
  const color = value.stock === 'FAILED' || ['REJECTED', 'PREP_FAILED'].includes(value.send) ? 'error'
    : value.reason || value.stock === 'PENDING' || ['CLAIMED', 'FROZEN', 'ARMED', 'UNKNOWN', 'REPAIR_NEEDED'].includes(value.send) ? 'warning'
    : value.send === 'SUCCESS' || value.locked ? 'success' : 'primary';
  const run = async (action: 'submit' | 'send' | 'stock-retry') => {
    if (inFlight.current || uncertain || blocked && action !== 'stock-retry') return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const response = await fetch(`/api/customs/capital-goods-incoming/${value.id}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incoming_date: value.date, reference: value.reference, version: value.version }) });
      const result = await readResult(response, action);
      const outcome = commandOutcome(action, result);
      if (outcome.success) toast.success(outcome.message);
      else { setError(outcome.message); toast.error(outcome.message); }
      if (action === 'send' || action === 'submit') setBlocked(true);
    } catch (e) {
      const message = requestMessage(e, action); setError(message); toast.error(message);
      if (uncertainRequest(e)) { setBlocked(true); setUncertain(true); }
    } finally {
      setConfirm(null); setBusy(false); inFlight.current = false;
      // Read-only status refresh; never replay the mutation.
      onSuccess();
    }
  };
  return <>
    <Tooltip title={label}>
      <IconButton size="small" color={color} aria-label={label} onClick={() => { setOpen(true); if (!blocked) setError(''); }}>
        <InfoOutlined fontSize="small" />
      </IconButton>
    </Tooltip>
    <Dialog open={open} onClose={busy ? undefined : () => setOpen(false)} maxWidth="md" fullWidth><DialogTitle>{value.reference}</DialogTitle>
      <DialogContent><Stack spacing={2} sx={{ textAlign: 'left' }}>
        <Typography>Saved v{value.version} · Stock {value.stock} · {value.locked ? 'Locked' : 'Open'} · INSW {value.send}</Typography>
        {value.reason && <Alert severity="warning">{errorMessage(value.reason === 'STOCK_CALCULATION_FAILED' ? 'stock-retry' : 'status', value.reason)}</Alert>}{error && <Alert severity="error">{error}</Alert>}
        <ReceiptDetails receipt={value.receipt} />
        {confirm && <Alert severity="warning">{confirm === 'send' ? 'Send once to INSW and permanently lock this version? Uncertain delivery requires provider review; there is no retry or resend.' : 'Submit and permanently lock this BZ receipt? Stock recovery remains available.'}</Alert>}
      </Stack></DialogContent>
      <DialogActions>{blocked && <Button disabled={busy} onClick={onSuccess}>Refresh status</Button>}<Button onClick={() => setOpen(false)} disabled={busy}>Close</Button>
        <Button disabled={busy || blocked || !value.actions.edit} onClick={() => setEditing(true)}>Edit</Button>
        <Button disabled={busy || uncertain || !value.actions.stockRetry} onClick={() => run('stock-retry')}>Process stock</Button>
        <Button disabled={busy || blocked || !value.actions.submit} onClick={() => setConfirm('submit')}>BZ Submit</Button>
        <Button disabled={busy || blocked || !value.actions.send} onClick={() => setConfirm('send')}>SEZ Send</Button>
        {confirm && <Button variant="contained" disabled={busy || blocked || !(confirm === 'send' ? value.actions.send : value.actions.submit)} onClick={() => run(confirm)}>Confirm {confirm}</Button>}
      </DialogActions>
    </Dialog>
    <ReceiptDialog open={editing} receipt={value} onClose={() => setEditing(false)} onSuccess={onSuccess} />
  </>;
}
