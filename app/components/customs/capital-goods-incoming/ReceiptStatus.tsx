'use client';
import { useEffect, useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import type { ReceiptDTO } from '@/lib/capital-goods-incoming/contracts';
import type { CapitalGoodsTransaction } from '@/types/transaction';
import { useToast } from '@/app/components/ToastProvider';
import { ReceiptDialog, ReceiptDetails } from './ReceiptDialog';
export function receiptTuple(row: CapitalGoodsTransaction) {
  const match = /^IN-([1-9]\d*)-/.exec(row.id);
  const ref = (row as CapitalGoodsTransaction & { wmsId?: string }).wmsId;
  if (!match || !ref || !row.docDate) return null;
  return { id: Number(match[1]), incoming_date: String(row.docDate).slice(0, 10), reference: ref };
}
export function useReceiptStatuses(rows: CapitalGoodsTransaction[], revision: number) {
  const [state, setState] = useState<{ create: boolean; receipts: Map<string, ReceiptDTO>; error: string }>({ create: false, receipts: new Map(), error: '' });
  useEffect(() => {
    const controller = new AbortController();
    const tuples = [...new Map(rows.flatMap(row => { const t = receiptTuple(row); return t ? [[JSON.stringify(t), t] as const] : []; })).values()];
    setState({ create: false, receipts: new Map(), error: '' });
    fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples }) })
      .then(async r => { const result = await r.json(); if (!r.ok) throw new Error(result.code || 'Local IN status unavailable'); return result; })
      .then(result => { if (!controller.signal.aborted) setState({ create: !!result.feature?.create, error: '', receipts: new Map(result.receipts.filter((r: { owned: boolean }) => r.owned).map((r: ReceiptDTO) => [`${r.id}/${r.date}/${r.reference}`, r])) }); })
      .catch(e => { if (!controller.signal.aborted) setState({ create: false, receipts: new Map(), error: e.message }); });
    return () => controller.abort();
  }, [rows, revision]);
  return state;
}
export function ReceiptStatus({ value, onSuccess }: { value?: ReceiptDTO; onSuccess: () => void }) {
  const toast = useToast(); const [open, setOpen] = useState(false); const [editing, setEditing] = useState(false); const [confirm, setConfirm] = useState<'submit' | 'send' | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  if (!value) return null;
  const run = async (action: 'submit' | 'send' | 'stock-retry') => {
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/customs/capital-goods-incoming/${value.id}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incoming_date: value.date, reference: value.reference, version: value.version }) });
      const result = await response.json(); if (!response.ok || result.code) throw new Error(result.code || 'Command failed');
      if (action === 'send' && result.state !== 'SUCCESS') {
        const message = `INSW: ${result.state}. Review required; this attempt cannot be resent.`; setError(message); toast.error(message);
      } else toast.success(action === 'send' ? 'INSW: SUCCESS' : action === 'submit' ? 'Receipt locked' : `Stock: ${result.state}`);
      setConfirm(null); onSuccess();
    } catch (e) { setError((e as Error).message); toast.error((e as Error).message); onSuccess(); } finally { setBusy(false); }
  };
  return <>
    <Button size="small" onClick={() => { setOpen(true); setError(''); }}>{value.stock} / {value.locked ? 'Locked' : 'Open'} / {value.send}</Button>
    <Dialog open={open} onClose={busy ? undefined : () => setOpen(false)} maxWidth="md" fullWidth><DialogTitle>{value.reference}</DialogTitle>
      <DialogContent><Stack spacing={2} sx={{ textAlign: 'left' }}>
        <Typography>Saved v{value.version} · Stock {value.stock} · {value.locked ? 'Locked' : 'Open'} · INSW {value.send}</Typography>
        {value.reason && <Alert severity="warning">{value.reason}</Alert>}{error && <Alert severity="error">{error}</Alert>}
        <ReceiptDetails receipt={value.receipt} />
        {confirm && <Alert severity="warning">{confirm === 'send' ? 'Send once to INSW and permanently lock this version? Uncertain delivery requires provider review; there is no retry or resend.' : 'Submit and permanently lock this BZ receipt? Stock recovery remains available.'}</Alert>}
      </Stack></DialogContent>
      <DialogActions><Button onClick={() => setOpen(false)} disabled={busy}>Close</Button>
        <Button disabled={busy || !value.actions.edit} onClick={() => setEditing(true)}>Edit</Button>
        <Button disabled={busy || !value.actions.stockRetry} onClick={() => run('stock-retry')}>Process stock</Button>
        <Button disabled={busy || !value.actions.submit} onClick={() => setConfirm('submit')}>BZ Submit</Button>
        <Button disabled={busy || !value.actions.send} onClick={() => setConfirm('send')}>SEZ Send</Button>
        {confirm && <Button variant="contained" disabled={busy || !(confirm === 'send' ? value.actions.send : value.actions.submit)} onClick={() => run(confirm)}>Confirm {confirm}</Button>}
      </DialogActions>
    </Dialog>
    <ReceiptDialog open={editing} receipt={value} onClose={() => setEditing(false)} onSuccess={onSuccess} />
  </>;
}
