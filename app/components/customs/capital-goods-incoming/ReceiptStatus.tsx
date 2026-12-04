'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography } from '@mui/material';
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
export const receiptKey = (value: ReceiptDTO) => `${value.company}/${value.id}/${value.date}/${value.reference}`;
export function useReceiptStatuses(rows: CapitalGoodsTransaction[], company: string) {
  const [state, setState] = useState<{ rows: CapitalGoodsTransaction[]; context: string; create: boolean; receipts: Map<string, ReceiptDTO>; stale: Set<string>; error: string }>({ rows, context: company, create: false, receipts: new Map(), stale: new Set(), error: '' });
  const current = useRef({ rows, company, generation: 0 });
  if (current.current.rows !== rows || current.current.company !== company) current.current = { rows, company, generation: current.current.generation + 1 };
  const matches = (generation: number) => current.current.generation === generation && current.current.company === company;
  useEffect(() => {
    pending.current.clear();
    const controller = new AbortController();
    const generation = current.current.generation;
    const tuples = [...new Map(rows.flatMap(row => { const t = receiptTuple(row); return t ? [[JSON.stringify(t), t] as const] : []; })).values()];
    setState({ rows, context: company, create: false, receipts: new Map(), stale: new Set(), error: '' });
    fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples }) })
      .then(r => readResult(r, 'status'))
      .then(result => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: !!result.feature?.create, stale: new Set(), error: '', receipts: new Map(result.receipts.filter((r: { owned: boolean }) => r.owned).map((r: ReceiptDTO) => [`${r.id}/${r.date}/${r.reference}`, r])) }); })
      .catch(e => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: false, receipts: new Map(), stale: new Set(), error: requestMessage(e, 'status') }); });
    return () => controller.abort();
  }, [rows, company]);
  const pending = useRef(new Set<string>());
  const invalidate = (value: ReceiptDTO) => {
    const key = receiptKey(value);
    if (pending.current.has(key) || state.context !== company || String(value.company) !== company) return false;
    pending.current.add(key); current.current.generation++;
    setState(s => ({ ...s, stale: new Set([...s.stale, key]) }));
    return true;
  };
  const refresh = async (value: ReceiptDTO) => {
    const key = receiptKey(value);
    try {
      if (current.current.rows !== rows || current.current.company !== company || String(value.company) !== company) throw new Error('Stale scope');
      const response = await fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples: [{ id: value.id, incoming_date: value.date, reference: value.reference }] }) });
      const result = await readResult(response, 'status');
      const next = result.receipts.find((r: ReceiptDTO & { owned: boolean }) => r.owned && receiptKey(r) === key && r.version >= value.version) as ReceiptDTO | undefined;
      if (current.current.rows !== rows || current.current.company !== company || !next) throw new Error('Stale or unknown status');
      setState(s => {
        const receipts = new Map(s.receipts); receipts.set(`${next.id}/${next.date}/${next.reference}`, next);
        const stale = new Set(s.stale); stale.delete(key);
        return { ...s, receipts, stale };
      });
      return next;
    } finally { pending.current.delete(key); }
  };
  const visible = state.context === company && state.rows === rows;
  return { ...state, receipts: visible ? state.receipts : new Map<string, ReceiptDTO>(), create: visible && state.create, invalidate, refresh };
}
export function ReceiptStatus({ value, stale = false, invalidate, refresh, onSuccess }: { value?: ReceiptDTO; stale?: boolean; invalidate: (value: ReceiptDTO) => boolean; refresh: (value: ReceiptDTO) => Promise<ReceiptDTO>; onSuccess: () => void }) {
  const toast = useToast(); const [open, setOpen] = useState(false); const [editing, setEditing] = useState(false); const [confirm, setConfirm] = useState<'submit' | 'send' | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [feedback, setFeedback] = useState(''); const [blocked, setBlocked] = useState(false); const [uncertain, setUncertain] = useState(false); const [refreshing, setRefreshing] = useState(false); const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { setConfirm(null); }, [value?.company, value?.id, value?.date, value?.reference, value?.version]);
  if (!value) return null;
  const insw = value.send === 'REJECTED' || value.send === 'UNKNOWN' && typeof value.observedHttp === 'number' && value.observedHttp >= 400 && value.observedHttp <= 599
    ? 'Failed' : value.send;
  const label = `Local IN receipt status: Stock ${value.stock} · ${value.locked ? 'Locked' : 'Open'} · INSW ${insw} · Delivery ${value.send}`;
  const color = value.stock === 'FAILED' || ['REJECTED', 'PREP_FAILED'].includes(value.send) ? 'error'
    : value.reason || value.stock === 'PENDING' || ['CLAIMED', 'FROZEN', 'ARMED', 'UNKNOWN', 'REPAIR_NEEDED'].includes(value.send) ? 'warning'
    : value.send === 'SUCCESS' || value.locked ? 'success' : 'primary';
  const refreshStatus = async (alreadyInvalidated = false) => {
    if (!alreadyInvalidated && !invalidate(value)) return;
    setRefreshing(true);
    try { await refresh(value); if (active.current) setBlocked(false); }
    catch (e) { if (!active.current) return; const message = requestMessage(e, 'status'); setError(message); toast.error(message); setBlocked(true); }
    finally { setRefreshing(false); }
  };
  const run = async (action: 'submit' | 'send' | 'stock-retry') => {
    if (inFlight.current || stale || refreshing || uncertain || blocked || !(action === 'stock-retry' ? value.actions.stockRetry : value.actions[action]) || !invalidate(value)) return;
    inFlight.current = true; setBusy(true); setError(''); setFeedback('');
    try {
      const response = await fetch(`/api/customs/capital-goods-incoming/${value.id}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incoming_date: value.date, reference: value.reference, version: value.version }) });
      const result = await readResult(response, action);
      if (!active.current) return;
      const outcome = commandOutcome(action, result);
      if (outcome.success) { setFeedback(outcome.message); toast.success(outcome.message); }
      else { setError(outcome.message); toast.error(outcome.message); }
      if (action === 'send' || action === 'submit') setBlocked(true);
    } catch (e) {
      if (!active.current) return;
      const message = requestMessage(e, action); setError(message); toast.error(message);
      if (uncertainRequest(e)) { setBlocked(true); setUncertain(true); }
    } finally {
      setConfirm(null); setBusy(false); inFlight.current = false;
      // Read-only status refresh; never replay the mutation.
      if (active.current) await refreshStatus(true);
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
        {busy && <Alert severity="info" icon={<CircularProgress size={18} />}>Processing…</Alert>}
        {feedback && <Alert severity="success">{feedback}</Alert>}
        {(refreshing || stale) && <Alert severity="warning">{refreshing ? 'Refreshing receipt status…' : 'Displayed status is stale. Refresh before another action.'}</Alert>}
        <Typography>Saved v{value.version} · Stock {value.stock} · {value.locked ? 'Locked' : 'Open'} · INSW {insw} · Delivery {value.send}</Typography>
        {value.reason && <Alert severity="warning">{errorMessage(value.reason === 'STOCK_CALCULATION_FAILED' ? 'stock-retry' : 'status', value.reason)}</Alert>}{error && <Alert severity="error">{error}</Alert>}
        <ReceiptDetails receipt={value.receipt} />
        {confirm && <Alert severity="warning">{confirm === 'send' ? 'Send once to INSW and permanently lock this version? Uncertain delivery requires provider review; there is no retry or resend.' : 'Submit and permanently lock this BZ receipt? Stock recovery remains available.'}</Alert>}
      </Stack></DialogContent>
      <DialogActions>{(blocked || stale || uncertain) && <Button disabled={busy || refreshing} onClick={() => refreshStatus()}>Refresh status</Button>}<Button onClick={() => setOpen(false)} disabled={busy}>Close</Button>
        <Button disabled={busy || refreshing || stale || uncertain || blocked || !value.actions.edit} onClick={() => setEditing(true)}>Edit</Button>
        <Button disabled={busy || refreshing || stale || blocked || uncertain || !value.actions.stockRetry} onClick={() => run('stock-retry')}>Process stock</Button>
        <Button disabled={busy || refreshing || stale || uncertain || blocked || !value.actions.submit} onClick={() => setConfirm('submit')}>BZ Submit</Button>
        <Button disabled={busy || refreshing || stale || uncertain || blocked || !value.actions.send} onClick={() => setConfirm('send')}>SEZ Send</Button>
        {confirm && <Button variant="contained" disabled={busy || refreshing || stale || uncertain || blocked || !(confirm === 'send' ? value.actions.send : value.actions.submit)} onClick={() => run(confirm)}>Confirm {confirm}</Button>}
      </DialogActions>
    </Dialog>
    <ReceiptDialog open={editing} receipt={value} onClose={() => setEditing(false)} onSuccess={() => { setBlocked(true); invalidate(value); onSuccess(); }} />
  </>;
}
