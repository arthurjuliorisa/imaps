'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography, Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import { Edit, Send, Visibility } from '@mui/icons-material';
import type { OutgoingDTO } from '@/lib/capital-goods-outgoing/contracts';
import type { CapitalGoodsTransaction } from '@/types/transaction';
import { useToast } from '@/app/components/ToastProvider';
async function readOutgoingResult(response: Response) {
  const result = await response.json();
  if (!response.ok) throw new Error('Unable to refresh OUT status. Reopen the transaction list.');
  return result;
}
export function outgoingTuple(row: CapitalGoodsTransaction) {
  const match = /^OUT-([1-9]\d*)-/.exec(row.id);
  const ref = (row as CapitalGoodsTransaction & { wmsId?: string }).wmsId;
  if (row.transactionType !== 'OUT' || !match || !ref || !row.docDate) return null;
  return { id: Number(match[1]), outgoing_date: String(row.docDate).slice(0, 10), reference: ref };
}
export const outgoingKey = (value: OutgoingDTO) => `${value.company}/${value.id}/${value.date}/${value.reference}`;
export function useOutgoingStatuses(rows: CapitalGoodsTransaction[], company: string) {
  const [state, setState] = useState<{ rows: CapitalGoodsTransaction[]; context: string; create: boolean; canDelete: boolean; loaded: boolean; companyType?: string; receipts: Map<string, OutgoingDTO>; stale: Set<string>; error: string }>({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: '' });
  const current = useRef({ rows, company, generation: 0 });
  if (current.current.rows !== rows || current.current.company !== company) current.current = { rows, company, generation: current.current.generation + 1 };
  const scope = current.current;
  const matches = (generation: number) => current.current.generation === generation && current.current.company === company;
  useEffect(() => {
    const controller = new AbortController();
    const generation = current.current.generation;
    const tuples = [...new Map(rows.flatMap(row => { const t = outgoingTuple(row); return t ? [[JSON.stringify(t), t] as const] : []; })).values()];
    setState({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: '' });
    fetch('/api/customs/capital-goods-transactions/out/status', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples }) })
      .then(r => readOutgoingResult(r))
      .then(result => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: !!result.feature?.create, canDelete: !!result.feature?.delete, loaded: true, companyType: result.feature?.type, stale: new Set(), error: '', receipts: new Map(result.transactions.filter((r: { owned: boolean }) => r.owned).map((r: OutgoingDTO) => [`${r.id}/${r.date}/${r.reference}`, r])) }); })
      .catch(e => { if (!controller.signal.aborted && matches(generation)) setState({ rows, context: company, create: false, canDelete: false, loaded: false, receipts: new Map(), stale: new Set(), error: 'Unable to refresh OUT status. Reopen the transaction list.' }); });
    return () => controller.abort();
  }, [rows, company]);
  const pending = useRef({ scope, keys: new Set<string>() });
  if (pending.current.scope !== scope) pending.current = { scope, keys: new Set() };
  const pendingKeys = pending.current.keys;
  const invalidate = (value: OutgoingDTO) => {
    const key = outgoingKey(value);
    if (current.current !== scope || state.rows !== rows || pendingKeys.has(key) || state.context !== company || String(value.company) !== company) return false;
    pendingKeys.add(key); current.current.generation++;
    setState(s => ({ ...s, stale: new Set([...s.stale, key]) }));
    return true;
  };
  const refresh = async (value: OutgoingDTO) => {
    const key = outgoingKey(value);
    try {
      if (current.current !== scope || String(value.company) !== company) throw new Error('Stale scope');
      const response = await fetch('/api/customs/capital-goods-transactions/out/status', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tuples: [{ id: value.id, outgoing_date: value.date, reference: value.reference }] }) });
      const result = await readOutgoingResult(response);
      const next = result.transactions.find((r: OutgoingDTO & { owned: boolean }) => r.owned && outgoingKey(r) === key && r.version >= value.version) as OutgoingDTO | undefined;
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
  return { ...state, receipts: visible ? state.receipts : new Map<string, OutgoingDTO>(), create: visible && state.create, canDelete: visible && state.canDelete, loaded: visible && state.loaded, companyType: visible ? state.companyType : undefined, invalidate, refresh };
}
export function OutgoingStatus({ value, stale, invalidate, refresh, onEdit }: {
  value: OutgoingDTO; stale: boolean; invalidate: (v: OutgoingDTO) => boolean; refresh: (v: OutgoingDTO) => Promise<OutgoingDTO>;
  onEdit: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false), [confirm, setConfirm] = useState<'send' | 'submit' | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const pending = useRef(false);
  const run = async () => {
    if (!confirm || busy || pending.current || stale || !value.actions[confirm] || !invalidate(value)) return;
    pending.current = true; setBusy(true); setMessage('');
    try {
      const response = await fetch(`/api/customs/capital-goods-transactions/out/${value.id}/${confirm}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outgoing_date: value.date, reference: value.reference, version: value.version }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || result.code || 'OUT action failed');
      const success = confirm === 'submit' ? result.locked === true : result.state === 'SUCCESS';
      const text = success ? (confirm === 'submit' ? 'OUT transaction submitted.' : 'INSW confirmed successful delivery.')
        : 'Delivery was not confirmed successful. Review the INSW Logs attempt before further action.';
      setMessage(text); if (success) toast.success(text); else toast.error(text);
    } catch (error) {
      const text = error instanceof Error ? error.message : 'OUT outcome requires review. Refresh its status.';
      setMessage(text); toast.error(text);
    } finally {
      setConfirm(null);
      try { await refresh(value); } catch { setMessage('Status refresh failed. Refresh status before another action.'); }
      setBusy(false); pending.current = false;
    }
  };
  const reload = async () => {
    if (pending.current || (!stale && !invalidate(value))) return;
    pending.current = true; setBusy(true);
    try { await refresh(value); setMessage(''); } catch { setMessage('Status refresh failed.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const doc = value.document;
  return <>
    <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: 'nowrap', whiteSpace: 'nowrap', '& .MuiButton-root': { minHeight: 36, px: 1.5 }, '& .MuiIconButton-root': { width: 36, height: 36 } }}>
      <Button size="small" startIcon={<Visibility />} onClick={() => { setConfirm(null); setOpen(true); }}>View</Button>
      {(['send', 'submit'] as const).filter(a => value.actions[a]).map(a => <Button key={a} size="small" variant="outlined" startIcon={<Send />} disabled={busy || stale}
        onClick={() => { setMessage(''); setConfirm(a); setOpen(true); }}>{a === 'send' ? 'Send INSW' : 'Submit'}</Button>)}
      {value.actions.edit && <Tooltip title="Edit"><span><IconButton size="small" color="primary" disabled={busy || stale} onClick={onEdit}><Edit fontSize="small" /></IconButton></span></Tooltip>}
    </Stack>
    <Dialog open={open} onClose={busy ? undefined : () => setOpen(false)} maxWidth="md" fullWidth>
      <DialogTitle>Document Number: {value.reference}</DialogTitle>
      <DialogContent><Stack spacing={2}>
        <Typography>Saved v{value.version} · {value.locked ? 'Locked' : 'Open'} · Delivery {value.send}</Typography>
        <Typography>Date: {value.date} · Recipient: {doc.recipient_name}</Typography>
        <Typography>Evidence Number: {doc.outgoing_evidence_number} · Invoice: {doc.invoice_number} ({doc.invoice_date})</Typography>
        <Typography>Customs: {doc.customs_document_type || '—'} · PPKEK: {doc.ppkek_number} · Registration: {doc.customs_registration_date || '—'}</Typography>
        <Table size="small"><TableHead><TableRow>{['Item', 'Name', 'Quantity', 'UOM', 'Currency', 'Amount', 'Incoming PPKEK'].map(v => <TableCell key={v}>{v}</TableCell>)}</TableRow></TableHead>
          <TableBody>{doc.items.map(i => <TableRow key={i.id}><TableCell>{i.item_type} / {i.item_code}</TableCell><TableCell>{i.item_name}</TableCell><TableCell>{i.qty}</TableCell><TableCell>{i.uom}</TableCell><TableCell>{i.currency}</TableCell><TableCell>{i.amount}</TableCell><TableCell>{i.incoming_ppkek_numbers.join(', ')}</TableCell></TableRow>)}</TableBody>
        </Table>
        {value.reason && <Alert severity="warning">Review this document’s delivery evidence in INSW Logs before further action.</Alert>}
        {stale && <Alert severity="warning">Displayed status is stale. Refresh before another action.</Alert>}
        {message && <Alert severity="info">{message}</Alert>}
        {confirm && <Alert severity="warning">{confirm === 'send' ? 'Send this entire OUT document once to INSW and lock it? Review uncertain delivery in INSW Logs.' : 'Submit and lock this BZ OUT document locally?'}</Alert>}
      </Stack></DialogContent>
      <DialogActions>{stale && <Button disabled={busy} onClick={reload}>Refresh status</Button>}
        <Button disabled={busy} onClick={() => { setConfirm(null); setOpen(false); }}>Cancel</Button>
        {confirm && <Button variant="contained" disabled={busy || stale || !value.actions[confirm]} onClick={run}>{busy ? 'Processing…' : `Confirm ${confirm === 'send' ? 'Send INSW' : 'Submit'}`}</Button>}
      </DialogActions>
    </Dialog>
  </>;
}
