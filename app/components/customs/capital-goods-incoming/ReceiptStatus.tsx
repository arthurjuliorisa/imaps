'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { Edit, Send, Visibility } from '@mui/icons-material';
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
  const [state, setState] = useState<{ rows: CapitalGoodsTransaction[]; context: string; create: boolean; canDelete: boolean; loaded: boolean; receipts: Map<string, ReceiptDTO>; stale: Set<string>; error: string }>({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: '' });
  const current = useRef({ rows, company, generation: 0 });
  if (current.current.rows !== rows || current.current.company !== company) current.current = { rows, company, generation: current.current.generation + 1 };
  const scope = current.current;
  const matches = (generation: number) => current.current.generation === generation && current.current.company === company;
  useEffect(() => {
    const controller = new AbortController();
    const generation = current.current.generation;
    const tuples = [...new Map(rows.flatMap(row => { const t = receiptTuple(row); return t ? [[JSON.stringify(t), t] as const] : []; })).values()];
    setState({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: '' });
    fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples }) })
      .then(r => readResult(r, 'status'))
      .then(result => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: !!result.feature?.create, canDelete: !!result.feature?.delete, loaded: true, stale: new Set(), error: '', receipts: new Map(result.receipts.filter((r: { owned: boolean }) => r.owned).map((r: ReceiptDTO) => [`${r.id}/${r.date}/${r.reference}`, r])) }); })
      .catch(e => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: requestMessage(e, 'status') }); });
    return () => controller.abort();
  }, [rows, company]);
  const pending = useRef({ scope, keys: new Set<string>() });
  if (pending.current.scope !== scope) pending.current = { scope, keys: new Set() };
  const pendingKeys = pending.current.keys;
  const invalidate = (value: ReceiptDTO) => {
    const key = receiptKey(value);
    if (current.current !== scope || state.rows !== rows || pendingKeys.has(key) || state.context !== company || String(value.company) !== company) return false;
    pendingKeys.add(key); current.current.generation++;
    setState(s => ({ ...s, stale: new Set([...s.stale, key]) }));
    return true;
  };
  const refresh = async (value: ReceiptDTO) => {
    const key = receiptKey(value);
    try {
      if (current.current !== scope || String(value.company) !== company) throw new Error('Stale scope');
      const response = await fetch('/api/customs/capital-goods-incoming/status', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples: [{ id: value.id, incoming_date: value.date, reference: value.reference }] }) });
      const result = await readResult(response, 'status');
      const next = result.receipts.find((r: ReceiptDTO & { owned: boolean }) => r.owned && receiptKey(r) === key && r.version >= value.version) as ReceiptDTO | undefined;
      if (current.current !== scope || !next) throw new Error('Stale or unknown status');
      setState(s => {
        if (current.current !== scope) return s;
        const receipts = new Map(s.receipts); receipts.set(`${next.id}/${next.date}/${next.reference}`, next);
        const stale = new Set(s.stale); stale.delete(key);
        return { ...s, receipts, stale };
      });
      return next;
    } finally { pendingKeys.delete(key); }
  };
  const visible = state.context === company && state.rows === rows;
  return { ...state, receipts: visible ? state.receipts : new Map<string, ReceiptDTO>(), create: visible && state.create, canDelete: visible && state.canDelete, loaded: visible && state.loaded, invalidate, refresh };
}
export function ReceiptStatus({ value, stale = false, invalidate, refresh, onSuccess }: { value?: ReceiptDTO; stale?: boolean; invalidate: (value: ReceiptDTO) => boolean; refresh: (value: ReceiptDTO) => Promise<ReceiptDTO>; onSuccess: () => void }) {
  const toast = useToast(); const [open, setOpen] = useState(false); const [editing, setEditing] = useState(false); const [confirm, setConfirm] = useState<'submit' | 'send' | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [feedback, setFeedback] = useState(''); const [blocked, setBlocked] = useState(false); const [uncertain, setUncertain] = useState<'submit' | 'send' | 'stock-retry' | null>(null); const [refreshing, setRefreshing] = useState(false); const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { setConfirm(null); }, [value?.company, value?.id, value?.date, value?.reference, value?.version]);
  if (!value) return null;
  const insw = value.send === 'REJECTED' || value.send === 'UNKNOWN' && typeof value.observedHttp === 'number' && value.observedHttp >= 400 && value.observedHttp <= 599
    ? 'Failed' : value.send;
  const label = `Local IN receipt status: Stock ${value.stock} · ${value.locked ? 'Locked' : 'Open'} · INSW ${insw} · Delivery ${value.send}`;
  const mutationBlocked = busy || refreshing || stale || blocked || uncertain !== null;
  const refreshStatus = async (alreadyInvalidated = false, minimumVersion = value.version) => {
    if (!alreadyInvalidated && !invalidate(value)) return;
    setRefreshing(true);
    try {
      await refresh(minimumVersion === value.version ? value : { ...value, version: minimumVersion });
      if (active.current) {
        setBlocked(false);
        setUncertain(action => action === 'stock-retry' ? null : action);
      }
    }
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
      if (uncertainRequest(e)) { setBlocked(true); setUncertain(action); }
    } finally {
      setConfirm(null); setBusy(false); inFlight.current = false;
      // Read-only status refresh; never replay the mutation.
      if (active.current) await refreshStatus(true);
      else await refresh(value).catch(() => undefined);
    }
  };
  return <>
    <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: 'nowrap', whiteSpace: 'nowrap', '& .MuiButton-root': { minHeight: 36, px: 1.5 }, '& .MuiIconButton-root': { width: 36, height: 36 } }}>
      <Tooltip title={label}>
        <Button size="small" variant="text" startIcon={<Visibility />} onClick={() => { setConfirm(null); setOpen(true); if (!blocked) setError(''); }}>View</Button>
      </Tooltip>
      {(['send', 'submit'] as const).filter(action => value.actions[action]).map(action =>
        <Tooltip key={action} title={action === 'send' ? 'Send receipt to INSW' : 'Submit BZ receipt'}>
          <span><Button size="small" variant="outlined" startIcon={<Send />} disabled={mutationBlocked}
            onClick={() => { setConfirm(action); setOpen(true); }}>
            {action === 'send' ? 'Send INSW' : 'Submit'}
          </Button></span>
        </Tooltip>
      )}
      {value.actions.edit && <Tooltip title="Edit receipt">
        <span><IconButton size="small" color="primary" aria-label="Edit" disabled={mutationBlocked} onClick={() => setEditing(true)}>
          <Edit fontSize="small" />
        </IconButton></span>
      </Tooltip>}
    </Stack>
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
        {!confirm && value.actions.stockRetry && <Button disabled={mutationBlocked} onClick={() => run('stock-retry')}>Retry Stock</Button>}
        {confirm && <Button variant="contained" disabled={mutationBlocked || !value.actions[confirm]} onClick={() => run(confirm)}>Confirm {confirm}</Button>}
      </DialogActions>
    </Dialog>
    {editing && <ReceiptDialog open receipt={value} onClose={() => setEditing(false)} onSuccess={version => {
      // Refresh this revision once, then update report quantities and any added rows.
      if (version !== undefined && invalidate(value)) void refreshStatus(true, version).then(onSuccess);
      else onSuccess();
    }} />}
  </>;
}
